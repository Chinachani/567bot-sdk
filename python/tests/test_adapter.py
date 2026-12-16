import base64
import hashlib
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import Mock, patch

import grpc

from bot567 import Adapter, Plugin
from bot567.v2 import runtime_pb2 as wire


LINK = "account.link.v1"
IMAGE = "message.image_reply"
MEDIA = "message.media_stream"
ACCOUNT = wire.Account(platform="onebot_v11", bot_id="100")
ROOM = wire.Conversation(scene=wire.GROUP, id="300", topic_id="17")
PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
)


class Aborted(Exception):
    def __init__(self, code, details):
        super().__init__(details)
        self.code = code


class Context:
    def __init__(self, *features):
        self.features = features
        self.active = True

    def invocation_metadata(self):
        return [("bot567-watch", feature) for feature in self.features]

    def is_active(self):
        return self.active

    def cancel(self):
        self.active = False

    def abort(self, code, details):
        raise Aborted(code, details)


def incoming(**changes):
    fields = dict(conversation=ROOM, sender_id="200", event_id="event",
                  connection_id="session", text="/export")
    return wire.Incoming(**(fields | changes))


def delivery(**changes):
    fields = dict(account=ACCOUNT, conversation=ROOM, delivery_id="delivery",
                  connection_id="session")
    return wire.Delivery(**(fields | changes))


def frames(data=PNG, *, route=None, name="测试.png", mime="image/png"):
    yield wire.ReplyFrame(route=delivery() if route is None else route)
    yield wire.ReplyFrame(media=wire.MediaHeader(name=name, mime=mime, size=len(data)))
    for offset in range(0, len(data), 32768):
        yield wire.ReplyFrame(chunk=data[offset:offset + 32768])
    yield wire.ReplyFrame(sha256=hashlib.sha256(data).digest())


