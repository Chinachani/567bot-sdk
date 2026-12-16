import base64
import unittest

from bot567 import read_image_input, wire


# A 320 x 1 grayscale JPEG.
JPEG = base64.b64decode(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwg"
    "JC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAUABAREA/8QAFQABAQAAAAAAAAAAAAAAAAAA"
    "AAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAA/AJ/AAAAAAAAAAAAAf//Z"
)


class ImageInputTests(unittest.TestCase):
    def test_presence_and_status_round_trip(self):
        for image in (None, wire.ImageInput(), wire.ImageInput(unavailable=True), wire.ImageInput(jpeg=JPEG)):
            event = wire.Event(text="/photo", image_handle="opaque", image_input=image)
            received = wire.Event.FromString(event.SerializeToString())
            result = read_image_input(received)
            self.assertEqual(result, image)
            if result is not None:
                result.Clear()
                self.assertEqual(received.image_input, image)

    def test_byte_limit_includes_jpeg_fill_bytes(self):
        jpeg = JPEG[:2] + b"\xff" * (32768 - len(JPEG)) + JPEG[2:]
        event = wire.Event(text="/photo", image_input=wire.ImageInput(jpeg=jpeg))
        self.assertEqual(read_image_input(event).jpeg, jpeg)
        event.image_input.jpeg = jpeg[:2] + b"\xff" + jpeg[2:]
        with self.assertRaises(ValueError):
            read_image_input(event)

    def test_rejects_invalid_input(self):
        frame = JPEG.index(b"\xff\xc0")
        for jpeg in (
            b"invalid", b"\xff\xd8\xff\xd9", JPEG[:-1], JPEG + JPEG,
            JPEG[:2] + b"\xff\xe1\x00\x06Exif" + JPEG[2:],
            JPEG[:frame + 5] + b"\x01\x41" + JPEG[frame + 7:],
            JPEG[:frame + 7] + b"\x01\x41" + JPEG[frame + 9:],
        ):
            with self.assertRaisesRegex(ValueError, "^Invalid image input$"):
                read_image_input(wire.Event(text="/photo", image_input=wire.ImageInput(jpeg=jpeg)))
        with self.assertRaises(ValueError):
            read_image_input(wire.Event(text="/photo", image_input=wire.ImageInput(jpeg=JPEG, unavailable=True)))
        with self.assertRaises(ValueError):
            read_image_input(wire.Event(handler="again", image_input=wire.ImageInput(jpeg=JPEG)))
