# 567Bot SDK

0.1.0 开发预览。当前提供 Linux 上的 Python、Go 和 TypeScript 本地服务。V2 的生成代码来自同级 `567bot-protocol` 仓库，不要手改。

## Python

使用 `PYTHONPATH=python` 加载开发源码，依赖见 `python/pyproject.toml`。下例返回一张带输入草稿和本人按钮的菜单。插件 ID、命令和处理器须与宿主授权一致。

```python
from bot567 import Plugin, buttons, heading, message, paragraph, prefill, table

def handle(event):
    if event.handler == "help":
        return message(paragraph("选择模板，补充文字后发送。"))
    return message(
        heading("模板"),
        table(["模板", "参数"], [[prefill("问问", "/ask "), "一句话"]]),
        buttons(("说明", "help")),
    )

plugin = Plugin("example.ask", ["/ask"], ["help"], handle)
```

应用入口调用 `plugin.serve(path)`，传入私有目录内未使用的 Unix Socket 绝对路径。回调可能并发执行。不要记录原始事件、凭据或用户文本。

### 单账号适配器

在 SDK 根目录运行 `PYTHONPATH=python python -B -m unittest discover -s python/tests`。完整的[离线适配器](python/examples/adapter.py)以模拟账号 `100` 发送两条指令并重复投递第二条，适合检查去重。它只接受模拟会话，未登录任何平台。

```python
from bot567 import Adapter

adapter = Adapter("onebot_v11", "100", watch=watch, authorize=authorize,
                  send=send, send_media=send_media)
adapter.serve(path)
```

| 回调 | 实现要求 |
| --- | --- |
| `watch(context)` | 返回 `wire.Incoming` 迭代器。连接通过身份验证后分配新的 `connection_id`，断线时提供单独的 `wire.Incoming(link=wire.LINK_OFFLINE)`。通过 `context.add_callback` 唤醒阻塞读取，订阅退出后释放资源 |
| `authorize(route)` | 检查当前连接、目标会话、话题及图片引用，明确返回 `True` 才放行。该检查会重复执行，不能消费引用或产生其他副作用 |
| `send(route, context)` | 只通过对应连接发送文本或原会话的有效图片引用。SDK 已在授权前认领本次回发。返回 `wire.Receipt` |
| `send_media(route, media, context)` | 可省略。只在帧、长度、摘要、正常结束和路由复查通过后执行。`media.source` 已定位至开头，回调结束即关闭 |
| `read_image(request, context)` | 可省略。返回单张静态 PNG 或 JPEG 的 `bytes`，上限 4 MiB、250 万像素、每边 4096 像素。按本次事件与原连接读取，遵守取消和截止时间 |

服务仅允许一个活跃订阅。由 SDK 处理 `bot567-watch` 能力协商，未协商图片时跳过整个带图事件。当前 Python 接收入口采用 OneBot V11 的 PNG、JPEG、MP4 范围，最多 8,000,000 字节，每账号同时接收一份，超过 256 KiB 时使用临时文件。提供可写的私有临时目录。传输实现仍须核验平台限制、文件内容及发送时的连接，切勿在断线后改用新连接发送旧请求。

参见[单张附图示例](python/examples/adapter_image.py)。同时协商 `message.image_reply` 和 `message.image_input.v1` 且提供 `read_image` 后，SDK 在每条文本事件通知宿主读取能力。每张图须有独立随机引用。SDK 在读图前后调用 `authorize`，其中 `delivery_id` 使用原事件编号，`image_ref` 为本次图片引用。只在 `read_image` 中读取内容，回调必须主动限制来源、时长与字节数。SDK 无法中断自行阻塞的同步 I/O。

每账号同时读取一张，最多 256 条记录，引用有效期 15 秒。读取和回发各限一次，回发使用宿主分配的独立交付编号。只协商回发时也执行单次检查。失败或撤销不会恢复已消费的权限。连接代次变更或订阅结束后不得复用旧引用。只有受信任的适配器提供原图流，插件只会看到宿主重新编码的缩略图。

## Go

在 `go/` 运行 `go test -race ./...`。用 `Plugin{ID, Commands, Handlers, OnEvent}` 注册插件事件处理器，`Serve(ctx, path)` 启动本地服务。适配器使用单独的套接字。进程退出前取消上下文。

### 单账号适配器

