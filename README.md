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

## Go

在 `go/` 运行 `go test -race ./...`。用 `Plugin{ID, Commands, Handlers, OnEvent}` 注册事件处理器，`Serve(ctx, path)` 启动本地服务。适配器使用单独的 `ServeAdapter(ctx, path, server)`。进程退出前取消上下文。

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

适配器单独调用 `serveAdapter(path, { Watch, Send }, signal)`，自行校验平台账号、连接代次和目标。两种服务不能共享同一路径。见 [跨进程测试样例](typescript/test/worker.ts)。Node.js 直接执行该 `.ts` 样例需要支持类型擦除的运行时，已使用 24.19.0 验证。

## 卡片与可选列表

所有 SDK 都支持组合卡片、列表、表格和按钮。使用卡片及列表时在握手声明相应依赖。旧宿主缺少所需能力时插件拒绝启动。以下示例展示同一份选择菜单。填写指令后需要用户自己发送，列表编号不能代替回调。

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

若依赖宿主自动分页，在同一能力列表加入 `message.pagination`。照常返回完整的 `message`，不要为翻页注册业务处理器。宿主先校验全部草稿和按钮，再按当前接入的容量拆分列表项和表格行。短消息没有翻页控件。已用的按钮不会因返回前一页而恢复。每块列表和表格最多 30 项或行，整份回复最多 32 个块、32768 字节。对于更大的数据集，用查询条件或业务游标限定返回范围。

## 可选语言提示

Python 和 TypeScript 读 `event.preferred_language`，Go 读 `event.GetPreferredLanguage()`。当前值可为 `zh-CN` 或 `en`。缺失、为空或无法识别时沿用插件默认语言。仅在确实依赖字段支持时声明 `event.language`，能力声明本身不授权。签名清单须申请 `preference.language.read`，经管理员批准和用户在本端私聊授权后才能收到提示。回调也按本次事件读取，不要以用户 ID 缓存或推断账号关系。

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
