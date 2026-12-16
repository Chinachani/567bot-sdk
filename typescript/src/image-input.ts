import type { Event__Output as Event } from "./generated/bot567/v2/Event.js";
import type { ImageInput__Output as ImageInput } from "./generated/bot567/v2/ImageInput.js";

export type { ImageInput };

/** Returns null without access. Check unavailable before testing jpeg.length. */
export function readImageInput(event: Event): ImageInput | null {
  const input = event.image_input;
  if (input == null) return null;
  if (event.handler !== undefined || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some(key => key !== "jpeg" && key !== "unavailable")) {
    throw new Error("Invalid image input");
  }
  const { jpeg = Buffer.alloc(0), unavailable = false } = input;
  if (!(jpeg instanceof Uint8Array) || typeof unavailable !== "boolean" ||
      jpeg.byteLength > 32768 || (unavailable && jpeg.byteLength > 0)) {
    throw new Error("Invalid image input");
  }
  const copy = Buffer.alloc(jpeg.byteLength);
  copy.set(jpeg);
  if (copy.length && !isThumbnail(copy)) throw new Error("Invalid image input");
  return { jpeg: copy, unavailable };
}

// Check the JPEG framing and dimensions without allocating a pixel buffer.
// Allow a plain JFIF header, but no embedded thumbnails, metadata or comments.
function isThumbnail(data: Buffer): boolean {
  if (data.length < 4 || data.readUInt16BE(0) !== 0xffd8) return false;
  let frame = false, quantization = false, huffman = false, scanned = false;
  let pos = 2;
  while (pos + 2 <= data.length) {
    if (data[pos++] !== 0xff) return false;
    const marker = data.readUInt8(pos++);
    if (marker === 0xff) {
      pos--;
      continue;
    }
    if (marker === 0xd9) return scanned && pos === data.length;
    if (pos + 2 > data.length) return false;
    const size = data.readUInt16BE(pos);
    if (size < 2 || pos + size > data.length) return false;
    const start = pos + 2;
    pos += size;
    if (marker === 0xe0) {
      if (size !== 16 || data.toString("latin1", start, start + 5) !== "JFIF\0" ||
          data.readUInt16BE(pos - 2) !== 0) return false;
    } else if (marker === 0xdb) {
      if (size < 67) return false;
      quantization = true;
    } else if (marker === 0xc4) {
      if (size < 20) return false;
      huffman = true;
    } else if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (frame || size < 11 || data[start] !== 8 || size !== 8 + 3 * data.readUInt8(start + 5)) return false;
      const height = data.readUInt16BE(start + 1), width = data.readUInt16BE(start + 3);
      if (!width || !height || width > 320 || height > 320) return false;
      frame = true;
    } else if (marker === 0xda) {
      if (!frame || !quantization || !huffman || size < 8 || size !== 6 + 2 * data.readUInt8(start)) return false;
      // Stuffed bytes and restart markers belong to the compressed scan.
      let end = data.indexOf(0xff, pos);
      while (end >= 0 && end + 1 < data.length) {
        const next = data.readUInt8(end + 1);
        if (next !== 0 && (next < 0xd0 || next > 0xd7)) break;
        end = data.indexOf(0xff, end + 2);
      }
      if (end <= pos) return false;
      scanned = true;
      pos = end;
    } else if (marker !== 0xdd || size !== 4) {
      return false;
    }
  }
  return false;
}