在 `go/` 运行[离线示例](go/examples/adapter/main.go)。把路径替换为当前用户持有、权限为 0700 的目录下未占用的绝对路径。示例不会登录平台。

```sh
go run ./examples/adapter /absolute/private/adapter.sock
```

宿主订阅后会收到 `/menu` 和 `/menu export`，后者重复投递一次，用于验证去重。加 `-image` 启动独立的附图样例，需宿主协商 `message.image_reply` 和 `message.image_input.v1`。已有完整 `pb.AdapterServer` 实现可继续使用 `ServeAdapter(ctx, path, server)`。

```go
a, err := bot567.NewAdapter(bot567.AdapterConfig{
    Platform: "onebot_v11", BotID: botID,
    Watch: watch, Authorize: authorize, Send: send,
    SendMedia: sendMedia, ReadImage: readImage,
})
if err != nil {
    return err
}
return a.Serve(ctx, path)
```

| 回调 | 约定 |
| --- | --- |
| `Watch(ctx, emit)` | 每次通过登录验证后分配新的 `connection_id`，串行调用 `emit`，出错立即返回。断线时提交仅含 `LINK_OFFLINE` 的事件，即使宿主未订阅状态也要提交 |
| `Authorize(ctx, route)` | 按实时连接、会话、话题及图片引用核对目标。允许多次调用，修改传入的副本不会改变发送目标。读取附图时 `delivery_id` 等于原事件编号 |
| `Send(ctx, route)` | 通过原连接回复文字或回发原图。核对平台最终回执，结果未知时返回 `UNKNOWN` |
| `SendMedia(ctx, route, media)` | 可省略。每账号同时接收一份 PNG、JPEG 或 MP4，单份最多 8,000,000 字节。SDK 在内存中完成分块、长度、摘要、正常结束和授权检查。平台回调负责验证文件内容，返回时 `media.Source` 关闭 |
| `ReadImage(ctx, request)` | 可省略。只从原事件获取一张静态 PNG 或 JPEG，最多 4 MiB、250 万像素、单边 4096 像素。回调需在读取过程中就限制来源、大小和时间 |

每个实例只允许一个活跃订阅。未协商图片时跳过整条带图指令。每张图使用独立随机引用，最多保留 256 条，有效期 15 秒。重复引用、同一会话的重复附图事件及超出上限的附图事件会被跳过。原图回发和读取各有一次机会，匹配成功后即消费，后续失败也不恢复。过期、断线或订阅结束后引用失效。传输层需响应 `ctx.Done()`，在实际发送前复核连接，避免将旧请求交给重连后的账号。

## TypeScript

在 `typescript/` 使用 Node.js 24 和 npm。构建时需要同级 `567bot-protocol` 及共同父目录 `.venv` 下的 `grpcio-tools`，安装步骤见协议仓库。运行时只需要生成的 `dist/`、`package.json` 和生产依赖。SDK 包仍为本地预览，示例在包目录内使用自引用。

```sh
npm ci --ignore-scripts
npm test
```

`npm test` 从同一份协议生成 TypeScript 类型和二进制描述符，编译 SDK 并检查独立插件与适配器示例。字段名称与协议一致，例如 `event.account?.bot_id`。事件回调可返回普通消息或 Promise，超时、撤销授权及关闭进程时使用传入的 `AbortSignal` 取消外部工作。

```ts
import { servePlugin, message, heading, paragraph, prefill, table, buttons } from "@567bot/sdk";

const lifetime = new AbortController();
process.once("SIGTERM", () => lifetime.abort());
process.once("SIGINT", () => lifetime.abort());
await servePlugin(process.argv[2], {
  id: "example.ask",
  commands: ["/ask"],
  handlers: ["help"],
  handle(event) {
    if (event.handler === "help") return message(paragraph("选择模板，补充文字后发送。"));
    return message(
      heading("模板"),
      table(["模板", "参数"], [[prefill("问问", "/ask "), "一句话"]]),
      buttons(["说明", "help"]),
    );
  },
}, lifetime.signal);
```

### 单账号适配器

使用独立的私有套接字，不能与插件服务共享路径。参见[离线样例](typescript/test/worker.ts)的 `adapter` 和 `image-adapter` 分支。Node.js 直接执行该 `.ts` 样例需要支持类型擦除的运行时，已使用 24.19.0 验证。

