"""Offline adapter fixture. Never connects to a messaging platform."""

import sys
import threading

from bot567 import Adapter, wire


def watch(context):
    stopped = threading.Event()
    if not context.add_callback(stopped.set):
        return
    yield wire.Incoming(link=wire.LINK_ONLINE)
    room = wire.Conversation(scene=wire.PRIVATE, id="300")
    for number, command in (("4", "/menu"), ("5", "/menu export"), ("5", "/menu export")):
        yield wire.Incoming(conversation=room, event_id=number, sender_id="300",
                            text=command, connection_id="session")
    stopped.wait()


def authorize(route):
    # A real adapter must check its live connection and target here and
    # send only through the authorized transport, never its replacement.
    return (route.connection_id == "session" and not route.image_ref
            and route.conversation == wire.Conversation(scene=wire.PRIVATE, id="300"))


def send(route, context):
    if not context.is_active() or not route.plain_text.startswith(("fixture", "【长列表示例】", "【工具菜单】")):
        return wire.Receipt(status=wire.Receipt.REJECTED)
    return wire.Receipt(status=wire.Receipt.ACCEPTED, message_id="123")


def send_media(route, media, context):
    source = media.source
    if (not context.is_active() or media.name != "palette.png" or media.mime != "image/png"
            or media.size < 45 or source.read(8) != b"\x89PNG\r\n\x1a\n"):
        return wire.Receipt(status=wire.Receipt.REJECTED)
    source.seek(-12, 2)
    if source.read(12) != b"\x00\x00\x00\x00IEND\xaeB`\x82":
        return wire.Receipt(status=wire.Receipt.REJECTED)
    return wire.Receipt(status=wire.Receipt.ACCEPTED, message_id="124", upload=wire.Receipt.UPLOADED)


if __name__ == "__main__":
    Adapter("onebot_v11", "100", watch=watch, authorize=authorize,
            send=send, send_media=send_media).serve(sys.argv[1])
