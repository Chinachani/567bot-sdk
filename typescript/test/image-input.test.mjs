import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadFileDescriptorSetFromBuffer } from "@grpc/proto-loader";
import { readImageInput } from "@567bot/sdk";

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