```ts
import { serveAccountAdapter } from "@567bot/sdk";

await serveAccountAdapter(path, {
  platform: "onebot_v11", botId: "100",
  watch, authorize, send, sendMedia, readImage,
}, lifetime.signal);
```

| 回调 | 实现要求 |
| --- | --- |
| `watch(emit, signal)` | 每次登录分配新 `connection_id`，按顺序 `await emit(event)`。断线提交 `{ link: "LINK_OFFLINE" }`。收到取消后退出，禁止保留旧 `emit` |
| `authorize(route, signal)` | 用路由副本检查当前平台连接、目标、话题与图片来源。支持异步检查，可多次调用，只有 `true` 放行 |
| `send(route, signal)` | 使用原连接发送文本或回发原图，返回 `Receipt`。仅在平台确认后返回 `ACCEPTED`，未知结果不要重试 |
| `sendMedia(route, { header, data }, signal)` | 可省略。每账号同时接收一份 PNG、JPEG 或 MP4，最多 8,000,000 字节。SDK 在检查分块、摘要、正常结束和授权后交付 `Buffer`。平台实现核验实际内容和发送结果，单独记录上传状态 |
| `readImage(request, signal)` | 可省略。仅从原事件读取一张静态 PNG 或 JPEG，返回最多 4 MiB 的 `Uint8Array`，每边最多 4096 像素、共 250 万像素。SDK 检查容器和尺寸，宿主负责最终解码 |

账号仅允许一个活跃订阅。断线、更换连接或订阅退出会撤销在途请求，平台回调须响应 `signal`，并在实际发送前复核原连接。未协商 `message.image_reply` 时跳过整个附图事件。每张图使用独立随机引用，15 秒内最多保留 256 条，重复引用、相同会话的重复附图事件及超额事件均整条跳过。回发和读取分别限一次，失败后不恢复。读图还要求 `message.image_input.v1` 和 `readImage` 回调。读图授权使用原事件编号，回发使用独立的 `delivery_id`。

已有底层实现可继续调用 `serveAdapter(path, handlers, signal)`，自行管理账号、订阅、连接与授权。`receiveMedia(call, policy, signal)` 每个账号最多并行接收两份，`allowRoute` 支持同步或异步复核。`sendImageSource(call, bytes, signal)` 检查原图、分块并计算摘要。两个辅助函数均需调用方在断线或撤权时中止 `signal`。

## 卡片与可选列表

所有 SDK 都支持组合卡片、列表、表格和按钮。使用卡片及列表时在握手声明相应依赖。旧宿主缺少所需能力时插件拒绝启动。以下示例展示同一份选择菜单。`prefill` 只填写草稿，需要用户自己发送，列表编号不能代替回调。

```python
from bot567 import Plugin, card, item_list, message, prefill

def choose(event):
    return message(
        card("选择模板", fields=[("数量", "2")], collapsed=True),
        item_list([prefill("简短", "/ask short "), prefill("详细", "/ask long ")], ordered=True),
    )

plugin = Plugin("example.ask", ["/ask"], [], choose,
                required_features=["message.card", "message.list"])
```

Go 的 `Plugin.RequiredFeatures` 填 `[]string{"message.card", "message.list"}`。假设 SDK 导入名为 `bot`，在 `OnEvent` 返回以下消息。

```go
return bot.Message(
    bot.Card("选择模板", "", true, bot.Field("数量", "2")),
    bot.ItemList(true, bot.Prefill("简短", "/ask short "), bot.Prefill("详细", "/ask long ")),
), nil
```

TypeScript 的 `servePlugin` 选项中加入 `requiredFeatures: ["message.card", "message.list"]`。

```ts
import { card, itemList, message, prefill } from "@567bot/sdk";
const menu = message(
  card("选择模板", "", { fields: [["数量", "2"]], collapsed: true }),
  itemList([prefill("简短", "/ask short "), prefill("详细", "/ask long ")], true),
);
```

若需限制菜单有效期，可在握手中再声明 `message.action_ttl`，Python 使用 `message(..., action_ttl_seconds=120)`，Go 设置 `msg.ActionTtlSeconds = 120`，TypeScript 设置 `msg.action_ttl_seconds = 120`。仅适用于带回调按钮的消息。0 使用默认 300 秒，正整数最多为 300。

