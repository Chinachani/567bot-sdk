import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import { loadFileDescriptorSetFromBuffer } from "@grpc/proto-loader";

const descriptor = readFileSync(new URL("../dist/runtime.bin", import.meta.url));
const { Adapter, Plugin } = grpc.loadPackageDefinition(loadFileDescriptorSetFromBuffer(descriptor, {
  keepCase: true, oneofs: true, defaults: true, enums: String, longs: String,
})).bot567.v2;
const route = {
  account: { platform: "onebot_v11", bot_id: "100" },
  conversation: { scene: "PRIVATE", id: "300" },
  connection_id: "session", delivery_id: "fixture",
};
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

async function worker(t, kind, Client) {
  const dir = mkdtempSync(join(tmpdir(), "bot567-"));
  const socket = join(dir, "worker.sock");
  const child = spawn(process.execPath, [fileURLToPath(new URL("./worker.ts", import.meta.url)), socket, kind],
    { stdio: "inherit" });
  const exited = once(child, "exit");
  const client = new Client(`unix://${socket}`, grpc.credentials.createInsecure());
  t.after(async () => {
    client.close();
    child.kill("SIGTERM");
    await exited;
    rmdirSync(dir);
  });
  await new Promise((resolve, reject) => client.waitForReady(Date.now() + 5000, err => err ? reject(err) : resolve()));
  return client;
}

function frames(data = png) {
  return [
    { route }, { media: { mime: "image/png", name: "palette.png", size: data.length } },
    { chunk: data }, { sha256: createHash("sha256").update(data).digest() },
  ];
}

function send(client, input, serialize) {
  return new Promise((resolve, reject) => {
    const done = (err, receipt) => err ? reject(err) : resolve(receipt);
    const method = Adapter.service.SendMedia;
    const call = serialize
      ? client.makeClientStreamRequest(method.path, serialize, method.responseDeserialize, done)
      : client.SendMedia(done);
    for (const frame of input) call.write(frame);
    call.end();
  });
}

async function subscribe(adapter) {
  const metadata = new grpc.Metadata();
  metadata.add("bot567-watch", "account.link.v1");
  metadata.add("bot567-watch", "message.media_stream");
  const watch = adapter.Watch(route.account, metadata);
  watch.on("error", err => assert.equal(err.code, grpc.status.CANCELLED));
  const messages = watch.iterator({ destroyOnReturn: false });
  assert.equal((await messages.next()).value.link, "LINK_ONLINE");
  assert.equal((await messages.next()).value.media_stream, true);
  await messages.return();
  return watch;
}

function sendText(adapter) {
  return new Promise((resolve, reject) => adapter.Send({ ...route, plain_text: "fixture" },
    (err, receipt) => err ? reject(err) : resolve(receipt)));
}

test("local worker negotiates media, keeps text delivery and accepts independent PNG encoders", { timeout: 15000 }, async t => {
  const [adapter, plugin] = await Promise.all([worker(t, "adapter", Adapter), worker(t, "plugin", Plugin)]);
  const plain = adapter.Watch(route.account);
  plain.on("error", err => assert.equal(err.code, grpc.status.CANCELLED));
  const [first] = await once(plain, "data");
  assert.equal(first.text, "/menu");
  assert.equal(first.media_stream, false);
  assert.equal((await send(adapter, frames())).status, "REJECTED");
  assert.equal((await sendText(adapter)).status, "ACCEPTED");
  plain.cancel();
  for (let i = 0; i < 40 && (await sendText(adapter)).status !== "REJECTED"; i++) await delay(10);
  assert.equal((await sendText(adapter)).status, "REJECTED");
  const watch = await subscribe(adapter);
  const text = await sendText(adapter);
  assert.equal(text.message_id, "123");

  const exported = await Array.fromAsync(plugin.HandleStream({
    account: route.account, conversation: { scene: "GROUP", id: "400" },
    sender_id: "300", event_id: "4", text: "/menu export",
    media_limits: [{ mime: "image/png", max_bytes: 1024 * 1024 }],
  }));
  assert.ok(exported.filter(frame => frame.content === "chunk").length > 1);
  for (const input of [frames(), [{ route }, ...exported]]) {
    assert.deepEqual(await send(adapter, input), {
      status: "ACCEPTED", message_id: "124", reference_id: "", upload: "UPLOADED",
    });
  }
  watch.cancel();
});

