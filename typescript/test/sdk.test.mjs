import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadFileDescriptorSetFromBuffer } from "@grpc/proto-loader";
import { shutdown } from "../dist/shutdown.js";
import {
  action, button, buttons, ButtonStyle, card, heading, itemList, media, message, paragraph, photoActions,
  prefill, quoteSource, servePlugin, table,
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

function roundTrip(menu) {
  const descriptor = readFileSync(new URL("../dist/runtime.bin", import.meta.url));
  const schema = loadFileDescriptorSetFromBuffer(descriptor, { keepCase: true, enums: String, defaults: true });
  const { Handle } = schema["bot567.v2.Plugin"];
  return Handle.responseDeserialize(Handle.responseSerialize(menu));
}

test("cell actions and drafts survive a plugin reply round trip", () => {
  const menu = message(
    itemList([action("刷新", "/menu"), prefill("草稿", "/menu ask ")]),
    table(["预览", "提问"], [[
      action("预览", "/menu preview", { separateReply: true }),
      action("提问", "/menu ask", { prompt: "请回复问题" }),
    ]]),
  );
  const [choices, operations] = roundTrip(menu).blocks;
  assert.deepEqual(choices.item_list.items, [
    { text: "刷新", prefill: "", action: { command: "/menu", prompt: "", separate_reply: false } },
    { text: "草稿", prefill: "/menu ask ", action: null },
  ]);
  assert.deepEqual(operations.table.rows[0].cells, [
    { text: "预览", prefill: "", action: { command: "/menu preview", prompt: "", separate_reply: true } },
    { text: "提问", prefill: "", action: { command: "/menu ask", prompt: "请回复问题", separate_reply: false } },
  ]);
});

test("cell actions reject invalid commands and separate replies with prompts", () => {
  for (const command of ["", "/menu ", "/menu ask\t"]) {
    assert.throws(() => action("操作", command), /command/);
  }
  assert.throws(() => action("提问", "/menu ask", { prompt: "请回复问题", separateReply: true }), /separateReply/);
});

test("photo action bounds, row-major prompt selection and ordinary media shape", () => {
  const view = action("预览", "/menu preview", { separateReply: true });
  const ask = action("提问", "/menu ask", { prompt: "请回复问题" });
  const rows = Array.from({ length: 8 }, () => [view, view, ask]);
  const controls = photoActions(rows, { caption: "😀".repeat(128), replyAction: 24, actionTtlSeconds: 300 });
  assert.equal(controls.reply_action, 24);
  assert.deepEqual(photoActions([[ask]]), {
    rows: [{ cells: [ask] }], caption: "", reply_action: 0, action_ttl_seconds: 0,
  });
  const bytes = Buffer.of(1);
  assert.deepEqual(media("a.png", "image/png", bytes), {
    name: "a.png", mime: "image/png", size: 1, source: [bytes],
  });
  for (const invalid of [
    [], [[]], [...rows, [ask]], [[...rows[0], view, view]], [...rows.slice(1), [view, view, view, view]],
    [[null]], [[{ text: "文字" }]], [[prefill("草稿", "/menu ")]], [[{ ...ask, prefill: "/menu " }]],
    [[{ ...ask, text: "字".repeat(33) }]],
    [[{ ...ask, action: { ...ask.action, separate_reply: true } }]], [[action("标签", "/menu\nnext")]],
  ]) assert.throws(() => photoActions(invalid));
  for (const options of [
    { caption: "a\nb" }, { caption: "a\u2028b" }, { caption: "a\u202eb" }, { caption: "😀".repeat(129) }, { caption: null },
    { replyAction: 1 }, { replyAction: 3 }, { replyAction: -1 }, { replyAction: true },
    { actionTtlSeconds: 301 }, { actionTtlSeconds: 1.5 },
  ]) assert.throws(() => photoActions([[view, ask]], options));
});

test("card resources and mixed buttons survive a plugin reply round trip", () => {
  const menu = message(
    card("模板", "请选择", { resourceKey: "intro", fields: [["数量", "2"]], collapsed: true }),
    buttons(["说明", "help"], button("简短", "short", {
      choiceGroup: 1, style: ButtonStyle.PRIMARY, visitedLabel: "已选",
      confirmPrompt: "选择简短模板？", confirmText: "选择", cancelText: "返回",
    }), button("详细", "long", { choiceGroup: 1, style: "SECONDARY" })),
  );
  const [info, actions] = roundTrip(menu).blocks;
  assert.deepEqual(info.card, {
    title: "模板", body: "请选择", fields: [{ label: "数量", value: "2" }], collapsed: true, resource_key: "intro",
  });
  const [help, short, long] = actions.buttons.items;
  assert.deepEqual(help, button("说明", "help"));
  assert.equal(help.choice_group, 0);
  assert.equal(help.style, "DEFAULT");
  assert.deepEqual(short, {
    label: "简短", handler: "short", choice_group: 1, style: "PRIMARY", visited_label: "已选",
    confirm_prompt: "选择简短模板？", confirm_text: "选择", cancel_text: "返回",
  });
  assert.equal(long.choice_group, short.choice_group);
  assert.equal(long.style, "SECONDARY");
});

test("custom labels require a prompt and bare domains are rejected without blocking decimals or punctuation", () => {
  assert.deepEqual(button("更新", "update", { confirmText: "", cancelText: "" }), button("更新", "update"));
  for (const options of [
    { confirmText: "确定" }, { cancelText: "返回" }, { confirmPrompt: "", confirmText: "确定", cancelText: "取消" },
  ]) {
    assert.throws(() => button("更新", "update", options), /require confirmPrompt/);
  }
  for (const confirmPrompt of ["example.org", "打开Example.ORG？", "请访问（a-b.example.cn/path）。"]) {
    assert.throws(() => button("更新", "update", { confirmPrompt }), /bare domains/);
  }
  for (const confirmPrompt of ["更新 metadata:v2？", "金额为3.14元，确认吗？", "已完成。继续吗？", "版本 v1.2.3（测试）……"]) {
    assert.equal(button("更新", "update", { confirmPrompt }).confirm_prompt, confirmPrompt);
  }
});

test("menu helpers check resource names, group numbers and Unicode character limits", () => {
  assert.deepEqual(card("模板", "", { resourceKey: "" }).card, {
    title: "模板", body: "", fields: [], collapsed: false,
  });
  const key = "a.-_" + "0".repeat(60);
  assert.equal(card("模板", "", { resourceKey: key }).card.resource_key, key);
  for (const resourceKey of ["Intro", "1a", "a/b", "a\n", "https://example.org", key + "a"]) {
    assert.throws(() => card("模板", "", { resourceKey }), /resourceKey/);
  }
  const item = button("删除", "remove", {
    choiceGroup: 255, style: "DANGER", visitedLabel: "选".repeat(10),
    confirmPrompt: "😀".repeat(40), confirmText: "确认删除", cancelText: "暂不删除",
  });
  assert.equal(item.choice_group, 255);
  assert.equal(item.confirm_prompt, "😀".repeat(40));
  for (const options of [
    { choiceGroup: -1 }, { choiceGroup: 256 }, { choiceGroup: 1.5 }, { style: "OTHER" },
    { visitedLabel: "选".repeat(11) }, { confirmPrompt: "😀".repeat(41) },
    { confirmPrompt: "打开 HTTPS://example.org？" }, { confirmPrompt: "联系 mailto:a@b.co" },
    { confirmPrompt: "删除？", confirmText: "一二三四五" }, { confirmPrompt: "删除？", cancelText: "一二三四五" },
  ]) {
    assert.throws(() => button("删除", "remove", options));
  }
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
