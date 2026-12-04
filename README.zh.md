# Antigravity native ACP

[![npm version](https://img.shields.io/npm/v/dsh-antigravity-native)](https://www.npmjs.com/package/dsh-antigravity-native)

[English](README.md) | 中文

一个把现有 Antigravity CLI 登录接入 DSH 原生模型选择器、工作区、Session 列表和 Chat 的插件。它是只追加消息的 ACP 客户端，不会向 agy 重放 DSH 历史，也不是子 Agent 桥接器。

npm 包：[`dsh-antigravity-native`](https://www.npmjs.com/package/dsh-antigravity-native)

![DSH 原生 Chat 中的 Antigravity ACP 对话](docs/preview.webp)

## 从 npm 安装

环境要求：DSH `0.2.2-rc.5`、Node.js `>=22.19`，以及已安装并已完成登录的 Antigravity CLI（`agy`）。

```sh
# DSH Web
dsh plugin --profile web add dsh-antigravity-native

# DSH Desktop
dsh plugin --profile desktop add dsh-antigravity-native
```

也可以通过 DSH 插件管理器安装 `dsh-antigravity-native`。安装后启用插件，新建一个 DSH Session，然后选择 **Antigravity ACP** 模型。

## 使用

1. 如果尚未登录，先在 DSH 之外通过官方 `agy` 完成登录。
2. 安装并启用本插件。
3. 在任意 DSH 工作区中新建 Session，选择 **Antigravity ACP** 模型和思考等级。
4. 直接使用 DSH 原生输入框发送消息，并在原生 Chat 中查看回答。

第一次发送消息时，插件会在当前 DSH Session 的工作目录中创建 agy Session。后续消息会继续使用同一个 agy Session。重启 DSH 或 agy 进程后，插件会通过持久化绑定恢复会话。

## 模型与 Session 边界

- 模型和思考等级来自 agy 的 `configOptions`，插件不硬编码模型目录。
- Antigravity Session 可以在 agy 公布的模型之间切换，但不能切换为 DSH 原生模型。
- DSH 原生 Session 不能切换为 Antigravity。
- 非法的跨体系模型选择会恢复为最近一次的合法选择，并显示原生提示。`agent/pre-step` 会拒绝任何剩余的跨体系请求。
- 绑定后的工作目录不能更改。如需使用其他目录，请新建 DSH Session。
- 已有消息的 DSH Session 不能改用 Antigravity。

## 历史与工具

DSH 保存原生 Chat 所需的消息。Antigravity 独立拥有模型上下文和工具历史。插件只转发新的用户消息，不会把之前的 DSH 历史、系统提示词或 DSH 工具声明发送给 agy。ACP 文本和思考块会转换为普通的 DSH 流式消息块；agy 返回的 Markdown `file://` 链接、图片、自动链接与引用定义（代码块和行内代码之外）会在流式输出中改写为带 `#L...` 行号的本地文件路径，使 DSH 可直接跳转并在侧边栏预览。ACP 工具通知不会重复执行，也不会重复转换为 DSH 工具调用；开启 `showToolUpdates` 时，精简的工具调用与 Plan 进度摘要会追加到可折叠的思考过程（`reasoning`）流中展示。权限请求交给 DSH 审批服务。要看到审批卡片，请选择审批策略为 `ask` 的 DSH 预设。拒绝时，如果 agy 提供 `reject_once` 就选择它。停止生成时会取消 ACP 请求。对话展示 agy 发回的思考文本，已记录 Antigravity 模型路由的失败尝试也会显示可展开的思考行。

重复重试、历史编辑、分叉、重生成和 DSH Compaction 都会被拒绝，避免重新执行结果不确定的任务。标题生成使用独立的 agy Utility Session。关闭 `generateTitle` 后，插件会在创建该 Session 前拒绝 Antigravity 标题请求，DSH 保留回退标题；标题服务可能在 Host 日志中记录这次被拒绝的自动请求。ACP 初始化报告真实的 `dsh-antigravity-native` 包名和版本，不会冒充 Zed 或其他编辑器。

### DSH 原生子代理

在 **设置 → Antigravity → DSH 原生子代理模型** 填写 DSH 中已配置的 `provider/model`，模型 ID 可以含 `/`。留空时关闭此功能。启用后，Antigravity 可以将任务交给这个 DSH 模型，调用会消耗该提供方的配额。DSH Host 需只监听本机，并启用原生 `spawn` 后端和会话持久化。

让 Antigravity 使用 `dsh_subagents` MCP 工具。它可以在当前工作区派发子代理、查询结果，并在子代理结束后向同一个子代理发送后续消息。子代理的活动会显示在 DSH 子代理树里。工具句柄在当前 agy 连接内有效。插件重载、重连或修改设置时会创建新的桥接，原子会话仍留在 DSH 中。

## 偏好设置

打开 **设置 → Antigravity** 可编辑全部配置字段。修改先保存在本地草稿中，只有点击 **保存更改** 才会一次性写入。保存会更新实时配置、刷新模型发现并关闭现有托管 agy Session，不重启插件；后续消息会按当前配置恢复持久化绑定。仅提交实际编辑的字段；外部更新会刷新未编辑字段，同一字段冲突时保留草稿并显示检查提示。

标题生成默认关闭。开启时会先弹出风险提示，说明独立 agy 请求、内容传输、配额消耗和提供方条款；确认只会将开关放入草稿，保存后才生效。

标题生成开启时可编辑 `discoveryWorkspace`。关闭标题生成只会锁定编辑器：此前保存的自定义目录仍用于模型发现和其他 Utility 请求。

## 配置

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `generateTitle` | `false` | 风险确认后，允许通过独立 agy Utility Session 生成模型驱动的 DSH 标题；关闭后保留 DSH 回退标题 |
| `showToolUpdates` | `true` | 将精简的 ACP 工具调用与 Plan 进度摘要追加到可折叠思考过程中展示 |
| `binaryPath` | `agy` | 现有 Antigravity CLI 可执行文件 |
| `discoveryWorkspace` | — | 可选的模型发现与 Utility 请求工作区。未设置时使用 DSH 进程工作目录；普通 agy Session 始终使用对应 DSH Session 的工作区。标题关闭时编辑器锁定，但已保存路径仍然生效 |
| `sandbox` | `true` | 向 `agy acp` 传递 `--sandbox` |
| `allowNonLocalhost` | `false` | 当 Host 的 Web 监听地址超出回环地址时，允许模型发现和对话请求 |
| `subagentRoute` | — | agy 通过原生 `spawn` 派发子代理时可用的 DSH `provider/model` |
| `requestTimeoutMs` | `30000` | ACP 初始化和模型配置的超时时间 |
| `stopGraceMs` | `5000` | 终止托管进程前等待 EOF 的宽限时间 |
| `contextWindow` | `110000` | 提供给 DSH 的保守路由元数据 |
| `maxPromptBytes` | `180000` | Utility 请求序列化后的最大字节数 |

## 模型体验

本插件不会向 DSH 原生模型路由添加文本。对于绑定 Antigravity 的 Session，DSH 只向对应的 agy Session 发送新追加的用户消息。Antigravity 自己管理系统提示词、历史、工具、Token 统计和 KV Cache。DSH 保存用于展示的助手正文和思考内容。当前版本无法安全表示两边历史的编辑或压缩。

## 已知限制

- 尚未导入已有 agy Session。
- 绑定 Session 不支持编辑、分叉、重生成和 DSH Compaction。
- 不渲染完整的交互式 ACP 工具卡片、差异视图和 Artifacts；开启 `showToolUpdates` 时会在可折叠思考过程中展示精简的工具调用与 Plan 进度摘要，原生运行状态与助手内容同样可用。
- 当 `agy` 与 DSH 附件服务均可用时，支持图片附件（PNG、JPEG、WebP、GIF）通过 ACP 图片块原生发送；非图片文件附件尚未原生透传。
- 模型选择器中的体系过滤通过自动恢复非法选择和执行前拒绝实现，而不是 Core 选择钩子。
- 本集成未获得 Google 或 DeepSeek 的官方认可。个人订阅的使用仍需遵守 Google 当前条款和产品专项说明。

## 验证

```sh
npm install --ignore-scripts
npm run check
node scripts/probe-real.mjs /Users/river/code/agy-acp-test
```

真实探针会消耗 Antigravity 配额，且必须在已经完成登录的 CLI 环境中运行。

## 友情链接

- [V2EX](https://v2ex.com/)
- [Linux.do](https://linux.do/)
- [NodeSeek](https://www.nodeseek.com/)
