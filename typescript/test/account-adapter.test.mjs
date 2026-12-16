import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Metadata, status } from "@grpc/grpc-js";
import { loadFileDescriptorSetFromBuffer } from "@grpc/proto-loader";
import { accountHandlers } from "../dist/account-adapter.js";
import { sendImageSource } from "@567bot/sdk";

const schema = loadFileDescriptorSetFromBuffer(readFileSync(new URL("../dist/runtime.bin", import.meta.url)), {
  keepCase: true, oneofs: true, defaults: true, enums: String, longs: String,
});
const serialize = schema["bot567.v2.Adapter"].Watch.responseSerialize;
const account = { platform: "mock", bot_id: "100" };
const conversation = { scene: "GROUP", id: "400", topic_id: "17" };
const event = { conversation, event_id: "8", sender_id: "300", text: "/test", connection_id: "session" };
const photo = { ...event, image_ref: "ref" };
const query = { account, conversation, event_id: "8", sender_id: "300", connection_id: "session", image_ref: "ref" };
const route = { account, conversation, connection_id: "session", delivery_id: "nonce", image_ref: "ref", plain_text: "" };
const plain = { ...route, image_ref: "", plain_text: "fixture" };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const features = ["message.image_reply", "message.image_input.v1", "message.media_stream"];
const accepted = { status: "ACCEPTED" };

function rpc(request, capabilities = []) {
  const metadata = new Metadata();
  for (const feature of capabilities) metadata.add("bot567-watch", feature);
  const call = Object.assign(new EventEmitter(), {
    request, metadata, frames: [], cancelled: false, ended: false,
    write(value) { this.frames.push(value); return true; },
    end() { this.ended = true; },
    cancel() { this.cancelled = true; this.emit("cancelled"); },
  });
  call.on("error", error => { call.error = error; });
  return call;
}

async function fixture(t, overrides = {}, capabilities = features) {
  const controller = new AbortController();
  const start = Promise.withResolvers();
  const handlers = accountHandlers({
    platform: account.platform, botId: account.bot_id,
    async watch(emit, signal) {
      start.resolve(emit);
      await once(signal, "abort");
    },
    authorize: () => true,
    send: () => accepted,
    sendMedia: () => accepted,
    readImage: () => png,
    ...overrides,
  }, controller.signal, serialize, sendImageSource);
  const watch = rpc(account, capabilities);
  const done = handlers.Watch(watch);
  t.after(async () => {
    controller.abort();
    await done;
    assert.equal(watch.listenerCount("cancelled"), 0);
  });
  return {
    handlers, emit: await start.promise, watch, done,
    send: (d = route) => new Promise((resolve, reject) => handlers.Send(rpc(d),
      (err, receipt) => err ? reject(err) : resolve(receipt.status))),
    async read(q = query) {
      const call = rpc(q);
      await handlers.ReadImage(call);
      assert.equal(call.listenerCount("cancelled"), 0);
      return call;
    },
  };
}

test("subscription owns one account and cannot emit or send after cancellation", async t => {
  const { handlers, emit, watch, done, send } = await fixture(t);
  for (const [a, code] of [[account, status.ALREADY_EXISTS], [{ ...account, platform: "other" }, status.PERMISSION_DENIED]]) {
    const call = rpc(a);
    await handlers.Watch(call);
    assert.equal(call.error.code, code);
  }
  assert.equal(await send(plain), "REJECTED");
  await emit(event);
  assert.equal(await send(plain), "ACCEPTED");
  watch.cancel();
  await done;
  assert.equal(await send(plain), "REJECTED");
  await assert.rejects(emit(event));
});

test("only negotiated features survive, dropping whole commands without image reply", async t => {
  const { emit, watch, send } = await fixture(t, {}, ["message.image_input.v1"]);
  await emit({ link: "LINK_ONLINE" });
  await emit(photo);
  await emit({ ...event, image_read: true, media_stream: true });
  assert.deepEqual(watch.frames, [{ ...event, image_read: false, media_stream: false }]);
  assert.equal(await send(), "REJECTED");
});

test("reply without read remains single-use and consumed even when authorization fails", async t => {
  let allowed = false, calls = 0;
  const { emit, watch, send, read } = await fixture(t, {
    authorize() { calls++; return allowed; },
  }, ["message.image_reply"]);
  await emit(photo);
  assert.equal(watch.frames[0].image_read, false);
  assert.equal((await read()).error.code, status.PERMISSION_DENIED);
  assert.equal(await send(), "REJECTED");
  allowed = true;
  assert.equal(await send(), "REJECTED");
  assert.equal(calls, 1);
  await emit({ ...photo, event_id: "9", image_ref: "next" });
  assert.equal(await send({ ...route, image_ref: "next" }), "ACCEPTED");
});

test("one read and one echo are independent under concurrent submissions and policy mutation", async t => {
  const actual = [], decisions = [];
  const { emit, watch, send, read } = await fixture(t, {
    async authorize(d) {
      decisions.push(d.delivery_id);
      d.conversation.topic_id = "mutated";
      d.account.bot_id = "other";
      await setImmediate();
      return true;
    },
    send(d) { actual.push(d); return accepted; },
    readImage(q) { actual.push(q); return png; },
  });
  await emit(photo);
  await emit({ ...photo, image_ref: "another" });
  await emit({ ...photo, event_id: "other" });
  assert.equal(watch.frames.length, 1);
  assert.equal(await send({ ...route, conversation: { ...conversation, topic_id: "18" } }), "REJECTED");
  assert.equal((await read({ ...query, sender_id: "another" })).error.code, status.PERMISSION_DENIED);
  const [echo, other, first, second] = await Promise.all([send(), send(), read(), read()]);
  assert.deepEqual([echo, other], ["ACCEPTED", "REJECTED"]);
  assert.equal(first.ended, true);
  assert.deepEqual(first.frames[1].chunk, png);
  assert.equal(second.error.code, status.RESOURCE_EXHAUSTED);
  assert.deepEqual(actual, [route, query]);
  assert.deepEqual(decisions, ["nonce", "8", "8"]);
  assert.equal((await read()).error.code, status.PERMISSION_DENIED);
});

