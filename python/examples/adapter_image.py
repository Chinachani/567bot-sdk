"""One synthetic image on a loopback-only adapter socket."""

import base64
import secrets
import sys
import threading

from bot567 import Adapter, wire


def main(path):
    reference = secrets.token_hex(16)
    room = wire.Conversation(scene=wire.PRIVATE, id="300")

    def watch(context):
        stop = threading.Event()
        if not context.add_callback(stop.set):
            return
        yield wire.Incoming(conversation=room, event_id="8", sender_id="300", text="/test",
                            connection_id="session", image_ref=reference)
        stop.wait()

    def authorize(route):
        return (route.connection_id == "session" and route.conversation == room
                and route.image_ref == reference and bool(route.delivery_id))

    def send(route, context):
        if not context.is_active() or route.image_ref != reference:
            return wire.Receipt(status=wire.Receipt.REJECTED)
        return wire.Receipt(status=wire.Receipt.ACCEPTED, message_id="125")

    def read_image(request, context):
        if not context.is_active() or request.image_ref != reference:
            raise ValueError("Image unavailable")
        return base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        )

    Adapter("onebot_v11", "100", watch=watch, authorize=authorize,
            read_image=read_image, send=send).serve(path)


if __name__ == "__main__":
    main(sys.argv[1])