class AdapterTests(unittest.TestCase):
    def setUp(self):
        self.watch = Mock()
        self.authorize = Mock(return_value=True)
        self.send = Mock(return_value=wire.Receipt(status=wire.Receipt.ACCEPTED, message_id="123"))
        self.send_media = Mock(return_value=wire.Receipt(
            status=wire.Receipt.ACCEPTED, message_id="124", upload=wire.Receipt.UPLOADED,
        ))
        self.adapter = self.make_adapter(self.send_media)

    def make_adapter(self, send_media, platform=ACCOUNT.platform, bot_id=ACCOUNT.bot_id):
        return Adapter(platform, bot_id, watch=self.watch, authorize=self.authorize,
                       send=self.send, send_media=send_media)

    def subscribe(self, *features, events=None):
        self.watch.return_value = iter([incoming()] if events is None else events)
        self.subscription = Context(*features)
        stream = self.adapter.Watch(ACCOUNT, self.subscription)
        self.addCleanup(stream.close)
        self.first = next(stream)
        return stream

    def assert_rejected(self, receipt):
        self.send.assert_not_called()
        self.send_media.assert_not_called()
        self.assertEqual(receipt, wire.Receipt(status=wire.Receipt.REJECTED))

    def assert_abort(self, code, operation, *args):
        with self.assertRaises(Aborted) as caught:
            operation(*args)
        self.assertEqual(caught.exception.code, code)
        self.assertNotIn("private-detail", str(caught.exception))

    def test_single_account_and_exclusive_watch(self):
        for platform, bot_id in [("", "100"), ("mock", " "), ("mock", "中" * 65),
                                 ("bad\u200bplatform", "100")]:
            with self.subTest(platform=platform, bot_id=bot_id), self.assertRaises(ValueError):
                self.make_adapter(None, platform, bot_id)
        for account in [wire.Account(platform="other", bot_id="100"),
                        wire.Account(platform=ACCOUNT.platform, bot_id="101")]:
            self.assert_abort(grpc.StatusCode.PERMISSION_DENIED, next,
                              self.adapter.Watch(account, Context()))
        self.watch.assert_not_called()
        stream = self.subscribe()
        self.assert_abort(grpc.StatusCode.ALREADY_EXISTS, next,
                          self.adapter.Watch(ACCOUNT, Context(MEDIA)))
        self.watch.assert_called_once_with(self.subscription)
        self.assert_rejected(self.adapter.SendMedia(frames(), Context()))
        self.assertEqual(list(stream), [])
        self.assert_rejected(self.adapter.Send(delivery(plain_text="hello"), Context()))
        self.subscribe(MEDIA)
        self.assertTrue(self.first.media_stream)

    def test_unnegotiated_features_fall_back_to_text(self):
        event = incoming(media_stream=True)
        self.subscribe("unknown", events=[
            wire.Incoming(link=wire.LINK_ONLINE), incoming(image_ref="pic"), event,
        ])
        self.assertEqual(self.first, incoming())
        self.assertTrue(event.media_stream)
        self.assert_rejected(self.adapter.Send(delivery(image_ref="pic"), Context()))
        self.assert_rejected(self.adapter.SendMedia(frames(), Context()))
        request, context = delivery(plain_text="hello"), Context()
        self.assertEqual(self.adapter.Send(request, context), self.send.return_value)
        self.send.assert_called_once_with(request, context)

    def test_missing_media_sender_is_unimplemented(self):
        self.adapter = self.make_adapter(None)
        self.subscribe(MEDIA, events=[incoming(media_stream=True)])
        self.assertFalse(self.first.media_stream)
        self.assert_abort(grpc.StatusCode.UNIMPLEMENTED, self.adapter.SendMedia, frames(), Context())
        self.authorize.assert_not_called()
        self.send.assert_not_called()

    def test_link_and_image_negotiation(self):
        online = wire.Incoming(link=wire.LINK_ONLINE)
        event = incoming(image_ref="pic")
        stream = self.subscribe(LINK, IMAGE, MEDIA, events=[online, event])
        self.assertEqual(self.first, online)
        self.assert_rejected(self.adapter.Send(delivery(plain_text="hello"), Context()))
        self.assertEqual(next(stream), incoming(image_ref="pic", media_stream=True))
        self.assertFalse(event.media_stream)
        request, context = delivery(image_ref="pic"), Context()
        self.assertEqual(self.adapter.Send(request, context), self.send.return_value)
        self.send.assert_called_once_with(request, context)

    def test_invalid_incoming_aborts_and_releases_subscription(self):
        for event in [wire.Incoming(link=wire.LINK_UNSPECIFIED),
                      wire.Incoming(link=wire.LINK_ONLINE, connection_id="session"),
                      incoming(sender_id=""), incoming(conversation=wire.Conversation()),
                      incoming(event_id="bad\nid"), incoming(text="x" * 16384)]:
            with self.subTest(kind=event.WhichOneof("content")):
                stream = self.subscribe(LINK, MEDIA, events=[incoming(), event])
                self.assert_abort(grpc.StatusCode.INTERNAL, next, stream)
                self.assert_rejected(self.adapter.SendMedia(frames(), Context()))
        self.subscribe()

    def test_route_and_content_rejections_do_not_reach_transport(self):
        self.subscribe(IMAGE, MEDIA)
        for change in [
            dict(account=wire.Account(platform="other", bot_id="100")),
            dict(account=wire.Account(platform=ACCOUNT.platform, bot_id="101")),
            dict(connection_id="old"), dict(delivery_id=""),
            dict(conversation=wire.Conversation(id="300")),
            dict(conversation=wire.Conversation(scene=wire.PRIVATE, id="bad id")),
            dict(conversation=wire.Conversation(scene=wire.GROUP, id="300", topic_id="\u200b")),
        ]:
            with self.subTest(change=change):
                self.assert_rejected(self.adapter.Send(delivery(plain_text="hi", **change), Context()))
                self.assert_rejected(self.adapter.SendMedia(frames(route=delivery(**change)), Context()))
        for request in [delivery(), delivery(plain_text=" \n"), delivery(plain_text="x" * 4097),
                        delivery(image_ref="a b"), delivery(image_ref="pic", plain_text="hi")]:
            self.assert_rejected(self.adapter.Send(request, Context()))
        for request in [delivery(plain_text="hi"), delivery(image_ref="pic")]:
            self.assert_rejected(self.adapter.SendMedia(frames(route=request), Context()))
        self.authorize.assert_not_called()
        self.authorize.return_value = False
        self.assert_rejected(self.adapter.Send(delivery(plain_text="hi"), Context()))
        self.assert_rejected(self.adapter.SendMedia(frames(), Context()))
        self.assertEqual(self.authorize.call_count, 2)

    def test_cancelled_rpc_or_subscription_blocks_both_senders(self):
        stream = self.subscribe(MEDIA, events=[incoming(), incoming(event_id="next")])
        context = Context()
        context.cancel()
        self.assert_rejected(self.adapter.Send(delivery(plain_text="hi"), context))
        self.assert_rejected(self.adapter.SendMedia(frames(), context))
        self.subscription.cancel()
        self.assert_rejected(self.adapter.Send(delivery(plain_text="hi"), Context()))
        self.assert_rejected(self.adapter.SendMedia(frames(), Context()))
        self.assertEqual(list(stream), [])
        self.authorize.assert_not_called()
        self.subscribe()

    def test_offline_invalidates_connection_even_without_link_negotiation(self):
        results = []

        def events():
            yield incoming()
            yield wire.Incoming(link=wire.LINK_OFFLINE)
            results.append(self.adapter.Send(delivery(plain_text="hi"), Context()))
            results.append(self.adapter.SendMedia(frames(), Context()))
            yield incoming(connection_id="new")

        stream = self.subscribe(MEDIA, events=events())
        self.assertEqual(next(stream).connection_id, "new")
        for receipt in results:
            self.assert_rejected(receipt)
        request = delivery(plain_text="hi", connection_id="new")
        self.assertEqual(self.adapter.Send(request, Context()), self.send.return_value)
        self.send.assert_called_once()

    def test_upload_rechecks_authorization_and_connection_at_eof(self):
        offline = wire.Incoming(link=wire.LINK_OFFLINE)
        for change in ["rpc", "watch", "offline", "reconnect", "revoke"]:
            with self.subTest(change=change):
                self.authorize.return_value = True
                event = offline if change == "offline" else incoming(connection_id="new")
                stream = self.subscribe(MEDIA, LINK, events=[incoming(), event])
                context = Context()

                def interrupted():
                    yield from frames()
                    if change == "rpc":
                        context.cancel()
                    elif change == "watch":
                        self.subscription.cancel()
                    elif change == "revoke":
                        self.authorize.return_value = False
                    else:
                        next(stream)

                self.assert_rejected(self.adapter.SendMedia(interrupted(), context))
                stream.close()

    def test_inflight_upload_cannot_cross_subscriptions_with_same_connection_id(self):
        old = self.subscribe(MEDIA)

        def interrupted():
            yield from frames()
            old.close()
            self.subscribe(MEDIA)

        self.assert_rejected(self.adapter.SendMedia(interrupted(), Context()))
        self.assertEqual(self.adapter.SendMedia(frames(), Context()), self.send_media.return_value)
        self.send_media.assert_called_once()

    def test_subscription_changes_while_waiting_for_first_route(self):
        old = self.subscribe(MEDIA)

        def delayed_route():
            old.close()
            self.subscribe(MEDIA)
            yield from frames()

        self.assert_rejected(self.adapter.SendMedia(delayed_route(), Context()))

    def test_disconnect_invalidates_media_even_if_transport_reuses_id(self):
        stream = self.subscribe(MEDIA, LINK, events=[
            incoming(), wire.Incoming(link=wire.LINK_OFFLINE), incoming(event_id="new"),
        ])

        def interrupted():
            yield from frames()
            self.assertEqual(next(stream).link, wire.LINK_OFFLINE)
            self.assertEqual(next(stream).connection_id, "session")

        self.assert_rejected(self.adapter.SendMedia(interrupted(), Context()))
        self.assertEqual(self.adapter.SendMedia(frames(), Context()), self.send_media.return_value)

    def test_plugin_callback_error_is_redacted(self):
        handle = Mock(side_effect=ValueError("private-detail"))
        plugin = Plugin("example", ["/test"], [], handle)
        self.assert_abort(grpc.StatusCode.INTERNAL, plugin.Handle, wire.Event(text="/test"), Context())
        self.assert_abort(grpc.StatusCode.PERMISSION_DENIED, plugin.Handle, wire.Event(text="/other"), Context())
        handle.assert_called_once()

    def test_cancel_during_text_authorization_blocks_send(self):
        self.subscribe()
        context = Context()

        def authorize(route):
            context.cancel()
            return True

        self.authorize.side_effect = authorize
        self.assert_rejected(self.adapter.Send(delivery(plain_text="hi"), context))

    def test_cancel_during_final_media_authorization_blocks_send(self):
        self.subscribe(MEDIA)
        context = Context()

        def authorize(route):
            context.cancel()
            return True

        def upload():
            yield from frames()
            self.authorize.side_effect = authorize

        self.assert_rejected(self.adapter.SendMedia(upload(), context))

    def test_subscription_changes_during_final_media_authorization(self):
        old = self.subscribe(MEDIA)

        def authorize(route):
            old.close()
            self.subscribe(MEDIA)
            return True

        def upload():
            yield from frames()
            self.authorize.side_effect = authorize

        self.assert_rejected(self.adapter.SendMedia(upload(), Context()))

    def test_rejects_invalid_header_before_reading_body(self):
        self.subscribe(MEDIA)
        route, header, chunk, digest = frames()
        fields = dict(name="a.png", mime="image/png", size=len(PNG))
        invalid_headers = [wire.MediaHeader(**(fields | change)) for change in [
            dict(size=0), dict(size=8_000_001), dict(mime="image/jpeg"),
            dict(name="../a.png"), dict(name="a.b.png"), dict(name="a.png\n"),
            dict(name="a.PNG"), dict(name="a" * 65 + ".png"), dict(name="中" * 42 + ".png"),
            dict(name="a.txt", mime="text/plain"), dict(name="a.gif", mime="image/gif"),
        ]]
        # Append an unknown varint field (number 4) to an otherwise valid header.
        invalid_headers.append(wire.MediaHeader.FromString(header.media.SerializeToString() + b"\x20\x01"))
        for invalid in invalid_headers:
            with self.subTest(header=invalid):
                source = iter([route, wire.ReplyFrame(media=invalid), chunk, digest])
                self.assert_rejected(self.adapter.SendMedia(source, Context()))
                self.assertIs(next(source), chunk)

    def test_rejects_malformed_frames_and_bad_digests(self):
        self.subscribe(MEDIA)
        route, header, chunk, digest = frames()
        message = wire.ReplyFrame(message=wire.Message())
        data = b"x" * 32769
        start, meta, _, _, end = frames(data)
        for case, source in {
            "empty": [], "missing route": [header, chunk, digest], "route only": [route],
            "second route": [route, route, header, chunk, digest],
            "message": [route, header, message, digest],
            "missing data": [route, header, digest],
            "empty chunk": [route, header, wire.ReplyFrame(chunk=b""), chunk, digest],
            "short": [route, header, wire.ReplyFrame(chunk=PNG[:-1]), digest],
            "long": [route, header, wire.ReplyFrame(chunk=PNG + b"x"), digest],
            "oversized chunk": [start, meta, wire.ReplyFrame(chunk=data), end],
            "short first chunk": [start, meta, wire.ReplyFrame(chunk=data[:1]),
                                  wire.ReplyFrame(chunk=data[1:]), end],
            "missing digest": [route, header, chunk],
            "short digest": [route, header, chunk, wire.ReplyFrame(sha256=digest.sha256[:-1])],
            "wrong digest": [route, header, chunk, wire.ReplyFrame(sha256=bytes(32))],
            "duplicate digest": [*frames(), digest],
            "trailing message": [*frames(), message],
            "trailing route": [*frames(), route],
        }.items():
            with self.subTest(case=case):
                self.assert_rejected(self.adapter.SendMedia(iter(source), Context()))
        self.assertEqual(self.adapter.SendMedia(frames(), Context()), self.send_media.return_value)
        self.send_media.assert_called_once()

    def test_chunk_boundaries_inclusive_limit_and_receipt_passthrough(self):
        self.subscribe(MEDIA)
        receipt = wire.Receipt(status=wire.Receipt.UNKNOWN, upload=wire.Receipt.UPLOADED)
        received = []

        def capture(route, media, context):
            received.append((media.source.tell(), media.source.read()))
            return receipt

        self.send_media.side_effect = capture
        for size in [32768, 32769, 8_000_000]:
            with self.subTest(size=size):
                # Synthetic MP4 boxes keep the stream length exact at each boundary.
                prefix = b"\x00\x00\x00\x14ftypisom\x00\x00\x00\x00mp42\x00\x00\x00\x09moovx"
                data = prefix + (size - len(prefix)).to_bytes(4, "big") + b"mdat"
                data += bytes(size - len(data))
                context = Context()
                source = frames(data, name="clip.mp4", mime="video/mp4")
                self.assertEqual(self.adapter.SendMedia(source, context), receipt)
                self.send_media.assert_called_once()
                route, media, actual_context = self.send_media.call_args.args
                self.assertEqual(route, delivery())
                self.assertIs(actual_context, context)
                self.assertEqual((media.name, media.mime, media.size), ("clip.mp4", "video/mp4", size))
                self.assertEqual(received, [(0, data)])
                self.assertTrue(media.source.closed)
                received.clear()
                self.send_media.reset_mock()
        self.send.assert_not_called()

    def test_only_one_upload_until_clean_eof_and_slot_is_reusable(self):
        self.subscribe(MEDIA)
        at_digest, finish = threading.Event(), threading.Event()

        def pending():
            yield from frames()
            at_digest.set()
            if not finish.wait(5):
                raise TimeoutError

        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(self.adapter.SendMedia, pending(), Context())
            try:
                self.assertTrue(at_digest.wait(2))
                second = frames()
                other = pool.submit(self.adapter.SendMedia, second, Context())
                self.assert_rejected(other.result(timeout=2))
                self.assertEqual(next(second).WhichOneof("content"), "route")
            finally:
                finish.set()
            self.assertEqual(first.result(timeout=2), self.send_media.return_value)
        self.send_media.assert_called_once()
        self.assertEqual(self.adapter.SendMedia(frames(), Context()), self.send_media.return_value)
        self.assertEqual(self.send_media.call_count, 2)

    def test_failed_uploads_close_storage_and_release_slot(self):
        self.subscribe(MEDIA)
        opened = []

        def track_storage(*args, **kwargs):
            storage = tempfile.SpooledTemporaryFile(*args, **kwargs)
            opened.append(storage)
            return storage

        def cancelled(context):
            source = frames()
            yield next(source)
            yield next(source)
            context.cancel()
            yield from source

        def broken_eof():
            yield from frames()
            raise OSError("private-detail")

        with patch("bot567.adapter.SpooledTemporaryFile", side_effect=track_storage):
            context = Context()
            self.assert_rejected(self.adapter.SendMedia(cancelled(context), context))
            self.assertTrue(opened.pop().closed)
            self.assert_rejected(self.adapter.SendMedia(iter(list(frames())[:-1]), Context()))
            self.assertTrue(opened.pop().closed)
            self.assert_abort(grpc.StatusCode.INTERNAL, self.adapter.SendMedia, broken_eof(), Context())
            self.assertTrue(opened.pop().closed)
            self.send_media.assert_not_called()
            self.send_media.side_effect = RuntimeError("private-detail")
            self.assert_abort(grpc.StatusCode.INTERNAL, self.adapter.SendMedia, frames(), Context())
            self.send_media.assert_called_once()
            self.assertTrue(opened.pop().closed)
        self.send_media.side_effect = None
        self.assertEqual(self.adapter.SendMedia(frames(), Context()), self.send_media.return_value)
        self.assertEqual(self.send_media.call_count, 2)

    def test_callback_errors_are_redacted_and_never_retried(self):
        self.watch.side_effect = RuntimeError("private-detail")
        self.assert_abort(grpc.StatusCode.INTERNAL, next, self.adapter.Watch(ACCOUNT, Context()))
        self.watch.side_effect = None
        self.subscribe(MEDIA)
        request = delivery(plain_text="hi")
        self.authorize.side_effect = RuntimeError("private-detail")
        self.assert_abort(grpc.StatusCode.INTERNAL, self.adapter.Send, request, Context())
        self.assert_abort(grpc.StatusCode.INTERNAL, self.adapter.SendMedia, frames(), Context())
        self.send.assert_not_called()
        self.send_media.assert_not_called()
        self.authorize.side_effect = None
        self.send.side_effect = RuntimeError("private-detail")
        self.assert_abort(grpc.StatusCode.INTERNAL, self.adapter.Send, request, Context())
        self.send.assert_called_once()
        self.send.side_effect = None
        self.send.return_value = self.send_media.return_value = "private-detail"
        self.assert_abort(grpc.StatusCode.INTERNAL, self.adapter.Send, request, Context())
        self.assert_abort(grpc.StatusCode.INTERNAL, self.adapter.SendMedia, frames(), Context())
        self.assertEqual(self.send.call_count, 2)
        self.send_media.assert_called_once()

    def test_worker_rejects_unsafe_paths_before_creating_server(self):
        with tempfile.TemporaryDirectory() as directory, patch("bot567._worker.grpc.server") as server:
            root = Path(directory).resolve()
            public = root / "public"
            public.mkdir()
            public.chmod(0o755)
            alias = root / "alias"
            alias.symlink_to(root, target_is_directory=True)
            for path in [public, public / "worker.sock", alias / "worker.sock",
                         root / "a?b", root / "a#b", root / "a%b", Path("relative.sock")]:
                with self.subTest(path=path), self.assertRaises(ValueError):
                    self.adapter.serve(str(path))
            server.assert_not_called()
