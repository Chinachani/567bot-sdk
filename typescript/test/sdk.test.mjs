import assert from "node:assert/strict";
import { test } from "node:test";
import { shutdown } from "../dist/shutdown.js";
import {
  buttons, card, heading, itemList, message, paragraph, prefill, quoteSource, servePlugin, table,
} from "@567bot/sdk";

test("a quote requests only the original source", () => {
  const p = paragraph("ok");
  assert.deepEqual(quoteSource(p), { blocks: [p], quote_source: true });
  assert.equal(message(p).quote_source, undefined);
});

test("structured menu preserves drafts and literal text", () => {
  const menu = message(heading("标题"), paragraph("<b>untrusted</b>"),
    table(["操作", "帮助"], [[prefill("模板", "/ask "), "输入文字"]]),
    buttons(["说明", "help"]));
  assert.equal(menu.blocks[1].paragraph, "<b>untrusted</b>");
  assert.deepEqual(menu.blocks[2].table.rows[0].cells, [
    { text: "模板", prefill: "/ask " }, { text: "输入文字" },
  ]);
  assert.deepEqual(menu.blocks[3].buttons.items, [{ label: "说明", handler: "help" }]);
  assert.throws(() => table(["操作"], [[]]), /Column count/);
});

test("cards and list items keep order and drafts", () => {
  const info = card("统计", "", { fields: [["备注", "<b>"], ["数量", "1"]], collapsed: true });
  assert.deepEqual(info.card.fields, [{ label: "备注", value: "<b>" }, { label: "数量", value: "1" }]);
  assert.equal(info.card.collapsed, true);
  const list = itemList(["说明", prefill("示例", "/ask ")], true).item_list;
  assert.equal(list.ordered, true);
  assert.deepEqual(list.items, [{ text: "说明" }, { text: "示例", prefill: "/ask " }]);
});

test("reject unsafe socket paths before listening", async () => {
  const opts = { id: "example", commands: ["/ask"], handlers: [], handle: () => message(heading("ok")) };
  for (const path of ["relative.sock", "/tmp/../invalid", "/tmp/bad?address", "/tmp/" + "a".repeat(108)]) {
    await assert.rejects(servePlugin(path, opts, new AbortController().signal), /private directory/);
  }
  await assert.rejects(servePlugin("/tmp/cancelled", opts, AbortSignal.abort()), { name: "AbortError" });
});

test("forced shutdown resolves even if the graceful callback never fires", { timeout: 1000 }, async () => {
  let forced = 0;
  await shutdown({ tryShutdown() {}, forceShutdown() { forced++; } }, 10);
  assert.equal(forced, 1);
  await shutdown({ tryShutdown(done) { done(); }, forceShutdown() { forced++; } }, 10);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(forced, 1);
});
