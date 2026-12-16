// Executed as a separate process by the host interoperability tests.
import {
  action, photoActions, type Media, type PhotoActions,
  buttons, card, heading, itemList, message, paragraph, prefill, replyImage, serveAccountAdapter, servePlugin, table, media, withPrivateState,
} from "@567bot/sdk";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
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

if (kind === "photo-plugin") {
  await servePlugin(socket, {
    id: "plugin.example.photo", commands: ["/menu"], handlers: [],
    requiredFeatures: ["message.media_stream", "message.photo_actions.v1"],
    handle(event): Media {
      const enabled: boolean = event.photo_actions;
      const command = event.text === "/menu foreign" ? "/menu2 ask" : "/menu ask";
      const actions: PhotoActions = photoActions([
        [action("预览", "/menu preview", { separateReply: true })],
        [action("提问", command, { prompt: "请回复问题" })],
      ], { caption: "图片", replyAction: 2, actionTtlSeconds: 120 });
      if (event.text === "/menu invalid") actions.reply_action = 1;
      if (event.text === "/menu text") return media("a.txt", "text/plain", Buffer.of(1), actions);
      if (event.text === "/menu gif") return media("a.gif", "image/gif", Buffer.of(1), actions);
      if (event.text === "/menu jpeg") return media("a.jpg", "image/jpeg", Buffer.of(1), actions);
      if (event.text === "/menu plain") return palette();
      if (!enabled) event.photo_actions = true; // A handler cannot grant itself photo controls.
      return { ...palette(), actions };
    },
  }, lifetime.signal);
} else if (kind === "image-adapter" || kind === "adapter") {
  const withImage = kind === "image-adapter";
  const base = { conversation: { scene: "PRIVATE", id: "300" }, sender_id: "300", connection_id: "session" } as const;
  let reference = "";
  await serveAccountAdapter(socket, {
    platform: "onebot_v11", botId: "100",
    async watch(emit, signal) {
      await emit({ link: "LINK_ONLINE" });
      if (withImage) {
        reference = randomUUID();
        await emit({ ...base, text: "/test", event_id: "8", image_ref: reference });
      } else {
        await emit({ ...base, text: "/menu", event_id: "4" });
        for (let i = 0; i < 2; i++) await emit({ ...base, text: "/menu export", event_id: "5" });
      }
      if (!signal.aborted) await once(signal, "abort");
      reference = "";
    },
    authorize(route, signal) {
      return !signal.aborted && route.connection_id === "session" &&
        route.conversation?.scene === "PRIVATE" && route.conversation.id === "300" &&
        !route.conversation.topic_id && route.image_ref === reference && (!withImage || !!reference);
    },
    send(route, signal) {
      if (signal.aborted) return { status: "REJECTED" };
      if (withImage && route.image_ref === reference) return { status: "ACCEPTED", message_id: "125" };
      if (!withImage && (route.plain_text === "fixture" || /^【(长列表示例|工具菜单)】/.test(route.plain_text))) {
        return { status: "ACCEPTED", message_id: "123" };
      }
      return { status: "REJECTED" };
    },
    readImage: withImage ? (query, signal) => {
      signal.throwIfAborted();
      if (query.image_ref !== reference) throw new Error("Image unavailable");
      return Buffer.concat(palette().source);
    } : undefined,
    sendMedia: withImage ? undefined : (_route, { header, data }, signal) => {
      try {
        if (!signal.aborted && header.name === "palette.png" && header.mime === "image/png" && validPng(data)) {
          return { status: "ACCEPTED", message_id: "124", upload: "UPLOADED" };
        }
      } catch {
        // Malformed compressed input is rejected before dispatch.
      }
      return { status: "REJECTED" };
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
