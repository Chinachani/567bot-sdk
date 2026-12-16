"""Single-account adapter service. The adapter owns its platform transport."""

import hashlib
import re
import threading
import time
import unicodedata
import zlib
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from tempfile import SpooledTemporaryFile

import grpc

from ._worker import Media, serve
from .v2 import runtime_pb2 as wire
from .v2 import runtime_pb2_grpc as rpc

_MIMES = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "mp4": "video/mp4"}
_MEDIA = "message.media_stream"
_IMAGE = "message.image_reply"
_IMAGE_INPUT = "message.image_input.v1"
_LINK = "account.link.v1"
_IMAGE_TTL = 15
_MAX_IMAGES = 256
_MAX_IMAGE_BYTES = 4 << 20


@dataclass
class _ImageGrant:
    request: wire.ImageRequest
    generation: int
    expires: float
    read: bool
    echo: bool = True


def _id(value: str) -> bool:
    return (0 < len(value.encode()) <= 192
            and all(not c.isspace() and unicodedata.category(c) not in ("Cc", "Cf") for c in value))


def _room(room: wire.Conversation) -> bool:
    return (room.scene in (wire.PRIVATE, wire.GROUP) and _id(room.id)
            and (not room.topic_id or _id(room.topic_id)))


def _header(header: wire.MediaHeader) -> bool:
    return (0 < header.size <= 8_000_000 and len(header.name.encode()) <= 128
            and re.fullmatch(r"[\w-][\w -]{0,63}\.(png|jpg|jpeg|mp4)", header.name) is not None
            and header.mime == _MIMES[header.name.partition(".")[2]]
            and header == wire.MediaHeader(name=header.name, mime=header.mime, size=header.size))


def _receive(frames, size, dst, context) -> bool:
    digest = hashlib.sha256()
    while size:
        frame = next(frames, None)
        if frame is None or not context.is_active() or len(frame.chunk) != min(size, 32768):
            return False
        dst.write(frame.chunk)
        digest.update(frame.chunk)
        size -= len(frame.chunk)
    last = next(frames, None)
    return (last is not None and last.sha256 == digest.digest()
            and next(frames, None) is None and context.is_active())


def _dimensions(width: int, height: int) -> bool:
    # Match the host's source limits before it decodes the pixels.
    return 0 < width <= 4096 and 0 < height <= 4096 and width * height <= 2_500_000


