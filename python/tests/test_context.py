import unittest

from bot567 import message, paragraph, wire


class ContextTests(unittest.TestCase):
    def test_optional_metadata_and_quote(self):
        event = wire.Event(text="/hello")
        self.assertFalse(event.HasField("message_context"))
        event.message_context.member_nickname = "你好"
        event.message_context.mentions.add(member_id="member")
        received = wire.Event.FromString(event.SerializeToString())
        self.assertEqual(received.message_context.mentions[0].member_id, "member")
        self.assertFalse(message(paragraph("ok")).quote_source)
        self.assertTrue(message(paragraph("ok"), quote_source=True).quote_source)
