// Executed as a separate process by the host interoperability tests.
import {
  buttons, card, heading, itemList, message, paragraph, prefill, receiveMedia, replyImage, sendImageSource, serveAdapter, servePlugin, table, media, withPrivateState,
} from "@567bot/sdk";
import { randomUUID } from "node:crypto";
import { status } from "@grpc/grpc-js";
import { crc32, deflateSync, inflateSync } from "node:zlib";

const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");

function palette() {
  function chunk(kind: string, data: Buffer) {
    const out = Buffer.alloc(data.length + 12);
    out.writeUInt32BE(data.length);
    out.write(kind, 4);
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, -4)), data.length + 8);
    return out;
  }
  const rows = Buffer.alloc((3 * 192 + 1) * 128);
  for (let y = 0; y < 128; y++) {
    for (let x = 0; x < 192; x++) rows.set([x, 2*y, 255-x], y*577 + x*3 + 1);
  }
  const png = Buffer.concat([
    pngSignature,
    chunk("IHDR", Buffer.from("000000c0000000800802000000", "hex")),
    chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0)),
  ]);
  return { ...media("palette.png", "image/png", png), source: [png.subarray(0, 7), png.subarray(7)] };
}

// Check the synthetic upload independently of its encoder and wire digest.
function validPng(png: Buffer) {
  if (!png.subarray(0, 8).equals(pngSignature) || png.length < 45 ||
      png.readUInt32BE(8) !== 13 || png.toString("latin1", 12, 16) !== "IHDR") return false;
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  const depth = png[24], color = png[25], interlace = png[28];
  const channels = [1, 0, 3, 1, 2, 0, 4][color];
  if (!width || !height || !channels || ![1, 2, 4, 8, 16].includes(depth) ||
      (depth < 8 && channels > 1) || (color === 3 && depth === 16) ||
      png[26] || png[27] || interlace > 1) return false;

  const compressed = Buffer.alloc(png.length);
  let used = 0, paletteSeen = false, idatEnded = false;
  for (let pos = 8; pos + 12 <= png.length;) {
    const length = png.readUInt32BE(pos);
    const end = pos + 8 + length;
    if (end + 4 > png.length || crc32(png.subarray(pos + 4, end)) !== png.readUInt32BE(end)) return false;
    const type = png.toString("latin1", pos + 4, pos + 8);
    if (type === "IDAT") {
      if (idatEnded || (color === 3 && !paletteSeen)) return false;
      used += png.copy(compressed, used, pos + 8, end);
    } else if (type === "IEND") {
      if (length || end + 4 !== png.length || !used) return false;
      // Each scanline in a normal image or Adam7 pass starts with a filter byte.
      const passes = interlace ? [
        [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
        [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
      ] : [[0, 0, 1, 1]];
      const rows = inflateSync(compressed.subarray(0, used), {
        maxOutputLength: 16 * 1024 * 1024, rejectGarbageAfterEnd: true,
      });
      let offset = 0;
      for (const [x, y, dx, dy] of passes) {
        if (width <= x || height <= y) continue;
        const stride = 1 + Math.ceil(Math.ceil((width - x) / dx) * channels * depth / 8);
        for (let row = y; row < height; row += dy) {
          if (offset >= rows.length || rows[offset] > 4) return false;
          offset += stride;
        }
      }
      return offset === rows.length;
    } else if (type === "PLTE") {
      if (paletteSeen || used || color === 0 || color === 4 || !length || length % 3 ||
          length > 768 || (color === 3 && length > 3 * 2 ** depth)) return false;
      paletteSeen = true;
    } else if (pos !== 8 && !/^[a-z][a-zA-Z][A-Z][a-zA-Z]$/.test(type)) {
      return false;
    }
    if (used && type !== "IDAT") idatEnded = true;
    pos = end + 4;
  }
  return false;
}

const lifetime = new AbortController();
process.once("SIGTERM", () => lifetime.abort());
process.once("SIGINT", () => lifetime.abort());
const [, , socket, kind] = process.argv;
if (!socket) throw new Error("Missing socket");

if (kind === "image-adapter") {
  let current: { ref: string; life: AbortController; until: number; spent: boolean } | undefined;
  await serveAdapter(socket, {
    Watch(call) {
      const features = call.metadata.get("bot567-watch").flatMap(v => v.toString().split(",").map(s => s.trim()));
      if (current || call.request.bot_id !== "100" || call.request.platform !== "onebot_v11" ||
          !features.includes("message.image_reply") || !features.includes("message.image_input.v1")) {
        call.end();
        return;
      }
      const entry = current = { ref: randomUUID(), life: new AbortController(), until: performance.now() + 15000, spent: false };
      call.once("cancelled", () => {
        entry.life.abort();
        if (current === entry) current = undefined;
      });
      call.write({ conversation: { scene: "PRIVATE", id: "300" }, event_id: "8", sender_id: "300",
        text: "/test", connection_id: "session", image_ref: entry.ref, image_read: true });
    },
    Send(_call, done) { done(null, { status: "REJECTED" }); },
    async ReadImage(call) {
      const entry = current, q = call.request;
      if (!entry || entry.spent || entry.until <= performance.now() || q.account?.platform !== "onebot_v11" ||
          q.account.bot_id !== "100" || q.conversation?.scene !== "PRIVATE" || q.conversation.id !== "300" ||
          q.conversation.topic_id || q.sender_id !== "300" || q.event_id !== "8" ||
          q.connection_id !== "session" || q.image_ref !== entry.ref) {
        call.emit("error", { code: status.PERMISSION_DENIED, details: "Image unavailable" });
        return;
      }
      entry.spent = true;
      try {
        const timeout = AbortSignal.timeout(Math.max(0, Math.floor(entry.until - performance.now())));
        await sendImageSource(call, Buffer.concat(palette().source), AbortSignal.any([timeout, lifetime.signal, entry.life.signal]));
      } catch {
        if (!call.cancelled) call.emit("error", { code: status.UNAVAILABLE, details: "Image unavailable" });
      }
    },
  }, lifetime.signal);
} else if (kind === "adapter") {
  let mediaWatch: object | undefined;
  await serveAdapter(socket, {
    Watch(call) {
      if (!mediaWatch && call.request.bot_id === "100" && call.request.platform === "onebot_v11") {
        const enabled = call.metadata.get("bot567-watch").some(value =>
          typeof value === "string" && value.split(",").some(feature => feature.trim() === "message.media_stream"));
        if (enabled) {
          mediaWatch = call;
          call.once("cancelled", () => {
            if (mediaWatch === call) mediaWatch = undefined;
          });
        }
        call.write({
          conversation: { scene: "PRIVATE", id: "300" },
          event_id: "4", sender_id: "300", text: "/menu", connection_id: "session",
          media_stream: enabled,
        });
        if (enabled) return;
      }
      call.end();
    },
    Send(call, done) {
      const req = call.request;
      if (req.account?.bot_id !== "100" || req.account.platform !== "onebot_v11" ||
          req.connection_id !== "session" || req.conversation?.id !== "300" ||
          req.conversation.scene !== "PRIVATE" || req.plain_text !== "fixture") {
        done(null, { status: "REJECTED" });
        return;
      }
      done(null, { status: "ACCEPTED", message_id: "123" });
    },
    async SendMedia(call, done) {
      const watch = mediaWatch;
      try {
        const { data } = await receiveMedia(call, {
          maxBytes: 8_000_000,
          allowRoute: route => watch !== undefined && watch === mediaWatch &&
            route.account?.platform === "onebot_v11" && route.account.bot_id === "100" &&
            route.conversation?.scene === "PRIVATE" && route.conversation.id === "300" &&
            !route.conversation.topic_id && route.connection_id === "session" && route.delivery_id === "fixture",
          allowHeader: header => header.mime === "image/png" && header.name === "palette.png",
        }, lifetime.signal);
        if (watch === mediaWatch && validPng(data) && !call.cancelled && !lifetime.signal.aborted) {
          done(null, { status: "ACCEPTED", message_id: "124", upload: "UPLOADED" });
          return;
        }
      } catch {
        // Malformed streams and invalid compressed data share the same receipt.
      }
      if (!call.cancelled) done(null, { status: "REJECTED" });
    },
  }, lifetime.signal);
} else {
  await servePlugin(socket, {
    id: "plugin.example.menu", commands: ["/menu"], handlers: ["help"],
    requiredFeatures: ["message.card", "message.list", "message.pagination", "message.image_reply", "message.media_stream", "state.private.v1"],
    async handle(event, signal) {
      if (event.text === "/menu private" && event.conversation?.scene === "PRIVATE" && event.private_state) {
        return withPrivateState(event, message(paragraph("saved")), event.private_state.data);
      }
      if (event.account?.bot_id !== "100" || event.sender_id !== "300" ||
          !event.event_id || event.conversation?.scene !== "GROUP") {
        throw new Error("Unexpected event shape");
      }
      if (event.account.platform === "telegram" && event.conversation.topic_id !== "17") {
        throw new Error("Missing topic");
      }
      if (event.handler === "help") {
        return message(heading("使用说明"), paragraph("选中指令，补充内容后再发送。"));
      }
      if (event.text === "/menu fail") throw new Error("private test details");
      if (event.text === "/menu image") return replyImage(event);
      if (event.text === "/menu export" && event.media_limits.length) return palette();
      if (event.text === "/menu pages") {
        const rows = Array.from({ length: 30 }, (_, i) => {
          const number = String(i + 1).padStart(2, "0");
          const sample = `测试${number} ` + "中文 | A&B <1> ".repeat(5);
          return prefill(`回显${number} ${sample}`, "/menu echo " + sample);
        });
        return message(heading("长列表示例"), itemList(rows, true), buttons(["使用说明", "help"]));
      }
      if (event.text === "/menu wait") {
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        return message(paragraph("cancelled"));
      }
      return message(
        card("工具菜单", "选择指令，确认内容后再发送。"),
        table(["功能", "用法"], [[prefill("回显文字", "/menu echo "), "补充一段文字"]]),
        itemList([prefill("试用示例", "/menu echo 你好")]),
        buttons(["使用说明", "help"]),
      );
    },
  }, lifetime.signal);
}