def _png_scan_size(data: bytes) -> int:
    width = int.from_bytes(data[16:20], "big")
    height = int.from_bytes(data[20:24], "big")
    depth, color, compression, filtering, interlace = data[24:29]
    depths = {0: (1, 2, 4, 8, 16), 2: (8, 16), 3: (1, 2, 4, 8), 4: (8, 16), 6: (8, 16)}
    if (not _dimensions(width, height) or depth not in depths.get(color, ())
            or compression or filtering or interlace > 1):
        return 0
    bits = depth * {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[color]
    if not interlace:
        return height * (1 + (width * bits + 7) // 8)
    # Adam7 encodes seven subimages. Each nonempty row has a filter byte.
    passes = ((0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4),
              (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2))
    total = 0
    for x, y, dx, dy in passes:
        columns = len(range(x, width, dx))
        if columns:
            total += len(range(y, height, dy)) * (1 + (columns * bits + 7) // 8)
    return total


def _static_png(data: bytes) -> bool:
    if len(data) < 33 or data[8:16] != b"\0\0\0\rIHDR":
        return False
    remaining = _png_scan_size(data)
    if not remaining:
        return False
    payload = memoryview(data)
    decoder = zlib.decompressobj()
    pos = 8
    palette = started = finished = False
    while pos + 12 <= len(data):
        size = int.from_bytes(data[pos:pos + 4], "big")
        kind = data[pos + 4:pos + 8]
        end = pos + 8 + size
        if end + 4 > len(data) or zlib.crc32(payload[pos + 4:end]) != int.from_bytes(data[end:end + 4], "big"):
            return False
        if kind == b"IDAT":
            if finished or (data[25] == 3 and not palette):
                return False
            started = True
            # Check the compressed stream without keeping a decoded bitmap.
            for offset in range(pos + 8, end, 16384):
                block = payload[offset:min(offset + 16384, end)]
                while block:
                    remaining -= len(decoder.decompress(block, 65536))
                    if remaining < 0 or decoder.unused_data:
                        return False
                    block = decoder.unconsumed_tail
        elif kind == b"PLTE":
            if palette or started or not 0 < size <= 768 or size % 3 or data[25] in (0, 4):
                return False
            palette = True
        elif kind == b"IEND":
            return decoder.eof and remaining == 0 and size == 0 and end + 4 == len(data)
        elif pos != 8:
            if kind in (b"acTL", b"fcTL", b"fdAT") or not kind.isalpha() or not kind[:1].islower():
                return False
            finished = started
        pos = end + 4
    return False


def _static_jpeg(data: bytes) -> bool:
    # Walk segments rather than searching for a trailer inside EXIF or a
    # compressed scan. Permit progressive scans but only one image frame.
    pos = 2
    frame = quantization = huffman = scanned = False
    while pos + 2 <= len(data):
        if data[pos] != 0xff:
            return False
        marker = data[pos + 1]
        if marker == 0xff:
            pos += 1
            continue
        pos += 2
        if marker == 0xd9:
            return scanned and pos == len(data)
        size = int.from_bytes(data[pos:pos + 2], "big")
        end = pos + size
        if size < 2 or end > len(data):
            return False
        if marker in (0xc0, 0xc1, 0xc2):
            if (frame or size < 11 or data[pos + 2] != 8 or data[pos + 7] not in (1, 3, 4)
                    or size != 8 + 3 * data[pos + 7]):
                return False
            height = int.from_bytes(data[pos + 3:pos + 5], "big")
            width = int.from_bytes(data[pos + 5:pos + 7], "big")
            if not _dimensions(width, height):
                return False
            frame = True
        elif marker == 0xdb and size >= 67:
            quantization = True
        elif marker == 0xc4 and size >= 20:
            huffman = True
        elif marker == 0xda:
            if not (frame and quantization and huffman) or size < 8 or size != 6 + 2 * data[pos + 2]:
                return False
            pos = data.find(b"\xff", end)
            while 0 <= pos < len(data) - 1 and (data[pos + 1] == 0 or 0xd0 <= data[pos + 1] <= 0xd7):
                pos = data.find(b"\xff", pos + 2)
            if pos <= end:
                return False
            scanned = True
            continue
        elif 0xe0 <= marker <= 0xef:
            if marker == 0xe2 and data.startswith(b"MPF\0", pos + 2):
                return False
        elif marker != 0xfe and not (marker == 0xdd and size == 4):
            return False
        pos = end
    return False


def _image_header(data: bytes) -> wire.MediaHeader:
    if not isinstance(data, bytes) or not 0 < len(data) <= _MAX_IMAGE_BYTES:
        raise ValueError("Invalid image")
    if data.startswith(b"\x89PNG\r\n\x1a\n") and _static_png(data):
        return wire.MediaHeader(name="input.png", mime="image/png", size=len(data))
    if data.startswith(b"\xff\xd8\xff") and _static_jpeg(data):
        return wire.MediaHeader(name="input.jpg", mime="image/jpeg", size=len(data))
    raise ValueError("Invalid image")


class Adapter(rpc.AdapterServicer):
    """Bind one account and one live subscription to a private socket.

    authorize must check the live transport session and allowed destination.
    It can be called more than once and must not consume a one-shot reference.
    Each sender must use that same session, even if the platform reconnects.
    read_image receives a copy of an issued ImageRequest and the RPC context.
    Fetch only from that session, honor cancellation and return static JPEG
    or PNG bytes. For read authorization the delivery ID is the event ID.
    """

    def __init__(self, platform: str, bot_id: str, *,
                 watch: Callable[[grpc.ServicerContext], Iterable[wire.Incoming]],
                 authorize: Callable[[wire.Delivery], bool],
                 send: Callable[[wire.Delivery, grpc.ServicerContext], wire.Receipt],
                 send_media: Callable[[wire.Delivery, Media, grpc.ServicerContext], wire.Receipt] | None = None,
                 read_image: Callable[[wire.ImageRequest, grpc.ServicerContext], bytes] | None = None):
        if not _id(platform) or not _id(bot_id):
            raise ValueError("Invalid adapter account")
        if read_image is not None and not callable(read_image):
            raise TypeError("Invalid image reader")
        self._account = wire.Account(platform=platform, bot_id=bot_id)
        self._watch = watch
        self._authorize = authorize
        self._send = send
        self._send_media = send_media
        self._read_image = read_image
        self._images: dict[str, _ImageGrant] = {}
        self._download = threading.Lock()
        self._lock = threading.Lock()
        self._upload = threading.Lock()
        self._subscription = None
        self._features = frozenset()
        self._connection = ""
        self._generation = 0

    def serve(self, path: str) -> None:
        serve(path, self, rpc.add_AdapterServicer_to_server)

    def _issue_image(self, event: wire.Incoming, *, read: bool) -> bool:
        # Called under _lock. Keep spent and superseded entries until the
        # original deadline so a redelivery cannot renew either operation.
        now = time.monotonic()
        self._images = {ref: entry for ref, entry in self._images.items() if now < entry.expires}
        if len(self._images) >= _MAX_IMAGES or event.image_ref in self._images:
            return False
        if any(entry.request.event_id == event.event_id and entry.request.conversation == event.conversation
               for entry in self._images.values()):
            return False
        request = wire.ImageRequest(
            account=self._account, conversation=event.conversation, connection_id=event.connection_id,
            event_id=event.event_id, sender_id=event.sender_id, image_ref=event.image_ref,
        )
        self._images[event.image_ref] = _ImageGrant(request, self._generation, now + _IMAGE_TTL, read=read)
        return True

    def Watch(self, request, context):
        if request != self._account:
            context.abort(grpc.StatusCode.PERMISSION_DENIED, "Account mismatch")
        features = frozenset(v for k, v in context.invocation_metadata() if k == "bot567-watch")
        can_read = self._read_image is not None and _IMAGE in features and _IMAGE_INPUT in features
        with self._lock:
            if self._subscription is not None:
                context.abort(grpc.StatusCode.ALREADY_EXISTS, "Already subscribed")
            self._subscription = context
            self._features = features
        try:
            for event in self._watch(context):
                if not context.is_active():
                    return
                kind = event.WhichOneof("content")
                if kind == "link":
                    if (event.link not in (wire.LINK_ONLINE, wire.LINK_OFFLINE)
                            or event != wire.Incoming(link=event.link)):
                        raise ValueError
                    if event.link == wire.LINK_OFFLINE:
                        with self._lock:
                            self._connection = ""
                            self._generation += 1
                    if _LINK in features:
                        yield event
                    continue
                if (kind not in ("text", "callback_token") or not _id(event.connection_id)
                        or not _room(event.conversation) or not _id(event.sender_id)
                        or not _id(event.event_id) or (event.image_ref and not _id(event.image_ref))
                        or event.HasField("message_context") or bool(event.source_reference)
                        or (event.conversation.scene == wire.PRIVATE and event.conversation.id != event.sender_id)
                        or (event.reply_to and not _id(event.reply_to))
                        or (kind == "text" and (not event.text.strip() or len(event.text) > 4096))
                        or (kind == "callback_token" and (event.image_ref or not _id(event.callback_token)))):
                    raise ValueError
                outgoing = wire.Incoming()
                outgoing.CopyFrom(event)
                outgoing.media_stream = _MEDIA in features and self._send_media is not None
                outgoing.image_read = can_read and kind == "text"
                if outgoing.ByteSize() > 16384:
                    raise ValueError
                with self._lock:
                    if self._connection != event.connection_id:
                        self._generation += 1
                        self._connection = event.connection_id
                    # Dropping only the reference changes the meaning of the command.
                    if outgoing.image_ref and (_IMAGE not in features or not self._issue_image(
                            outgoing, read=outgoing.image_read)):
                        continue
                yield outgoing
        except Exception:
            context.abort(grpc.StatusCode.INTERNAL, "Adapter subscription failed")
        finally:
            with self._lock:
                self._subscription = None
                self._features = frozenset()
                self._connection = ""
                self._generation += 1

    def _allowed(self, d, context, *, media=False, expected=None, claim_echo=False):
        if (d.account != self._account or not _room(d.conversation) or not _id(d.delivery_id)
                or not _id(d.connection_id) or not context.is_active()):
            return None
        grant = None
        with self._lock:
            watch = self._subscription
            generation = self._generation
            if (watch is None or not watch.is_active() or d.connection_id != self._connection
                    or (expected is not None and generation != expected)):
                return None
            if media:
                if self._send_media is None or _MEDIA not in self._features or d.plain_text or d.image_ref:
                    return None
            elif d.image_ref:
                if _IMAGE not in self._features or d.plain_text or not _id(d.image_ref):
                    return None
                if claim_echo:
                    # Match and spend under the same lock, before external policy or I/O.
                    grant = self._images.get(d.image_ref)
                    if (grant is None or not grant.echo or grant.generation != generation
                            or grant.request.conversation != d.conversation or time.monotonic() >= grant.expires):
                        return None
                    grant.echo = False
            elif not d.plain_text.strip() or len(d.plain_text) > 4096:
                return None
        # Policy checks can block. Avoid holding the watch lock across user
        # code and recheck the subscription when control returns.
        route = wire.Delivery()
        route.CopyFrom(d)
        if self._authorize(route) is not True:
            return None
        with self._lock:
            if (self._subscription is not watch or not watch.is_active()
                    or not context.is_active() or self._generation != generation
                    or (grant is not None and time.monotonic() >= grant.expires)):
                return None
            return generation

    def Send(self, request, context):
        try:
            if self._allowed(request, context, claim_echo=True) is None:
                return wire.Receipt(status=wire.Receipt.REJECTED)
            receipt = self._send(request, context)
            if not isinstance(receipt, wire.Receipt):
                raise ValueError
            return receipt
        except Exception:
            # The transport may already have accepted this delivery.
            context.abort(grpc.StatusCode.INTERNAL, "Adapter delivery failed")

    def ReadImage(self, request, context):
        # Capture the exact grant at RPC entry, before a lazy stream can
        # cross a reconnect or acquire a reference issued later.
        with self._lock:
            entry = self._images.get(request.image_ref)
            if entry is not None and entry.request != request:
                entry = None
        return self._stream_image(entry, context)

    def _check_read(self, entry: _ImageGrant, context) -> None:
        if not context.is_active():
            context.abort(grpc.StatusCode.CANCELLED, "Image read cancelled")
        with self._lock:
            watch = self._subscription
            valid = (watch is not None and watch.is_active() and self._generation == entry.generation
                     and self._connection == entry.request.connection_id and time.monotonic() < entry.expires)
        if not valid:
            context.abort(grpc.StatusCode.PERMISSION_DENIED, "Image reference unavailable")

    def _authorize_read(self, entry: _ImageGrant, route: wire.Delivery, context) -> None:
        try:
            allowed = self._allowed(route, context, expected=entry.generation)
        except Exception:  # noqa: BLE001 - Transport policy errors may contain private references.
            context.abort(grpc.StatusCode.INTERNAL, "Image authorization failed")
        self._check_read(entry, context)
        if allowed is None:
            context.abort(grpc.StatusCode.PERMISSION_DENIED, "Image reference unavailable")

    def _stream_image(self, entry: _ImageGrant | None, context):
        if self._read_image is None:
            context.abort(grpc.StatusCode.UNIMPLEMENTED, "Image reading unavailable")
        if entry is None:
            context.abort(grpc.StatusCode.PERMISSION_DENIED, "Image reference unavailable")
        if not self._download.acquire(blocking=False):
            context.abort(grpc.StatusCode.RESOURCE_EXHAUSTED, "Image reader busy")
        try:
            self._check_read(entry, context)
            # The download slot serializes reads. A busy reader never consumes a grant.
            if not entry.read:
                context.abort(grpc.StatusCode.PERMISSION_DENIED, "Image reference unavailable")
            entry.read = False
            request = entry.request
            route = wire.Delivery(
                account=request.account, conversation=request.conversation, connection_id=request.connection_id,
                delivery_id=request.event_id, image_ref=request.image_ref,
            )
            self._authorize_read(entry, route, context)
            query = wire.ImageRequest()
            query.CopyFrom(request)
            try:
                data = self._read_image(query, context)
            except Exception:  # noqa: BLE001 - Redact transport failures at the RPC boundary.
                context.abort(grpc.StatusCode.UNAVAILABLE, "Image unavailable")
            self._check_read(entry, context)
            try:
                header = _image_header(data)
            except (ValueError, zlib.error):
                context.abort(grpc.StatusCode.UNAVAILABLE, "Image unavailable")
            self._authorize_read(entry, route, context)
            yield wire.ReplyFrame(media=header)
            digest = hashlib.sha256()
            for offset in range(0, len(data), 32768):
                self._check_read(entry, context)
                chunk = data[offset:offset + 32768]
                digest.update(chunk)
                yield wire.ReplyFrame(chunk=chunk)
            self._check_read(entry, context)
            yield wire.ReplyFrame(sha256=digest.digest())
            self._check_read(entry, context)
        finally:
            self._download.release()

    def SendMedia(self, request_iterator, context):
        if self._send_media is None:
            context.abort(grpc.StatusCode.UNIMPLEMENTED, "Media unavailable")
        reject = wire.Receipt(status=wire.Receipt.REJECTED)
        if not self._upload.acquire(blocking=False):
            return reject
        try:
            # The first read can block across a disconnect or resubscription.
            with self._lock:
                subscribed = self._subscription
                generation = self._generation
                if (subscribed is None or not subscribed.is_active() or not context.is_active()
                        or not self._connection or _MEDIA not in self._features):
                    return reject
            frames = iter(request_iterator)
            first = next(frames, None)
            if first is None or first.WhichOneof("content") != "route":
                return reject
            route = first.route
            if self._allowed(route, context, media=True, expected=generation) is None:
                return reject
            frame = next(frames, None)
            if frame is None or not _header(frame.media):
                return reject
            header = frame.media
            with SpooledTemporaryFile(max_size=256 * 1024) as dst:
                if not _receive(frames, header.size, dst, context):
                    return reject
                dst.seek(0)
                if self._allowed(route, context, media=True, expected=generation) is None:
                    return reject
                media = Media(header.name, header.mime, header.size, dst)
                receipt = self._send_media(route, media, context)
                if not isinstance(receipt, wire.Receipt):
                    raise ValueError
                return receipt
        except Exception:
            context.abort(grpc.StatusCode.INTERNAL, "Adapter media delivery failed")
        finally:
            self._upload.release()
