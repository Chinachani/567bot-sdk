// Executed as a separate process by the host interoperability tests.
import {
  buttons, card, heading, itemList, message, paragraph, prefill, replyImage, serveAdapter, servePlugin, table, media, withPrivateState,
} from "@567bot/sdk";
import { crc32, deflateSync } from "node:zlib";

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
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.from("000000c0000000800802000000", "hex")),
    chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0)),
  ]);
  return { ...media("palette.png", "image/png", png), source: [png.subarray(0, 7), png.subarray(7)] };
}

const lifetime = new AbortController();
process.once("SIGTERM", () => lifetime.abort());
process.once("SIGINT", () => lifetime.abort());
const [, , socket, kind] = process.argv;
if (!socket) throw new Error("Missing socket");

if (kind === "adapter") {
  await serveAdapter(socket, {
    Watch(call) {
      if (call.request.bot_id === "100" && call.request.platform === "onebot_v11") {
        call.write({
          conversation: { scene: "PRIVATE", id: "300" },
          event_id: "4", sender_id: "300", text: "/menu", connection_id: "session",
        });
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
