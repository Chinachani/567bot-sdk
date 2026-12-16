import { crc32, inflateSync } from "node:zlib";
import { validJpeg } from "./image-input.js";

const signature = Buffer.from("89504e470d0a1a0a", "hex");
const adam7 = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
  [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
] as const;

// Check the complete static PNG envelope before writing any source bytes.
// Bound decompression by the dimensions, including per-pass row padding.
function staticPng(data: Buffer) {
  if (data.length < 45 || data.readUInt32BE(8) !== 13 || data.toString("latin1", 12, 16) !== "IHDR") return false;
  const width = data.readUInt32BE(16), height = data.readUInt32BE(20);
  const depth = data.readUInt8(24), color = data.readUInt8(25), interlace = data.readUInt8(28);
  const channels = [1, 0, 3, 1, 2, 0, 4][color];
  if (!width || !height || width > 4096 || height > 4096 || width * height > 2_500_000 ||
      !channels || ![1, 2, 4, 8, 16].includes(depth) || (depth < 8 && channels > 1) ||
      (color === 3 && depth === 16) || data[26] || data[27] || interlace > 1) return false;

  const compressed = Buffer.alloc(data.length);
  let used = 0, palette = false, started = false, ended = false;
  for (let pos = 8; pos + 12 <= data.length;) {
    const size = data.readUInt32BE(pos);
    const end = pos + 8 + size;
    if (end + 4 > data.length || crc32(data.subarray(pos + 4, end)) !== data.readUInt32BE(end)) return false;
    const type = data.toString("latin1", pos + 4, pos + 8);
    if (type === "IDAT") {
      if (ended || (color === 3 && !palette)) return false;
      started = true;
      used += data.copy(compressed, used, pos + 8, end);
    } else if (type === "IEND") {
      if (size || end + 4 !== data.length || !used) return false;
      const passes = interlace ? adam7 : [[0, 0, 1, 1]] as const;
      const layout = passes.map(([x, y, dx, dy]) => ({
        stride: 1 + Math.ceil(Math.ceil((width - x) / dx) * channels * depth / 8),
        count: width <= x || height <= y ? 0 : Math.ceil((height - y) / dy),
      }));
      const expected = layout.reduce((sum, p) => sum + p.stride * p.count, 0);
      const rows = inflateSync(compressed.subarray(0, used), {
        maxOutputLength: expected, rejectGarbageAfterEnd: true,
      });
      if (rows.length !== expected) return false;
      let offset = 0;
      for (const { stride, count } of layout) {
        for (let i = 0; i < count; i++, offset += stride) {
          if (rows.readUInt8(offset) > 4) return false;
        }
      }
      return true;
    } else if (type === "PLTE") {
      if (palette || started || color === 0 || color === 4 || !size || size % 3 ||
          size > 768 || (color === 3 && size > 3 * 2 ** depth)) return false;
      palette = true;
    } else if (pos !== 8) {
      if (["acTL", "fcTL", "fdAT"].includes(type) || !/^[a-z][a-zA-Z][A-Z][a-zA-Z]$/.test(type)) return false;
      ended = started;
    }
    pos = end + 4;
  }
  return false;
}

export function imageSourceHeader(data: Buffer) {
  if (data.length && data.length <= 4 << 20) {
    if (data.subarray(0, 8).equals(signature) && staticPng(data)) {
      return { name: "input.png", mime: "image/png", size: data.length };
    }
    if (validJpeg(data, "original")) return { name: "input.jpg", mime: "image/jpeg", size: data.length };
  }
  throw new Error("Unsupported image");
}