若依赖宿主自动分页，在同一能力列表加入 `message.pagination`。照常返回完整的 `message`，不要为翻页注册业务处理器。宿主先校验全部草稿和按钮，再按当前接入的容量拆分列表项和表格行。短消息没有翻页控件。已用的 `Button.handler` 不会因返回前一页而恢复。每块列表和表格最多 30 项或行，整份回复最多 32 个块、32768 字节。对于更大的数据集，用查询条件或业务游标限定返回范围。

### 列表项与表格单元格的命令动作

使用 `action` 时，在 Python 的 `required_features`、Go 的 `RequiredFeatures` 或 TypeScript 的 `requiredFeatures` 中加入 `message.cell_action.v1`。以下列表还需声明 `message.list`。能力声明只检查宿主支持情况，不授予命令权限。示例假设本插件已注册并获准使用 `/menu`。

每个单元格只能选 `action` 或 `prefill` 之一。旧草稿即使包含完整命令也不会自动执行。宿主要求标签和提示各不超过 64 字，命令限本插件已授权的单行指令，首尾不留空白，最多 256 字。补参数前缀最多 254 字，合并后最多 256 字。`message.text_only.v1` 表示账号强制纯文本，应提供直接发送指令的用法。

Telegram 每页最多 24 个单元格动作，含此类动作的菜单只保存在当前进程内。点「关闭菜单」会删除本人打开的当前机器人菜单。默认 5 分钟有效。翻页不续期，旧提示随之失效。预览和输入按钮在当前页各可用一次，重新打开该页时重新生成。插件只能收到命令文本，不能指定编辑或删除目标，也不能用这类动作提交 `private_update`。

| 用法 | Telegram 富消息上的行为 |
| --- | --- |
| 默认 | 显示按钮。本人点击后执行本插件已授权的命令，结果更新原卡 |
| `separate_reply=true` | 显示按钮。本人点击后保留原卡，另发结果，适合预览或媒体 |
| `prompt` 非空 | 点击后打开定向回复框。仅接受本人引用该提示的一次文字回复，按 `command + " " + 用户文本` 触发命令。此时禁止开启 `separate_reply` |

若要在消息下方放一组按钮，把 `action` 放进单列表格或无序列表，整块只放动作。Telegram 宿主将它们和「关闭菜单」排在 `reply_markup.inline_keyboard` 中，包括有 `prompt` 的按钮。多列表格、有序列表、混合内容和 `prefill` 草稿保留在富消息正文，正文中带 `prompt` 的名称可直接点按。

Meme 0.14.0 的 Telegram 文字列表用模板名收集文字，另设「详情」按钮。同一行的两个动作可以共用命令，按是否带参数区分查看和制作。模板编号保留在兼容指令和内部路由中，界面只显示名称、素材要求和操作。

```python
from bot567 import action, message, table

menu = message(table(["模板", "素材", "操作"], [[
    action("入场券", "/meme #303", prompt="请回复标题，可用｜补充副标题。"),
    "1–2 段文字",
    action("详情", "/meme #303"),
]]))
```

QQ 官方也会把符合限制的纯动作无序列表或单列表格放到原生键盘。下例中「刷新」和「预览」走回调，结果以新的被动回复发送。「提问」带 `prompt`，点击只在输入框填入 `"/menu ask "`（含尾空格，`enter=false`）。用户能看到、修改并手动发送整条命令，宿主重新鉴权。请用可公开的命令和参数，填入按钮的 ID 不能作为回调使用。QQ 正文中的动作按草稿或指令展示，OneBot 和纯文本模式展示指令。

```python
from bot567 import action, item_list, message

menu = message(item_list([
    action("刷新", "/menu"),
    action("预览", "/menu preview", separate_reply=True),
    action("提问", "/menu ask", prompt="请回复问题"),
]))
```

Go 的 `Action` 可省略选项，或传入一个 `ActionOptions`。在 `OnEvent` 中先检查返回的 `error`。

```go
refresh, err := bot.Action("刷新", "/menu")
if err != nil {
    return nil, err
}
preview, err := bot.Action("预览", "/menu preview", bot.ActionOptions{SeparateReply: true})
if err != nil {
    return nil, err
}
ask, err := bot.Action("提问", "/menu ask", bot.ActionOptions{Prompt: "请回复问题"})
if err != nil {
    return nil, err
}
return bot.Message(bot.ItemList(false, refresh, preview, ask)), nil
```