test("plugin photo frames replace just the header and reject invalid replies before sending", { timeout: 15000 }, async t => {
  const plugin = await worker(t, "photo-plugin", Plugin);
  const call = (text, mime = "image/png", photo_actions = true, max_bytes = 1024 * 1024) =>
    plugin.HandleStream({ text, photo_actions, media_limits: [{ mime, max_bytes }] });
  const ordinary = await Array.fromAsync(call("/menu plain"));
  const photo = await Array.fromAsync(call("/menu photo"));
  assert.equal(ordinary[0].content, "media");
  assert.equal(photo[0].content, "photo");
  assert.equal(photo[0].media, undefined);
  assert.deepEqual(photo[0].photo.media, ordinary[0].media);
  const controls = photo[0].photo.actions;
  assert.equal(controls.caption, "图片");
  assert.equal(controls.reply_action, 2);
  assert.equal(controls.action_ttl_seconds, 120);
  assert.equal(controls.rows[0].cells[0].action.separate_reply, true);
  assert.equal(controls.rows[1].cells[0].action.prompt, "请回复问题");
  assert.deepEqual(photo.slice(1), ordinary.slice(1));
  const chunks = photo.slice(1, -1).map(f => f.chunk);
  assert.ok(chunks.length > 1);
  assert.deepEqual(photo.at(-1).sha256, createHash("sha256").update(Buffer.concat(chunks)).digest());
  const jpeg = await Array.fromAsync(call("/menu jpeg", "image/jpeg"));
  assert.equal(jpeg[0].photo.media.mime, "image/jpeg");
  for (const args of [
    ["/menu photo", "image/png", false], ["/menu photo", "image/png", true, 1],
    ["/menu text", "text/plain"], ["/menu gif", "image/gif"], ["/menu invalid"], ["/menu foreign"],
  ]) {
    const received = [];
    await assert.rejects(async () => {
      for await (const frame of call(...args)) received.push(frame);
    }, { code: grpc.status.INTERNAL, details: "Stream unavailable" });
    assert.deepEqual(received, []);
  }
});

test("local worker rejects foreign routes, malformed PNG, unknown headers and invalid framing", { timeout: 15000 }, async t => {
  const adapter = await worker(t, "adapter", Adapter);
  const watch = await subscribe(adapter);
  const [, header, chunk, digest] = frames();
  const corrupt = Buffer.from(png);
  corrupt[42] ^= 1;
  const invalid = [
    [], [header, chunk, digest], [{ route }, header, chunk], [...frames(), digest],
    [{ route }, header, chunk, { sha256: Buffer.alloc(32) }],
    [{ route }, { media: { ...header.media, name: "other.png" } }, chunk, digest],
    [{ route }, { media: { ...header.media, size: 8_000_001 } }, chunk, digest],
    frames(corrupt), frames(png.subarray(0, 8)), frames(Buffer.concat([png, Buffer.from([0])])),
  ];
  for (const change of [
    { account: { ...route.account, platform: "other" } }, { account: { ...route.account, bot_id: "101" } },
    { conversation: { ...route.conversation, scene: "GROUP" } }, { conversation: { ...route.conversation, id: "301" } },
    { conversation: { ...route.conversation, topic_id: "17" } }, { delivery_id: "invalid id" },
    { connection_id: "old" }, { plain_text: "fixture" }, { image_ref: "ref" },
  ]) invalid.push([{ route: { ...route, ...change } }, header, chunk, digest]);
  for (const input of invalid) {
    const receipt = await send(adapter, input);
    assert.equal(receipt.status, "REJECTED");
    assert.equal(receipt.upload, "NO_UPLOAD");
    assert.equal(receipt.message_id, "");
  }
  const unknown = await send(adapter, frames(), frame => {
    const bytes = Adapter.service.SendMedia.requestSerialize(frame);
    if (!frame.media) return bytes;
    // The fixture has a one-byte embedded length. Append field 4 to MediaHeader.
    bytes[1] += 2;
    return Buffer.concat([bytes, Buffer.from([0x20, 1])]);
  });
  assert.equal(unknown.status, "REJECTED");
  const truncated = await send(adapter, [...frames(), { broken: true }], frame =>
    frame.broken ? Buffer.from([0x12, 0x05]) : Adapter.service.SendMedia.requestSerialize(frame));
  assert.equal(truncated.status, "REJECTED");
  assert.equal((await send(adapter, frames())).status, "ACCEPTED");
  watch.cancel();
});

test("cancelling the subscription interrupts an unfinished client stream over the socket", { timeout: 10000 }, async t => {
  const adapter = await worker(t, "adapter", Adapter);
  const watch = await subscribe(adapter);
  let stream;
  const result = new Promise((resolve, reject) => {
    stream = adapter.SendMedia({ deadline: Date.now() + 3000 }, (err, receipt) => err ? reject(err) : resolve(receipt));
  });
  stream.write({ route });
  // A second RPC on the same channel confirms the server is busy with the first.
  assert.equal((await send(adapter, frames())).status, "REJECTED");
  watch.cancel();
  assert.equal((await result).status, "REJECTED");
  stream.end();
  const fresh = await subscribe(adapter);
  assert.equal((await send(adapter, frames())).status, "ACCEPTED");
  fresh.cancel();
});
