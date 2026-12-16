"""Read the host's bounded JPEG thumbnail for this invocation."""

from .v2 import runtime_pb2 as wire


def read_image_input(event: wire.Event) -> "wire.ImageInput | None":
    """Return None without access. Check unavailable before testing jpeg for emptiness."""
    if "image_input" not in event.DESCRIPTOR.fields_by_name or not event.HasField("image_input"):
        return None
    image = event.image_input
    jpeg = image.jpeg
    if event.HasField("handler") or (jpeg and (image.unavailable or not _thumbnail(jpeg))):
        raise ValueError("Invalid image input")
    return wire.ImageInput(jpeg=jpeg, unavailable=image.unavailable)


def _thumbnail(data: bytes) -> bool:
    # Walk JPEG segments without allocating a pixel buffer. Only a plain
    # JFIF header is allowed alongside the frame, tables and compressed scans.
    if len(data) > 32768 or not data.startswith(b"\xff\xd8"):
        return False
    frame = quantization = huffman = scanned = False
    pos = 2
    while pos + 2 <= len(data):
        if data[pos] != 0xff:
            return False
        marker = data[pos + 1]
        pos += 2
        if marker == 0xff:  # Fill byte before a marker.
            pos -= 1
            continue
        if marker == 0xd9:
            return scanned and pos == len(data)
        size = int.from_bytes(data[pos:pos + 2], "big")
        if size < 2 or pos + size > len(data):
            return False
        segment = data[pos + 2:pos + size]
        pos += size
        if marker == 0xe0:
            if size != 16 or not segment.startswith(b"JFIF\0") or segment[-2:] != b"\0\0":
                return False
        elif marker == 0xdb:
            if size < 67:
                return False
            quantization = True
        elif marker == 0xc4:
            if size < 20:
                return False
            huffman = True
        elif marker in (0xc0, 0xc1, 0xc2):
            if frame or size < 11 or segment[0] != 8 or size != 8 + 3 * segment[5]:
                return False
            height = int.from_bytes(segment[1:3], "big")
            width = int.from_bytes(segment[3:5], "big")
            if not (1 <= width <= 320 and 1 <= height <= 320):
                return False
            frame = True
        elif marker == 0xda:
            if not (frame and quantization and huffman) or size < 8 or size != 6 + 2 * segment[0]:
                return False
            # Skip stuffed bytes and restart markers inside the entropy-coded scan.
            end = data.find(b"\xff", pos)
            while 0 <= end < len(data) - 1 and (data[end + 1] == 0 or 0xd0 <= data[end + 1] <= 0xd7):
                end = data.find(b"\xff", end + 2)
            if end <= pos:
                return False
            scanned = True
            pos = end
        elif marker != 0xdd or size != 4:
            return False
    return False
