# `@altairpaca/dsh-antigravity`

面向 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 的独立演进 Antigravity ACP 插件，目标环境为 `agy acp 1.5.25+` 与 DSH `0.3.0-rc.1+`（0.3.x 与 0.4.x 线）。

> **独立演进与版权声明**
> 本仓库基于 [`vaspike/dsh-antigravity-native`](https://github.com/vaspike/dsh-antigravity-native)（MIT 协议）的设计基线重构并独立演进，原上游 MIT 版权声明完整保留于 [LICENSE](./LICENSE)。

## 安装

环境要求：DSH `0.3.0-rc.1+`（0.3.x 与 0.4.x；已针对 `0.3.0-rc.5` 与 `0.4.0-alpha.1` 验证；`0.4.0` 正式版已纳入兼容清单门禁，但尚未发布，未做运行时实测）、Node.js `>=24.22.3`（或 `26.13.1+`）、官方 Antigravity CLI（`agy`，建议 `1.5.25+`；已针对 `1.6.0` 验证）。不再支持 DSH 0.2.x；该线请使用插件 0.5.0。CLI 可以从插件设置里安装/更新并登录（见下节），也可以自行预先安装并登录。

```sh
# DSH Web
dsh plugin --profile web add @altairpaca/dsh-antigravity

# DSH Desktop
dsh plugin --profile desktop add @altairpaca/dsh-antigravity
```

安装后在 **设置 → Antigravity ACP** 检查连接与模型，再在**新对话**的模型选择器里选择 Antigravity。打包配置会纳入构建产物；从本地源码加载前，先执行 `npm install && npm run build`。

## CLI 安装、更新与登录（官方渠道）

**设置 → Antigravity ACP → 连接** 顶部的 Antigravity CLI 卡片负责 `agy` 生命周期，全程只是官方 CLI 的套壳：

- **安装/更新**：读取 Google 官方发布清单（与 `https://antigravity.google/cli/install.sh` 同一更新服务），校验 `sha512` 后先落到暂存目录，再原子替换当前可执行文件；失败不会破坏旧版本。不会执行 `curl | bash`，也不使用第三方镜像。安装目标优先选择 `binaryPath` 实际解析到的文件；未安装时默认 `~/.local/bin/agy`（Windows 为 `%LOCALAPPDATA%\agy\bin\agy.exe`）。
- **登录**：调用官方 `agy login --no-browser`，把 CLI 自己打印的登录链接显示在设置页，由你的浏览器完成 Google 登录；再把页面上的授权码（或完整回调 URL）粘贴回来，插件写入同一个 CLI 子进程。完成后用 `agy login --status` 确认登录账号。
- **合规边界**：插件不读取、不保存、不转发任何 OAuth 令牌或凭据文件，也不调用 OAuth 接口；登录链接和授权码都只属于官方 CLI 自己的流程。
- 安装/更新或重新登录后，插件会自动刷新模型目录；已在运行的 AGY 对话不受影响，从下一个新对话开始使用新版本。


## Web 设置与生效时机

设置侧栏的 **Antigravity ACP** 分为连接与模型、默认行为、当前会话、子代理、高级与诊断五个分区。修改插件的 profile 设置不要求当前对话选中 Antigravity 模型；DSH 原生子代理的模型允许列表另行管理。

每个字段都标注真实生效边界：

- **下个 AGY 对话生效**：进程/启动参数、启动模式、附加目录、MCP 网关、提示词附加、沙箱与免确认等。保存不会杀掉已启动的对话，旧对话保持原参数直到自然结束。
- **下轮对话生效**：工具进度展示、超时、上下文窗口、会话池、DSH 团队消息转发、当前会话的 ACP 模式覆盖等。
- **下次刷新目录生效**：模型发现工作区。

**权限同步**：默认跟随当前对话的 DSH 权限预设——`danger-full-access` 关闭 AGY 沙箱且 `approval never` 视为允许；`workspace-write` 保持 AGY 沙箱；`read-only` 以 ACP `plan` 模式启动。`approval ask` 时每个 ACP 工具请求都转交 DSH 审批。也可以切到手动覆盖，或在某个 Antigravity 对话的「当前会话」页做仅本对话的覆盖：审批与模式下轮生效，沙箱/免确认需要新对话（界面会显示 drift 警告）。

**可选的 AGY → DSH 角色桥**：在 **Antigravity ACP → 子代理 → 允许 AGY 调用的 DSH 路由** 中勾选允许 AGY 委派的 DSH 提供方与模型。路由选择和显式角色映射（`subagentRoleRoutes`）对下个 AGY 对话生效。这是反向桥接，不是 DSH 启动 Antigravity 队友的入口。

切换到一个**尚未发送首条消息且已选择 Antigravity 模型**的会话，才能编辑当前会话的启动模式和 MCP 工具。保存模式仅记录启动意向，不等于 AGY 已确认应用。工具选择不超出当前 profile 的允许范围；若配置禁止写入，草稿不能覆盖它。

## Antigravity 原生子代理与 Team 任务

DSH 通过原生 `subagent` 委派给 Antigravity，模型提供方设为 `antigravity`。插件不再注册独立的 `subagent_antigravity` 工具或 Antigravity 专用子代理后端。可续聊的子会话由 DSH 创建和管理，插件负责把模型轮次接到官方 `agy acp` 运行时。

团队任务 MCP 是可选功能。它让 Antigravity 队友以自己的身份访问根会话的 DSH 原生任务板。任务说明、依赖、归属和进度留在同一块板上，不必复制进每次派工的提示词。

### 设置与派工

1. 在 DSH 的 **插件 → 子智能体 → 模型选择** 中开启 **允许 Agent 为子智能体选择模型**，并放行要用的 `antigravity` 提供方与模型路由。DSH 在创建根会话时记录允许列表；保存设置后请新建根会话。
2. 要使用共享任务板，在 **设置 → Antigravity ACP → 子代理 → 团队任务 MCP** 中选择 **关闭**（`off`，默认）、**只读**（`read-only`，列出和读取任务）或 **可协作**（`collaborate`，可读，并可执行下文列出的有限写操作）。安装到 Web profile 不会开启 Team 写权限；需要写入时显式选择 **可协作**。工具在新建或重连 ACP 会话时注册，提权也在这时生效；已有连接降权后，即使 AGY 仍显示旧工具，也会在下次调用时按新权限检查。
3. 在根会话的模型与推理菜单中开启 **使用 Agent Teams**。在根会话的 Team 板上建一个可开始的小任务，写明工作内容、范围与验收标准。派工时使用 DSH 原生 `subagent`，将 `provider` 设为 `antigravity`，`model` 设为已允许的模型 ID。Antigravity 根会话及没有 DSH 队友身份的其他对话都不会获得任务板工具。
4. 首条派工提示只发任务号（换成自己板上的编号）：

   ```text
   task-1
   ```

   队友可用 `team_task_get` 查看任务说明，再按当前归属和 revision 行动。组长已指派给自己的任务不用再认领。

### 后台执行、消息与结果

DSH 接受派工后，`subagent` 即返回队友名称，不等待最终答案。队友显示在 DSH 原生子代理树中；如果派工时的调用方仍在线，DSH 会按原有规则发送完成通知，通常附有最终答复。完成通知和 Team 状态变化本身都不会成为 AGY 提示词。更新任务板不会自动唤醒空闲队友，也不会结束等待。

用 DSH 已有的 `send_message` 给正在执行的队友补充指令，或请空闲队友继续。**Antigravity ACP → 子代理** 中的 **转发 DSH 团队/子代理消息** 默认开启；显式关闭后，这些消息不会转发给 AGY。团队任务 MCP 不新增消息工具。

### 工具与权限边界

如果官方 `agy acp` 声明支持 HTTP MCP，Team 桥接会直连本机回环 HTTP；未声明时使用标准 stdio。两种传输共用同一块任务板和权限检查。

- `team_task_list` 列出根会话共享板上的任务；`team_task_get` 按 `task_id` 读取一项任务及其当前 revision。
- **可协作**模式下还有一个写工具 `team_task_create`（新建无主 pending 任务，可用 `blocked_by` 排依赖、`write_scopes` 声明写入范围）与 `team_task_update`，后者的 `action` 覆盖 `claim` / `release` / `edit` / `set_dependencies` / `complete` / `reopen` / `delete`。每次改已有任务都必须带 `task_id` 和当前 `expected_revision`；若 revision 已过期，先重读，再核对归属与状态。
- `team_member_list` 与 `team_message_send` 是两角色之间唯一的对话通道：DSH 自己的 `send_message` 是宿主工具，ACP 会话根本调不到它。没有这条通道，队友只能改任务状态，而组长不主动读板就永远不知道，协作会退化成轮询。消息对运行中的成员在下一步送达，对空闲成员会直接开启新一轮。
- **组长（Lead）也会拿到这块板**，而且 `action` 多一个 `reassign`（带 `owner` 指派、省略即收回）。原因是 DSH 从不把工具表交给 ACP 会话（adapter 不读 `options.tools`），组长在 AGY 里同样够不到原生 `team_task_*`；因此这条 MCP 通路对两个角色都是**唯一**入口，不是第二条路径。队友侧则不暴露 `reassign`，避免广告一个只会失败的动作。
- 根会话必须开启 Team，调用者必须是该 Team 树的组长或真实队友。写操作仍受 DSH 权限和审批约束；任务归属和写入范围提示不授予文件系统权限。
- 会话的 `_meta.antigravity.systemPrompt.append` 会附上一段**按角色区分**的团队指引，且只描述本桥实际暴露的工具；MCP `initialize` 的 instructions 同样按角色给出第一步该做什么。DSH 原生的 `team:policy` 段不会转发，因为它讲的是 `subagent`/`wait_agent`/`list_agents`——ACP 会话里没有这些工具。
- 队友结束时 DSH 发出的是 `subagent-settled` 通知，与 `agent-message` 是两种来源。开启 **转发 DSH 团队/子代理消息** 后两者都会作为用户提示进入 AGY，队友的完成结果因此不会留在 DSH 侧无人处理。

### 验收清单

- 将 **团队任务 MCP** 设为 **关闭**，通过原生 `subagent` 派出 Antigravity 队友，检查 DSH 原生子代理树是否显示该队友，并确认没有单独的 Antigravity 派发工具。
- 在 **可协作** 模式下，只发任务号派一个无副作用的无主任务。检查队友是否先读取任务，再用当前 revision 认领、编辑并完成任务；在组长的任务板上确认同一项任务的归属与 `completed` 状态。另检查已指派给队友的任务无需再认领。
- 让队友用 `team_task_create` 拆出一个带 `blocked_by` 的子任务，确认它出现在组长的同一块板上、且未完成依赖前不可认领；再用 `release` / `reopen` / `delete` 各走一遍，确认状态与 revision 按 DSH 规则推进。
- 检查队友会话里 AGY 的团队指引只提到它真有的工具（不应出现 `subagent`、`wait_agent`、`list_agents`）；**只读** 模式下该指引不得宣传 `team_task_create`。
- 检查过期 revision、认领未就绪或已有归属的任务、修改他人的任务是否都被拒绝，且任务板没有变化。
- 在 **只读** 模式检查能列出和读取、不能写入。在 **关闭** 模式检查新连接不暴露 Team 工具。对已有连接降权，检查下次越权调用被拒绝；在根会话关掉 Team，检查任务板访问被拒绝。
- 保持 Team 开启，队友空闲时更新一项任务，确认仅更新任务板不会启动新一轮。分别在队友空闲和执行中调用 `send_message`，检查同一位 DSH 队友能否收到后续消息，以及 DSH 能否向调用方发送完成通知。
- 在 AGY 会话里派一个会自行结束的子任务，确认 `subagent-settled` 通知以 `[DSH subagent finished]` 前缀进入 AGY 的下一轮；关闭 **转发 DSH 团队/子代理消息** 后同一通知不再进入。

## 核心特性

- **原生风格的工具时间线**：聊天中按工具首次出现的顺序显示精简工具行，更新与结果留在原行。展开可看命令、代码、MCP 输入输出和可用的文件差异；仅展示 ACP 实际返回的信息，不由 DSH 重跑。
- **主聊天执行顺序**：AGY 思考、正文与 ACP 工具行按观测顺序显示在主聊天里，同一行原地更新进度与结果，不另设执行过程入口。DSH 0.3.0 移除了 0.2.x 兼容补丁所依赖的「块内定位」钩子，因此落在回复中途的工具行会作为该步骤内的独立行显示，而不再嵌进 assistant 块。
- **以 AGY 为准的上下文表盘**：Antigravity 对话里，输入框旁的上下文表盘报的是 AGY 自己上报的窗口占用（钳制在 AGY 的窗口内），不再是 DSH 侧的估算；分项（对话、工具、系统提示、AGY 内置上下文）之和恒等于该总量，并且只在这些对话里取代 DSH 原生表盘。
- **原生分步列表**：AGY 的 `update_steps` 工具调用与 ACP plan 更新直接驱动 DSH 原生分步／todo 列表；对话里不再额外画一张 plan 卡，同一份计划不会出现两次。
- **额度与模型目录实时对齐**：进入或切换 Antigravity 对话、切换模型、以及一轮结束时都会刷新宿主缓存的模型目录与额度；侧边栏额度卡每隔几秒重读宿主缓存（隐藏标签页跳过），不必刷新页面。
- **轮中引导与软取消**：一轮尚未结束时可以补充引导，或经 ACP 取消而不关闭子进程。
- **ACP 会话能力**：支持模式切换、用量与标题更新、原生提问（AGY 的 `ask_question` 通过 DSH 自己的提问卡片回答）、分叉／列出／加载会话、附加目录、内嵌上下文及 `/agy-compact` 等斜杠命令。
- **DSH 原生委派**：通过原生模型允许列表，将 Antigravity 作为可续聊的 DSH 子代理，并可选择接入现有 Team 任务板。
- **可选的反向委派**：通过独立的 AGY → DSH 角色桥，让 AGY 调用选定的 DSH 路由。
- **新会话前 Preset 透传与默认只读 MCP 网关**：
  - 通过 `ctx.agentPresets.presetForSession` + `ctx.systemPrompt.assemble` 提取非工具类 persona/instructions 与 `@changfenhuang/dsh-genui` fence 语法，过滤 DSH 底层工具与 `dsh-context` 后严格写入 `_meta.antigravity.systemPrompt.append`（支持 UI 预览）。
  - 默认仅开启 `@restregular/dsh-memory` 只读工具（`memory_search`/`memory_get`/`memory_list`/`memory_scopes`），写操作默认关闭且须显式开启并经 DSH 审批放行；支持勾选只读领域插件（如 `dsh-finance-tools`），明确排除 `dsh-context`、DSH 内置工具与其他 LLM Provider。

## 集成边界（Antigravity 附加条款第 6 条）

1. 仅调用未修改的官方 `agy acp`；
2. 严禁提取、复用、代理或池化 Antigravity OAuth token；
3. 严禁 override 系统提示或剥离 `agy` 原生工具；
4. 记忆 MCP 网关默认只读；写入记忆须显式开启并经 DSH 人工审批。独立的团队任务桥接默认关闭。

## 从旧版插件迁移

- **DSH `0.3.0-rc.4` 的会话标题准入校验。** 由旧版插件写入标题的会话可能无法打开，并报 `SessionFormatError: session/title messageSeqs must be empty exactly for a user title`。插件 0.7.0 会写入合法的 provider 标题；已有的本地会话可用 `node scripts/repair-session-titles.mjs`（预演）再 `node scripts/repair-session-titles.mjs --apply` 修复，脚本会先把原文件备份到 `/tmp` 再原子替换。DSH 主目录不是默认值时传 `--root <dir>`。
- 如果从 `dsh-antigravity-native` 迁移，新包名为 `@altairpaca/dsh-antigravity`，模型提供方 ID 为 `antigravity`。原 `antigravity-native` 会话仍可在 DSH 历史中阅读；新会话使用 `antigravity`。
- `subagentModels`、`subagentProviderEnabled`、`subagentDefaultMode` 已从插件配置中删除。派工走 DSH 原生 `subagent` 工具加它自己的 **子智能体 → 模型选择** 允许列表，这三个键不再存在；旧 profile 里残留也不会报错（schema 忽略未知键），但没有任何代码再读它们。独立的 AGY → DSH 角色桥仍可使用。