```ts
import { action, itemList, message } from "@567bot/sdk";

const menu = message(itemList([
  action("刷新", "/menu"),
  action("预览", "/menu preview", { separateReply: true }),
  action("提问", "/menu ask", { prompt: "请回复问题" }),
]));
```

### 卡片预置素材与按钮选项

使用预置素材时，在 `message.card` 之外声明 `message.card_resource.v1`。使用按钮分组、样式、点击后文案或确认弹窗时声明 `message.button_options.v1`。下面的示例同时使用两项能力，分别在 Python 的 `required_features`、Go 的 `RequiredFeatures` 或 TypeScript 的 `requiredFeatures` 中填写 `message.card`、`message.card_resource.v1` 和 `message.button_options.v1`，并注册 `help`、`short`、`long` 三个处理器。

- `resource_key` 由宿主按机器人账号和插件查找预置素材。名称须匹配 `[a-z][a-z0-9_.-]{0,63}`，禁止传 URL 或文件 ID。留空或当前账号未配置该素材时，宿主发送普通卡片，标题和正文应能独立说明用途。
- `choice_group` 默认为 `0`，每个按钮独立消费。`1..255` 是本次菜单内的组号。用户选中一个按钮后，宿主跨页消费整组。示例中的“简短”和“详细”只能选一个，“说明”独立可用。
- `style` 支持 `DEFAULT`（默认）、`SECONDARY`、`DANGER` 和 `PRIMARY`。`visited_label` 是点击后的文案，最多 10 字。
- QQ 确认弹窗（modal）的 `confirm_prompt` 最多 40 字，禁止包含 URL 或 `example.org` 这样的裸域名。只有设置了非空 `confirm_prompt`，才能自定义 `confirm_text` 或 `cancel_text`，两者各最多 4 字。弹窗仅供客户端展示，插件必须在处理回调时独立校验授权。

Python 的 `buttons` 可以混用原有二元组和 `button()`。资源名或按钮选项校验失败时抛出 `ValueError`。

```python
from bot567 import button, buttons, card, message, wire

menu = message(
    card("选择模板", "请选择回复长度。", resource_key="intro"),
    buttons(
        ("说明", "help"),
        button("简短", "short", choice_group=1, style=wire.Button.PRIMARY,
               visited_label="已选", confirm_prompt="选择简短模板？",
               confirm_text="选择", cancel_text="返回"),
        button("详细", "long", choice_group=1, style=wire.Button.SECONDARY),
    ),
)
```

Go 的 `CardWithResource` 和 `ButtonWithOptions` 返回构造结果和 `error`。在 `OnEvent` 中使用以下写法，`bot` 为 SDK，`pb` 为 `github.com/Chinachani/567bot-protocol/bot567/v2`。

```go
info, err := bot.CardWithResource("选择模板", "请选择回复长度。", false, "intro")
if err != nil {
    return nil, err
}
short, err := bot.ButtonWithOptions("简短", "short", bot.ButtonOptions{
    ChoiceGroup: 1, Style: pb.Button_PRIMARY, VisitedLabel: "已选",
    ConfirmPrompt: "选择简短模板？", ConfirmText: "选择", CancelText: "返回",
})
if err != nil {
    return nil, err
}
long, err := bot.ButtonWithOptions("详细", "long", bot.ButtonOptions{
    ChoiceGroup: 1, Style: pb.Button_SECONDARY,
})
if err != nil {
    return nil, err
}
return bot.Message(info, bot.Buttons(bot.Button("说明", "help"), short, long)), nil
```

TypeScript 的选项使用驼峰命名，生成的消息保留协议字段名。`buttons` 支持混用原有二元组和 `button()`，校验失败时抛出 `Error`。

```ts
import { button, buttons, ButtonStyle, card, message } from "@567bot/sdk";

const menu = message(
  card("选择模板", "请选择回复长度。", { resourceKey: "intro" }),
  buttons(
    ["说明", "help"],
    button("简短", "short", {
      choiceGroup: 1, style: ButtonStyle.PRIMARY, visitedLabel: "已选",
      confirmPrompt: "选择简短模板？", confirmText: "选择", cancelText: "返回",
    }),
    button("详细", "long", { choiceGroup: 1, style: ButtonStyle.SECONDARY }),
  ),
);
```

## 可选语言提示

