import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable, PassThrough } from "node:stream";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { receiveMedia } from "@567bot/sdk";

const delivery = {
  account: { platform: "mock", bot_id: "100" },
  conversation: { scene: "GROUP", id: "300", topic_id: "17" },
  connection_id: "session", delivery_id: "fixture", plain_text: "", image_ref: "",
};
const policy = {
  maxBytes: 65536,
  allowRoute: route => route.connection_id === "session",
  allowHeader: header => header.mime === "text/plain",
};
const route = { content: "route", route: delivery };
const header = size => ({ content: "media", media: { name: "测试.txt", mime: "text/plain", size } });
const chunk = data => ({ content: "chunk", chunk: data });
const digest = data => ({ content: "sha256", sha256: createHash("sha256").update(data).digest() });
const small = Buffer.from("abc");
const valid = [route, header(3), chunk(small), digest(small)];
const receive = frames => receiveMedia(Readable.from(frames), policy);

test("receiveMedia accepts exact chunks, a short final chunk and the inclusive budget", async () => {
  for (const size of [1, 32768, 32769, 65536]) {
    const data = Buffer.alloc(size, 7);
    const frames = [route, header(size)];
    for (let pos = 0; pos < size; pos += 32768) frames.push(chunk(data.subarray(pos, pos + 32768)));
    const result = await receive([...frames, digest(data)]);
    assert.deepEqual(result, { route: delivery, header: header(size).media, data });
  }
});

test("receiveMedia rejects incomplete, mixed or unauthorized routes before the header", async () => {
  for (const changes of [
    { account: null }, { account: { platform: "mock", bot_id: "" } }, { conversation: null },
    { conversation: { id: "300", scene: "SCENE_UNSPECIFIED" } }, { delivery_id: "" },
    { connection_id: "stale" }, { plain_text: "text" }, { image_ref: "ref" },
  ]) {
    let checked = false;
    await assert.rejects(receiveMedia(Readable.from([{ ...route, route: { ...delivery, ...changes } }, ...valid.slice(1)]), {
      ...policy, allowHeader() { checked = true; return true; },
    }));
    assert.equal(checked, false);
  }
});

test("receiveMedia validates names, UTF-8 length, MIME, unknown fields and size before allocation", async () => {
  for (const name of ["../a.txt", "a.b.txt", "a.txt\n", " a.txt", "a.TXT", "a".repeat(65) + ".txt",
    "中".repeat(42) + ".txt"]) {
    const media = { ...header(3).media, name };
    await assert.rejects(receive([route, { content: "media", media }, ...valid.slice(2)]));
  }
  for (const changes of [
    { name: "photo.png" }, { name: "photo.png", mime: "image/png" }, { extra: 1 },
    { size: 0 }, { size: 3.5 }, { size: -1 }, { size: policy.maxBytes + 1 }, { size: 0xffffffff },
  ]) {
    const call = new PassThrough({ objectMode: true });
    call.write(route);
    call.write({ content: "media", media: { ...header(3).media, ...changes } });
    await assert.rejects(receiveMedia(call, policy));
    call.destroy();
  }
});

test("receiveMedia rejects missing, mixed, reordered, incorrectly sized and trailing frames", async () => {
  const large = Buffer.alloc(32769);
  const message = { content: "message", message: {} };
  for (const frames of [
    [], valid.slice(1), [route], [route, route, ...valid.slice(1)], [message, ...valid],
    [route, { ...header(3), message: {} }, ...valid.slice(2)], [route, header(3), message],
    [route, header(3), digest(small), chunk(small)], [route, header(3), chunk(Buffer.alloc(0)), ...valid.slice(2)],
    [route, header(4), ...valid.slice(2)], [route, header(2), ...valid.slice(2)],
    [route, header(32769), chunk(large), digest(large)],
    [route, header(32769), chunk(large.subarray(0, 1)), chunk(large.subarray(1)), digest(large)],
    valid.slice(0, -1), [...valid.slice(0, -1), digest(large)],
    [...valid.slice(0, -1), { content: "sha256", sha256: Buffer.alloc(31) }],
    [...valid, digest(small)], [...valid, message], [...valid, route],
  ]) await assert.rejects(receive(frames));
});

test("only clean EOF with a still-authorized session releases the bytes", async () => {
  for (const ending of ["ok", "error", "stale", "close"]) {
    const call = new PassThrough({ objectMode: true });
    let allowed = true, sent = 0;
    const pending = receiveMedia(call, { ...policy, allowRoute: () => allowed }).then(() => sent++);
    for (const frame of valid) call.write(frame);
    await setImmediate();
    assert.equal(sent, 0);
    if (ending === "error") call.destroy(new Error("transport failed"));
    else if (ending === "close") call.destroy();
    else {
      allowed = ending !== "stale";
      call.end();
    }
    if (ending === "ok") await pending;
    else await assert.rejects(pending);
    assert.equal(sent, ending === "ok" ? 1 : 0);
    assert.equal(call.listenerCount("cancelled"), 0);
  }
});

test("RPC and lifetime cancellation interrupt blocked reads and free account slots", { timeout: 2000 }, async () => {
  await assert.rejects(receiveMedia(Readable.from(valid), policy, AbortSignal.abort()), { name: "AbortError" });
  for (const count of [0, 2, 4]) {
    const rpc = new PassThrough({ objectMode: true });
    const local = new PassThrough({ objectMode: true });
    const controller = new AbortController();
    const first = receiveMedia(rpc, policy);
    const second = receiveMedia(local, policy, controller.signal);
    for (const frame of valid.slice(0, count)) {
      rpc.write(frame);
      local.write(frame);
    }
    await setImmediate();
    if (count >= 2) await assert.rejects(receive(valid), /Too many/);
    rpc.cancelled = true;
    rpc.emit("cancelled");
    controller.abort();
    await Promise.all([
      assert.rejects(first, { name: "AbortError" }),
      assert.rejects(second, { name: "AbortError" }),
    ]);
    assert.deepEqual((await receive(valid)).data, small);
  }
});
