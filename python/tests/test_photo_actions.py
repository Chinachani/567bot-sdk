import hashlib
import unittest
from typing import get_type_hints
from unittest.mock import Mock

import grpc

from bot567 import Media, Plugin, action, photo_actions, prefill, wire


class PhotoActionTests(unittest.TestCase):
    def setUp(self):
        self.view = action("预览", "/menu preview", separate_reply=True)
        self.ask = action("提问", "/menu ask", prompt="请回复问题")
        self.actions = photo_actions([[self.view], [self.ask]], caption="图片", reply_action=2,
                                     action_ttl_seconds=120)
        self.context = Mock()
        self.context.abort.side_effect = grpc.RpcError
        self.plugin = Plugin("example", ["/menu"], [], lambda event: self.media,
                             required_features=["message.media_stream", "message.photo_actions.v1"])

    def test_types_and_limits(self):
        self.assertEqual(get_type_hints(Media)["actions"], wire.PhotoActions | None)
        self.assertEqual(get_type_hints(Media.from_bytes)["actions"], wire.PhotoActions | None)
        self.assertEqual(get_type_hints(photo_actions)["return"], wire.PhotoActions)
        self.assertEqual(wire.Event(photo_actions=True).SerializeToString(), b"\x68\x01")
        self.assertFalse(wire.Event().photo_actions)
        self.assertEqual(wire.ReplyFrame.PHOTO_FIELD_NUMBER, 6)
        rows = [[self.view] * 3] * 7 + [[self.view, self.view, self.ask]]
        controls = photo_actions(rows, caption="😀" * 128, reply_action=24, action_ttl_seconds=300)
        self.assertEqual(controls.rows[-1].cells[-1], self.ask)
        self.assertEqual(photo_actions([[self.ask]]), wire.PhotoActions(rows=[wire.Row(cells=[self.ask])]))

    def test_invalid_controls(self):
        mixed = action("冲突", "/menu")
        mixed.prefill = "/menu "
        conflict = action("冲突", "/menu", prompt="问题")
        conflict.action.separate_reply = True
        for rows in ([], [None], [[]], [[self.ask]] * 9, [[self.view] * 5], [[self.view] * 4] * 6 + [[self.ask]],
                     [[wire.Cell(text="文本")]], [[prefill("草稿", "/menu ")]], [[mixed]], [[conflict]],
                     [[action("字" * 33, "/menu")]], [[action("", "/menu")]], [[action("操作", "/menu\nnext")]], [["text"]]):
            with self.subTest(rows=rows), self.assertRaises(ValueError):
                photo_actions(rows)
        for options in ({"caption": "a\nb"}, {"caption": "a\u2028b"}, {"caption": "a\u202eb"}, {"caption": "😀" * 129},
                        {"caption": None}, {"reply_action": 1}, {"reply_action": 3}, {"reply_action": -1},
                        {"reply_action": True}, {"action_ttl_seconds": 301}, {"action_ttl_seconds": 1.5}):
            with self.subTest(options=options), self.assertRaises(ValueError):
                photo_actions([[self.view, self.ask]], **options)

    def test_optional_capability_and_ordinary_media(self):
        hello = wire.Hello(api_version=2, features=["message.media_stream"])
        with self.assertRaises(grpc.RpcError):
            self.plugin.Handshake(hello, self.context)
        self.assertEqual(self.context.abort.call_args.args[0], grpc.StatusCode.FAILED_PRECONDITION)
        hello.features.append("message.photo_actions.v1")
        self.assertEqual(self.plugin.Handshake(hello, self.context), self.plugin.manifest)
        self.media = Media.from_bytes("a.png", "image/png", b"abc")
        self.assertIsNone(self.media.actions)
        event = wire.Event(text="/menu", media_limits=[wire.MediaLimit(mime="image/png", max_bytes=3)])
        frames = list(self.plugin.HandleStream(event, self.context))
        self.assertEqual([f.WhichOneof("content") for f in frames], ["media", "chunk", "sha256"])

    def test_photo_and_plain_media_frames(self):
        data = b"x" * 32768 + b"end"
        for mime, name, controls in (("image/png", "a.png", self.actions), ("image/jpeg", "a.jpg", self.actions),
                                     ("image/png", "a.png", None), ("text/plain", "a.txt", None)):
            with self.subTest(mime=mime, controls=controls is not None):
                event = wire.Event(text="/menu", photo_actions=True,
                                   media_limits=[wire.MediaLimit(mime=mime, max_bytes=len(data))])
                self.media = Media.from_bytes(name, mime, data, actions=controls)
                frames = [wire.ReplyFrame.FromString(f.SerializeToString())
                          for f in self.plugin.HandleStream(event, self.context)]
                header = wire.MediaHeader(name=name, mime=mime, size=len(data))
                first = wire.ReplyFrame(media=header)
                if controls is not None:
                    first = wire.ReplyFrame(photo=wire.PhotoReply(media=header, actions=controls))
                self.assertEqual(frames, [first, wire.ReplyFrame(chunk=data[:32768]),
                                          wire.ReplyFrame(chunk=b"end"),
                                          wire.ReplyFrame(sha256=hashlib.sha256(data).digest())])
                self.assertTrue(self.media.source.closed)

    def test_rejected_before_first_frame_and_source_closed(self):
        foreign = photo_actions([[action("其他", "/menu2 ask")]])
        invalid = photo_actions([[self.ask]])
        invalid.rows[0].cells[0].prefill = "/menu "
        for enabled, mime, maximum, controls, expected in (
            (False, "image/png", 3, self.actions, grpc.StatusCode.PERMISSION_DENIED),
            (True, "text/plain", 3, self.actions, grpc.StatusCode.INVALID_ARGUMENT),
            (True, "image/gif", 3, self.actions, grpc.StatusCode.INVALID_ARGUMENT),
            (True, "image/png", 2, self.actions, grpc.StatusCode.INVALID_ARGUMENT),
            (True, "image/png", 3, foreign, grpc.StatusCode.INVALID_ARGUMENT),
            (True, "image/png", 3, invalid, grpc.StatusCode.INVALID_ARGUMENT),
            (True, "image/png", 3, wire.Row(), grpc.StatusCode.INVALID_ARGUMENT),
        ):
            with self.subTest(enabled=enabled, mime=mime, maximum=maximum):
                self.media = Media.from_bytes("a.png", mime, b"abc", actions=controls)
                event = wire.Event(text="/menu", photo_actions=enabled,
                                   media_limits=[wire.MediaLimit(mime=mime, max_bytes=maximum)])
                with self.assertRaises(grpc.RpcError):
                    next(self.plugin.HandleStream(event, self.context))
                self.assertEqual(self.context.abort.call_args.args[0], expected)
                self.assertTrue(self.media.source.closed)
