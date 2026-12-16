"""Single-account adapter service. The adapter owns its platform transport."""

import hashlib
import re
import threading
import unicodedata
from collections.abc import Callable, Iterable
from tempfile import SpooledTemporaryFile

import grpc

from ._worker import Media, serve
from .v2 import runtime_pb2 as wire
from .v2 import runtime_pb2_grpc as rpc

_MIMES = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "mp4": "video/mp4"}
_MEDIA = "message.media_stream"
_IMAGE = "message.image_reply"
_LINK = "account.link.v1"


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


class Adapter(rpc.AdapterServicer):
    """Bind one account and one live subscription to a private socket.

    authorize must check the live transport session and allowed destination.
    It can be called more than once and must not consume a one-shot reference.
    Each sender must use that same session, even if the platform reconnects.
    """

    def __init__(self, platform: str, bot_id: str, *,
                 watch: Callable[[grpc.ServicerContext], Iterable[wire.Incoming]],
                 authorize: Callable[[wire.Delivery], bool],
                 send: Callable[[wire.Delivery, grpc.ServicerContext], wire.Receipt],
                 send_media: Callable[[wire.Delivery, Media, grpc.ServicerContext], wire.Receipt] | None = None):
        if not _id(platform) or not _id(bot_id):
            raise ValueError("Invalid adapter account")
        self._account = wire.Account(platform=platform, bot_id=bot_id)
        self._watch = watch
        self._authorize = authorize
        self._send = send
        self._send_media = send_media
        self._lock = threading.Lock()
        self._upload = threading.Lock()
        self._subscription = None
        self._features = frozenset()
        self._connection = ""
        self._generation = 0

    def serve(self, path: str) -> None:
        serve(path, self, rpc.add_AdapterServicer_to_server)

    def Watch(self, request, context):
        if request != self._account:
            context.abort(grpc.StatusCode.PERMISSION_DENIED, "Account mismatch")
        features = frozenset(v for k, v in context.invocation_metadata() if k == "bot567-watch")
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
                        or (event.conversation.scene == wire.PRIVATE and event.conversation.id != event.sender_id)):
                    raise ValueError
                with self._lock:
                    if self._connection != event.connection_id:
                        self._generation += 1
                        self._connection = event.connection_id
                if event.image_ref and _IMAGE not in features:
                    # Dropping only the reference changes the meaning of the command.
                    continue
                outgoing = wire.Incoming()
                outgoing.CopyFrom(event)
                outgoing.media_stream = _MEDIA in features and self._send_media is not None
                if outgoing.ByteSize() > 16384:
                    raise ValueError
                yield outgoing
        except Exception:
            context.abort(grpc.StatusCode.INTERNAL, "Adapter subscription failed")
        finally:
            with self._lock:
                self._subscription = None
                self._features = frozenset()
                self._connection = ""

    def _allowed(self, d, context, *, media=False, expected=None):
        if (d.account != self._account or not _room(d.conversation) or not _id(d.delivery_id)
                or not _id(d.connection_id) or not context.is_active()):
            return None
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
                    or not context.is_active() or self._generation != generation):
                return None
            return generation

    def Send(self, request, context):
        try:
            if self._allowed(request, context) is None:
                return wire.Receipt(status=wire.Receipt.REJECTED)
            receipt = self._send(request, context)
            if not isinstance(receipt, wire.Receipt):
                raise ValueError
            return receipt
        except Exception:
            # The transport may already have accepted this delivery.
            context.abort(grpc.StatusCode.INTERNAL, "Adapter delivery failed")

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