Python 和 TypeScript 读 `event.preferred_language`，Go 读 `event.GetPreferredLanguage()`。当前值可为 `zh-CN` 或 `en`。缺失、为空或无法识别时沿用插件默认语言。仅在确实依赖字段支持时声明 `event.language`，能力声明本身不授权。签名清单须申请 `preference.language.read`，经管理员批准和用户在本端私聊授权后才能收到提示。回调也按本次事件读取，不要以用户 ID 缓存或推断账号关系。

## 读取本次命令的展示信息与原生引用

插件清单申请 `event.context.read`，握手声明 `event.context.v1`。管理员批准后，QQ 私聊和群里 @ 机器人的命令可以携带 `message_context`。在回调和其他平台上始终兼容其缺失。群名片 `member_nickname` 优先于 `sender_name`，都为空时可显示“你”。昵称、群角色、提及和附件摘要都不能用于鉴权。`mentions` 只列出明确单独提及的非机器人成员。宿主不会交付头像或附件地址、跨应用标识、引用正文和消息索引。

| 语言 | 判断是否有上下文 | 请求引用当前指令 |
| --- | --- | --- |
| Python | `event.HasField("message_context")` | `message(paragraph("收到"), quote_source=True)` |
| Go | `event.GetMessageContext() != nil` | `bot567.QuoteSource(bot567.Paragraph("收到"))` |
| TypeScript | `event.message_context != null` | `quoteSource(paragraph("收到"))` |

引用回复不需要读取上下文。依赖此能力时声明 `message.quote_source.v1`。QQ 仅在当前指令有可靠索引时引用，其他情况保留普通回复。请勿因没有引用样式重发消息。

## 读取本条指令附带的图片

签名清单单独申请 `message.image.read`，在 Python 的 `required_features`、Go 的 `RequiredFeatures` 或 TypeScript 的 `requiredFeatures` 中加入 `message.image_input.v1`。宿主只为获准的文本指令提供 `Event.image_input`。图片回发权限 `message.image.reply` 与读取权限相互独立。

| SDK | 调用 | 本次不可读 | 附图读取失败 | 已启用且本次无图 | 有图 |
| --- | --- | --- | --- | --- | --- |
| Python | `image = bot567.read_image_input(event)` | `image is None` | `image.unavailable` | `not image.jpeg` | `image.jpeg`（`bytes`） |
| Go | `image, err := bot567.ReadImageInput(event)` | `image == nil` | `image.Unavailable` | `len(image.Jpeg) == 0` | `image.Jpeg`（`[]byte`） |
| TypeScript | `const image = readImageInput(event)` | `image === null` | `image.unavailable` | `image.jpeg.length === 0` | `image.jpeg`（`Buffer`） |

先处理校验错误，再按表从左到右判断。字段缺失表示本次不可读，空消息表示本次无图。读取失败时字节串也为空，因此要先检查 `unavailable`。例如在 Python 处理器里可以这样提示用户。

```python
from bot567 import message, paragraph, read_image_input

def handle(event):
    image = read_image_input(event)
    if image is None:
        return message(paragraph("本次无法读取图片。"))
    if image.unavailable:
        return message(paragraph("附图读取失败，请换一张图片重试。"))
    if not image.jpeg:
        return message(paragraph("请在发送指令时附上一张图片。"))
    return message(paragraph(f"收到 {len(image.jpeg)} 字节的缩略图。"))
```

宿主交付已去除元数据的静态 JPEG 缩略图，最长边 320 像素，最多 32768 字节。助手只返回本次的缩略图字节和失败标志，不提供原图地址、文件路径或平台文件 ID。请勿记录图片内容。遇到冲突状态、JPEG 结构异常或超限时，Python 抛出 `ValueError`，Go 返回非空 `err`，TypeScript 抛出 `Error`。

## 回发本条指令附带的图片

在握手中声明 `message.image_reply`，签名清单另行申请 `message.image.reply`。宿主只提供当次调用的随机句柄。先检查句柄是否为空，空时用普通文字说明用法。以下函数返回一条完整回复，禁止再包进 `message()` 或附加其他内容。

| 语言 | 检查 | 返回 |
| --- | --- | --- |
| Python | `if event.image_handle` | `return reply_image(event)` |
| Go | `if event.GetImageHandle() != ""` | `return bot567.ReplyImage(event), nil` |
| TypeScript | `if (event.image_handle)` | `return replyImage(event)` |

