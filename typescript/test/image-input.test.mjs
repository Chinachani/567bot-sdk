import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { loadFileDescriptorSetFromBuffer } from "@grpc/proto-loader";
import { readImageInput } from "@567bot/sdk";
import { imageSourceHeader } from "../dist/image-source.js";

// A 320 x 1 grayscale JPEG.
const jpeg = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwg" +
  "JC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAUABAREA/8QAFQABAQAAAAAAAAAAAAAAAAAA" +
  "AAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAA/AJ/AAAAAAAAAAAAAf//Z", "base64",
);

test("both plugin RPCs preserve absent, empty, unavailable and readable image input", () => {
  assert.equal(readImageInput({ text: "/photo" }), null);
  const descriptor = readFileSync(new URL("../dist/runtime.bin", import.meta.url));
  const schema = loadFileDescriptorSetFromBuffer(descriptor, {
    keepCase: true, oneofs: true, defaults: true, enums: String, longs: String,
  });
  const { Handle, HandleStream } = schema["bot567.v2.Plugin"];
  for (const rpc of [Handle, HandleStream]) {
    assert.deepEqual(rpc.requestSerialize({ image_input: {} }), Buffer.from([0x62, 0]));
    const receive = image_input => rpc.requestDeserialize(rpc.requestSerialize({
      text: "/photo", image_handle: "opaque", image_input,
    }));
    assert.equal(readImageInput(receive()), null);
    assert.deepEqual(readImageInput(receive({})), { jpeg: Buffer.alloc(0), unavailable: false });
    assert.deepEqual(readImageInput(receive({ unavailable: true })), { jpeg: Buffer.alloc(0), unavailable: true });
    const event = receive({ jpeg });
    const result = readImageInput(event);
    assert.deepEqual(result, { jpeg, unavailable: false });
    result.jpeg.fill(0);
    assert.deepEqual(event.image_input.jpeg, jpeg);
    assert.throws(() => readImageInput(receive({ unavailable: true, jpeg })), /Invalid image input/);
  }
});

test("the byte limit includes JPEG fill bytes", () => {
  const padded = size => Buffer.concat([jpeg.subarray(0, 2), Buffer.alloc(size - jpeg.length, 0xff), jpeg.subarray(2)]);
  const data = padded(32768);
  assert.deepEqual(readImageInput({ image_input: { jpeg: data } }).jpeg, data);
  assert.throws(() => readImageInput({ image_input: { jpeg: padded(32769) } }), /Invalid image input/);
});

test("malformed images and callbacks are rejected without echoing input", () => {
  const frame = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
  const wide = Buffer.from(jpeg), tall = Buffer.from(jpeg);
  wide.writeUInt16BE(321, frame + 7);
  tall.writeUInt16BE(321, frame + 5);
  const metadata = Buffer.concat([jpeg.subarray(0, 2), Buffer.from("ffe1000645786966", "hex"), jpeg.subarray(2)]);
  for (const data of [
    "invalid", null, Buffer.from("invalid"), Buffer.from("ffd8ffd9", "hex"), jpeg.subarray(0, -1),
    Buffer.concat([jpeg, jpeg]), metadata, wide, tall,
  ]) {
    assert.throws(() => readImageInput({ image_input: { jpeg: data } }), { message: "Invalid image input" });
  }
  assert.throws(() => readImageInput({ image_input: { unavailable: "false" } }), /Invalid image input/);
  assert.throws(() => readImageInput({ image_input: { path: "private" } }), { message: "Invalid image input" });
  assert.throws(() => readImageInput({ handler: "again", image_input: { jpeg } }), /Invalid image input/);
});

test("original JPEG permits metadata but rejects multi-picture, excessive dimensions and trailing bytes", () => {
  const withSegment = hex => Buffer.concat([jpeg.subarray(0, 2), Buffer.from(hex, "hex"), jpeg.subarray(2)]);
  const metadata = withSegment("ffe1000645786966");
  assert.equal(imageSourceHeader(metadata).name, "input.jpg");
  const frame = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
  const wide = Buffer.from(jpeg), large = Buffer.from(jpeg);
  wide.writeUInt16BE(4097, frame + 7);
  large.writeUInt16BE(2000, frame + 7);
  large.writeUInt16BE(2000, frame + 5);
  for (const data of [withSegment("ffe200064d504600"), wide, large, jpeg.subarray(0, -1),
    Buffer.concat([jpeg, jpeg]), Buffer.from("ffd8ffd9", "hex"), Buffer.alloc((4 << 20) + 1)]) {
    assert.throws(() => imageSourceHeader(data));
  }
});

test("original PNG checks CRC, row bounds, animation, the compressed stream and the final chunk", () => {
  function chunk(kind, body = Buffer.alloc(0)) {
    const data = Buffer.alloc(12 + body.length);
    data.writeUInt32BE(body.length);
    data.write(kind, 4);
    body.copy(data, 8);
    data.writeUInt32BE(crc32(data.subarray(4, -4)), body.length + 8);
    return data;
  }
  const idat = deflateSync(Buffer.from([0, 127]));
  function image({ width = 1, height = 1, extra = [], compressed = idat, interlace = 0 } = {}) {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[12] = interlace;
    return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), ...extra,
      chunk("IDAT", compressed.subarray(0, 2)), chunk("IDAT", compressed.subarray(2)), chunk("IEND")]);
  }
  for (const data of [image(), image({ interlace: 1 }), image({ width: 4096, compressed: deflateSync(Buffer.alloc(4097)) })]) {
    assert.equal(imageSourceHeader(data).name, "input.png");
  }
  const corrupt = image();
  corrupt[29] ^= 1;
  for (const data of [corrupt, image().subarray(0, -1), Buffer.concat([image(), image()]),
    image({ width: 4097, compressed: deflateSync(Buffer.alloc(4098)) }),
    image({ width: 2000, height: 2000 }), image({ compressed: deflateSync(Buffer.from([5, 0])) }),
    image({ compressed: Buffer.concat([idat, idat]) }), image({ compressed: deflateSync(Buffer.alloc(3)) }),
    ...["acTL", "fcTL", "fdAT", "IDAT", "NORM"].map(name => image({ extra: [chunk(name, idat)] })),
  ]) assert.throws(() => imageSourceHeader(data));
});
