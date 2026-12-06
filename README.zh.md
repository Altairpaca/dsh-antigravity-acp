# `@altairpaca/dsh-antigravity`

面向 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 的独立演进 Antigravity ACP 插件，深度适配 `agy acp 1.5.25+` 与 DSH `0.2.2-rc.5+`。

> **独立演进与版权声明**
> 本仓库基于 [`vaspike/dsh-antigravity-native`](https://github.com/vaspike/dsh-antigravity-native)（MIT 协议）的设计基线重构并独立演进，原上游 MIT 版权声明完整保留于 [LICENSE](./LICENSE)。

## 安装

环境要求：DSH `0.2.2-rc.5+`、Node.js `>=22.19`，以及已安装并完成登录的官方 Antigravity CLI（`agy`，建议 `1.5.25+`）。

```sh
# DSH Web
dsh plugin --profile web add @altairpaca/dsh-antigravity

# DSH Desktop
dsh plugin --profile desktop add @altairpaca/dsh-antigravity
```

安装后在 **设置 → Antigravity ACP** 检查连接与模型，再在**新对话**的模型选择器里选择 Antigravity。npm 包已包含构建产物；本仓库源码安装（Git URL）需要先执行 `npm install && npm run build`。

## Web 设置与生效时机

设置侧栏的 **Antigravity ACP** 分为连接与模型、默认行为、当前会话、子代理、高级与诊断五个分区。**所有 ACP 相关配置都在这里显式可编辑**，不依赖当前对话是否选中了 Antigravity 模型。

每个字段都标注真实生效边界：

- **下个 AGY 对话生效**：进程/启动参数、启动模式、附加目录、MCP 网关、提示词附加、沙箱与免确认等。保存不会杀掉已启动的对话，旧对话保持原参数直到自然结束。
- **下轮对话生效**：工具进度展示、超时、上下文窗口、会话池、DSH 团队消息转发、当前会话的 ACP 模式覆盖等。
- **下次刷新目录生效**：模型发现工作区。

**权限同步**：默认跟随当前对话的 DSH 权限预设——`danger-full-access` 关闭 AGY 沙箱且 `approval never` 视为允许；`workspace-write` 保持 AGY 沙箱；`read-only` 以 ACP `plan` 模式启动。`approval ask` 时每个 ACP 工具请求都转交 DSH 审批。也可以切到手动覆盖，或在某个 Antigravity 对话的「当前会话」页做仅本对话的覆盖：审批与模式下轮生效，沙箱/免确认需要新对话（界面会显示 drift 警告）。

**子代理模型复选**：DSH → AGY 的可用模型用 AGY 模型复选框选择，模型侧的 `subagent_antigravity` 工具只接受已勾选模型；AGY → DSH 桥接用按 provider 分组的 DSH 模型复选框选择，勾选的路由才暴露给 AGY。两项都对新启动的对话/派发生效，已保存但暂时离线的模型会保留显示，不会静默删除。

切换到一个**尚未发送首条消息且已选择 Antigravity 模型**的会话，才能编辑当前会话的启动模式和 MCP 工具。保存模式仅记录启动意向，不等于 AGY 已确认应用。工具选择不超出当前 profile 的允许范围；若配置禁止写入，草稿不能覆盖它。

## 核心特性

- **原生中间步骤时间线卡片**：通过 `@deepseek-ai/dsh-session` 官方 `appendPluginRecord` 持久化 `plugin:antigravity/tool-call`、`plugin:antigravity/plan`、`plugin:antigravity/subagent`、`plugin:antigravity/command`，并同步写入 `todo/write` 驱动原生 `TodoPanel`；`reasoning-delta` 仅保留给真正的 `agent_thought_chunk`。
- **无损 Mid-Turn Steer 与软取消**：监听 `agent/inbox/inserted`，旁路消费人类 steer 消息并追加 `user/message`（`surfaceOp: 'append'`），使用持久化 `forwardedMessageIds` 集合彻底消灭 `ACP_DUPLICATE_PROMPT` 误报，在单个 `stream()` 内合并 Prompt A 与 Prompt B；软取消通过 `session/cancel` 干净结算且保留同一会话直接续聊。
- **ACP 原生能力补齐**：接入 `session/set_mode`（`default` / `accept-edits` / `plan`）、实时 `usage_update` 与 `_meta.antigravity.tier` 真实上下文窗口、`session_info_update` 标题同步、`elicitation/create`、`session/fork`、`session/list`、`session/load`、`additionalDirectories`、`embeddedContext`，以及防冲突原生斜杠命令透传（含静默 `/compact` 状态回执合成）。
- **双向子代理架构**：
  - **DSH → Antigravity**：向 `ctx.subagents` 注册 `antigravity` Provider，同时支持 `one-shot` 与 `continuable` 模式，接入 DSH 子代理树 UI。
  - **Antigravity → DSH**：升级本地回环 HTTP MCP 桥接，支持按角色配置多档 DSH 子代理路由，仅返回结构化 JSON。
- **新会话前 Preset 透传与默认只读 MCP 网关**：
  - 通过 `ctx.agentPresets.presetForSession` + `ctx.systemPrompt.assemble` 提取非工具类 persona/instructions 与 `@changfenhuang/dsh-genui` fence 语法，过滤 DSH 底层工具与 `dsh-context` 后严格写入 `_meta.antigravity.systemPrompt.append`（支持 UI 预览）。
  - 默认仅开启 `@restregular/dsh-memory` 只读工具（`memory_search`/`memory_get`/`memory_list`/`memory_scopes`），写操作默认关闭且须显式开启并经 DSH 审批放行；支持勾选只读领域插件（如 `dsh-finance-tools`），明确排除 `dsh-context`、DSH 内置工具与其他 LLM Provider。

## 合规红线（Antigravity 附加条款第 6 条）

1. 仅调用未修改的官方 `agy acp`；
2. 严禁提取、复用、代理或池化 Antigravity OAuth token；
3. 严禁 override 系统提示或剥离 `agy` 原生工具；
4. 记忆等含隐私数据的 MCP 桥接默认只读，写操作默认关闭且须经 DSH 审批确认。

## 从 `antigravity-native` 迁移说明（P5）

- 包名由 `dsh-antigravity-native` 变更为 `@altairpaca/dsh-antigravity`；
- LLM Provider 与 Subagent Provider ID 统一为 `antigravity`；
- 替换生产 `~/.dsh/profiles/web/` 前，旧会话记录完整保留，新会话选择 `antigravity` 模型即可启用全部特性。