不能用句柄读取、修改、保存图片或转发到其他会话。下一次调用会分配新的句柄，回调和翻页不会重新提供原图。

## 生成媒体

获得签名权限 `message.media.send` 后，插件可以返回 SDK 的 `Media`。宿主只会把本次事件的 `media_limits` 交给 `HandleStream`，并核对名称、扩展名、MIME、长度、SHA-256 和内容边界。普通 `Handle` 不能发送媒体。

```python
from bot567 import Media, Plugin, message, paragraph

def handle(event):
    data = b"report\n"
    if any(x.mime == "text/plain" and x.max_bytes >= len(data) for x in event.media_limits):
        return Media.from_bytes("report.txt", "text/plain", data)
    return message(paragraph("当前会话不支持文件，报告内容为 report。"))

plugin = Plugin("example.export", ["/export"], [], handle,
                required_features=["message.media_stream"])
```

Go 在 `RequiredFeatures` 中声明 `message.media_stream`，保留 `OnEvent` 处理普通请求。在 `OnStream` 中返回 `(*pb.Message, *bot567.Media, error)`，成功时前两个值仅有一个非空。媒体包含 `Name`、`MIME`、`Size` 和 `Source`，SDK 在返回前关闭 `io.ReadCloser`。Python 可用 `Media(name, mime, size, source)` 提供二进制流。两者的读取操作应能及时响应取消。

TypeScript 在 `requiredFeatures` 中加入同一能力，检查 `event.media_limits` 后返回 `media("report.txt", "text/plain", data)` 或带 `name`、`mime`、`size` 和可迭代字节源 `source` 的对象。异步数据源应监听 `AbortSignal`，并在 `finally` 中释放资源。只支持文本的适配器可省略 `SendMedia`。

生成的文件只发送给原账号、原会话和原话题。SDK 不接受路径、URL 或平台文件 ID。QQ、Telegram、OneBot 的大小和类型限制由宿主按平台能力列出，未知回执不自动重发。

### 发送带动作的图片

依赖图片动作的插件在握手中声明 `message.media_stream`、`message.cell_action.v1` 和 `message.photo_actions.v1`。可选图册也可在握手时检查宿主支持的能力，缺项时用文字列表。发送需要 `message.media.send`，每次调用还要检查 `event.photo_actions`（Go 用 `event.GetPhotoActions()`）以及 `media_limits`。只接受额度内的 `image/png` 和 `image/jpeg`。未开放图片动作时可省略 `actions` 发送普通图片。没有可用额度时返回文字。读取用户附图另需 `message.image.read` 和本次 `image_input`。

每行放 1–4 个 `Cell.action`，合计最多 24 个。每个动作须指向本插件已注册且获准使用的命令，不能混入草稿或纯文本单元格。`caption` 可省略，填写时限单行纯文本，最多 128 字。建议写清操作方法，方便缺图时独立阅读。`action_ttl_seconds` 为 0 时使用默认的 300 秒，也可设置为 1–300 秒。翻页和引用回复沿用原截止时间。

| 平台 | 图册交互 | `reply_action` |
| --- | --- | --- |
| QQ 官方 `qq_official` | 最多 5 行，标签最多 10 字。带 `prompt` 的按钮填入可见命令，含尾空格最多 100 字。无提示的按钮回调后另发结果 | 必须为 `0`，可省略 |
| Telegram `telegram` | 最多 8 行，标签最多 32 字。图册原位翻页，给「关闭菜单」预留一行和一个动作。带 `prompt` 的按钮打开定向提示 | 图册用 `0`。仅 Telegram 成品可用正数，按行从 1 开始指向带 `prompt` 的动作 |

Meme 0.14.0 的图册每页三列、最多九款，按钮与样图同序。QQ 优先填入模板名，旧的 `/meme #303` 指令仍可手动发送。固定单张样图、整页总览和图册随镜像内置。缺少匹配的内置图册时，QQ 返回当页文字列表，Telegram 可按需拼接自定义组合。QQ 官方素材上传被拒或回执未知时，宿主可以只发原图注和键盘，单独保留上传状态。上传和最终发送都不自动重试。

以下三个示例在 QQ 上均使用 `0`，点「提问」后补充并发送命令。在 Telegram 上用 `2` 选中第二个动作，发起人可直接引用图片回复“春天”触发 `/menu ask 春天`，也可点击「提问」后引用提示回复。两种方式共用一次机会。