test("a denied final policy and an uncertain delivery never renew either grant or expose details", async t => {
  let approved = true;
  const { emit, send, read } = await fixture(t, {
    authorize: () => approved,
    readImage() { approved = false; return png; },
    send() { throw new Error("private transport detail"); },
  });
  await emit(photo);
  const denied = await read();
  assert.equal(denied.error.code, status.PERMISSION_DENIED);
  assert.deepEqual(denied.frames, []);
  approved = true;
  assert.equal((await read()).error.code, status.PERMISSION_DENIED);
  await assert.rejects(send(), { code: status.INTERNAL, details: "Adapter delivery failed" });
  assert.equal(await send(), "REJECTED");
});

test("even an unadvertised offline event cancels pending policy and stale image grants", async t => {
  const pending = Promise.withResolvers();
  let old;
  const { emit, watch, send, read } = await fixture(t, {
    async authorize(_d, signal) { old = signal; return pending.promise; },
  });
  await emit(photo);
  const result = send(plain);
  await emit({ link: "LINK_OFFLINE" });
  assert.ok(old.aborted);
  await emit({ ...event, event_id: "10" });
  pending.resolve(true);
  assert.equal(await result, "REJECTED");
  assert.equal(await send(), "REJECTED");
  assert.equal((await read()).error.code, status.PERMISSION_DENIED);
  await emit(photo);
  assert.equal(watch.frames.length, 2);
  assert.equal(await send(plain), "ACCEPTED");
});

test("disconnect interrupts a blocked upload before the route and frees its slot", { timeout: 2000 }, async t => {
  const { handlers, emit } = await fixture(t);
  await emit(event);
  const upload = () => new Promise((resolve, reject) =>
    handlers.SendMedia(new PassThrough({ objectMode: true }), (err, r) => err ? reject(err) : resolve(r.status)));
  for (let i = 0; i < 2; i++) {
    let finished = false;
    const first = upload().finally(() => { finished = true; });
    assert.equal(await upload(), "REJECTED");
    await setImmediate();
    assert.equal(finished, false);
    await emit({ link: "LINK_OFFLINE" });
    await emit(event);
    assert.equal(await first, "REJECTED");
  }
});

test("final upload authorization cannot switch sessions, and a failed send stays uncertain", async t => {
  let count = 0, attempts = 0;
  const { handlers, emit } = await fixture(t, {
    async authorize(d) {
      d.conversation.id = "changed";
      if (++count === 2) {
        await emit({ link: "LINK_OFFLINE" });
        await emit(event);
      }
      return true;
    },
    sendMedia(d) {
      attempts++;
      assert.equal(d.conversation.id, "400");
      throw new Error("private platform detail");
    },
  });
  await emit(event);
  const upload = () => new Promise((resolve, reject) => {
    const call = new PassThrough({ objectMode: true });
    handlers.SendMedia(call, (err, r) => err ? reject(err) : resolve(r.status));
    call.write({ content: "route", route: { ...plain, plain_text: "" } });
    call.write({ content: "media", media: { name: "test.png", mime: "image/png", size: png.length } });
    call.write({ content: "chunk", chunk: png });
    call.end({ content: "sha256", sha256: createHash("sha256").update(png).digest() });
  });
  assert.equal(await upload(), "REJECTED");
  assert.equal(attempts, 0);
  await assert.rejects(upload(), { code: status.INTERNAL, details: "Adapter delivery failed" });
  assert.equal(attempts, 1);
  assert.equal(count, 4);
});

test("a reference expiring inside an async policy cannot reach the platform", async t => {
  let now = 100, attempts = 0;
  t.mock.method(performance, "now", () => now);
  const { emit, send } = await fixture(t, {
    async authorize() { now += 15000; return true; },
    send() { attempts++; return accepted; },
  });
  await emit(photo);
  assert.equal(await send(), "REJECTED");
  assert.equal(attempts, 0);
});

test("image capacity and the monotonic deadline also apply to echo-only adapters", async t => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const { emit, watch, send } = await fixture(t, { readImage: undefined });
  for (let i = 0; i < 257; i++) await emit({ ...photo, image_ref: String(i), event_id: String(i) });
  assert.equal(watch.frames.length, 256);
  now += 15000;
  assert.equal(await send({ ...route, image_ref: "0" }), "REJECTED");
  await emit(photo);
  assert.equal(watch.frames.length, 257);
  assert.equal(await send(), "ACCEPTED");
});

test("invalid or mixed events stop the subscription with a redacted error", async t => {
  for (const e of [
    { ...event, link: "LINK_OFFLINE" }, { ...event, callback_token: "wrong" },
    { ...photo, text: undefined, callback_token: "token" }, { ...event, source_reference: "internal" },
    { ...event, message_context: {} }, { ...event, sender_id: "a\u200bb" },
    { ...event, reply_to: "x".repeat(193) }, { ...event, text: " \n" }, { ...event, text: "\ud800" },
    { ...event, text: "a".repeat(4097) }, { ...event, text: "😀".repeat(4096) },
    { ...event, conversation: { ...conversation, scene: "PRIVATE" } },
  ]) {
    const { emit, done, watch } = await fixture(t);
    await assert.rejects(emit(e));
    await done;
    assert.deepEqual(watch.frames, []);
    assert.deepEqual(watch.error, { code: status.INTERNAL, details: "Subscription unavailable" });
  }
});