假设插件已获准使用 `/menu`，且已检查 `png` 的字节数在本次 PNG 额度内。Python 的 `photo_actions()` 返回 `wire.PhotoActions`，可传给 `Media.from_bytes` 或流式构造函数 `Media(..., actions=controls)`。

```python
from bot567 import Media, action, photo_actions

def preview(event, png: bytes):
    controls = None
    if event.photo_actions:
        controls = photo_actions([
            [action("刷新", "/menu")],
            [action("提问", "/menu ask", prompt="请回复问题")],
        ], caption="预览", reply_action=2 if event.account.platform == "telegram" else 0,
           action_ttl_seconds=120)
    return Media.from_bytes("preview.png", "image/png", png, actions=controls)
```

Go 在 `OnStream` 中给 `Media.Actions` 赋值。示例使用 `bytes`、`io`，SDK 和协议包的导入名分别为 `bot`、`pb`。构造 `Media` 时使用字段名，旧版按位置初始化的代码需改用具名字段。

```go
var controls *pb.PhotoActions
if event.GetPhotoActions() {
    refresh, err := bot.Action("刷新", "/menu")
    if err != nil {
        return nil, nil, err
    }
    ask, err := bot.Action("提问", "/menu ask", bot.ActionOptions{Prompt: "请回复问题"})
    if err != nil {
        return nil, nil, err
    }
    var replyAction uint32
    if event.GetAccount().GetPlatform() == "telegram" {
        replyAction = 2
    }
    controls, err = bot.PhotoActions([]*pb.Row{bot.Row(refresh), bot.Row(ask)}, bot.PhotoActionOptions{
        Caption: "预览", ReplyAction: replyAction, ActionTTLSeconds: 120,
    })
    if err != nil {
        return nil, nil, err
    }
}
return nil, &bot.Media{
    Name: "preview.png", MIME: "image/png", Size: uint32(len(png)),
    Source: io.NopCloser(bytes.NewReader(png)), Actions: controls,
}, nil
```

TypeScript 可将 `photoActions()` 的结果传给 `media()` 的第四个参数，或放在流式对象的 `actions` 字段。

```ts
import { action, media, photoActions, type Event } from "@567bot/sdk";

function preview(event: Event, png: Uint8Array) {
  const controls = event.photo_actions ? photoActions([
    [action("刷新", "/menu")],
    [action("提问", "/menu ask", { prompt: "请回复问题" })],
  ], {
    caption: "预览",
    replyAction: event.account?.platform === "telegram" ? 2 : 0,
    actionTtlSeconds: 120,
  }) : undefined;
  return media("preview.png", "image/png", png, controls);
}
```

SDK 在发送前复核动作和当前事件的限制。校验失败时终止流。带动作图片的 `HandleStream` 首帧是独立的 `photo`，包含 `media` 和 `actions`。普通媒体使用 `media` 首帧。两者后续都按 32768 字节分块，末块可较短，最后发送图片或文件原始字节的 SHA-256。

## 运行边界

默认目录权限为 0700，需由当前用户持有。SDK 不提供不可信代码隔离或平台登录，插件不得读取平台凭据或直接访问宿主数据库。

## 本人私聊存储

插件须在握手依赖中加入 `state.private.v1`，签名清单申请 `state.private`。无快照时给出不可用提示，不能把它当成空库。新用户有快照，初始版本和内容均为空值。三端助手都从事件中复制原版本，返回带条件更新的消息。只读回复不调用助手。

| SDK | 可用性检查 | 保存完整内容 |
| --- | --- | --- |
| Python | `event.HasField("private_state")` | `with_private_state(event, reply, data)`，传 `bytes` |
| Go | `event.GetPrivateState() != nil` | `out, err := bot567.WithPrivateState(event, reply, data)`，传 `[]byte` |
| TypeScript | `event.private_state != null` | `withPrivateState(event, reply, data)`，传 `Uint8Array`，保留字符串形式的版本 |

每份最多 4096 字节，空字节串清空内容，仍保留版本。插件应在数据中自带格式版本，遇到未知版本保留原记录。禁止把更新放进正文、按钮或文件。并发冲突不重跑插件；写入发生在平台送达前，未收到回复时先查询。此接口只处理当前平台、机器人、签名插件和私聊发送人自己的数据。
