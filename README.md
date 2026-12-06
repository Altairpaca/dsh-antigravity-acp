# `@altairpaca/dsh-antigravity`

Independent, full-featured Antigravity ACP plugin for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness), built for `agy acp 1.5.25+` and DSH `0.2.2-rc.5+`.

> **Independent Evolution & Attribution**
> This repository evolves independently from [`vaspike/dsh-antigravity-native`](https://github.com/vaspike/dsh-antigravity-native) (MIT). Original MIT copyright notices are preserved in [LICENSE](./LICENSE).

## Install

Requirements: DSH `0.2.2-rc.5+`, Node.js `>=22.19`, and the official Antigravity CLI (`agy`, `1.5.25+` recommended) signed in once outside DSH.

```sh
# DSH Web
dsh plugin --profile web add @altairpaca/dsh-antigravity

# DSH Desktop
dsh plugin --profile desktop add @altairpaca/dsh-antigravity
```

After installing, check **Settings → Antigravity ACP** for the connection and model catalog, then pick an Antigravity model in a **new conversation**. The npm tarball ships built artifacts; installing from the Git URL requires `npm install && npm run build` first.

## Web settings and when they apply

**Antigravity ACP** in Settings has five sections: Connection & models, Defaults, Current session, Subagents, and Advanced & diagnostics. Every ACP-related profile setting is editable here, and none of them depends on the current conversation having selected an Antigravity model.

Each field states its real effect boundary:

- **Next AGY conversation**: process/launch flags, startup mode, extra directories, MCP gateway, prompt append, sandbox and auto-approve. Saving never kills a running conversation; it keeps its current flags until it ends naturally.
- **Next turn**: tool-progress display, timeouts, context window, session pool, DSH agent-message forwarding, and the current conversation's ACP mode override.
- **Next directory refresh**: model-discovery workspace.

**Permission sync**: by default AGY follows the conversation's DSH permission preset — `danger-full-access` turns the AGY sandbox off and treats `approval never` as allow; `workspace-write` keeps the sandbox on; `read-only` starts in ACP `plan` mode. With `approval ask`, every ACP tool request goes through DSH approval. You can switch to a manual override, or apply a per-conversation override from the Current session tab: approval and mode apply next turn, while sandbox/auto-approve need a new conversation (the UI warns when the live process has drifted).

**Subagent model checkboxes**: DSH → AGY exposes AGY models as checkboxes, and the `subagent_antigravity` tool only accepts checked models. AGY → DSH exposes DSH provider/model routes as grouped checkboxes; only checked routes become bridge roles. Both apply to newly started conversations/delegations, and saved-but-offline models stay visible instead of being silently dropped.

To change startup mode or MCP tools for a draft, select an Antigravity model in a conversation that has not started its first turn. Saving a mode records a startup preference, not confirmation from AGY. A draft cannot grant tools or writes outside the active profile's policy.

## Key Features

- **Native Timeline Cards (No Thinking Dump)**: Persists intermediate steps via DSH Session Format v4 `appendPluginRecord` (`plugin:antigravity/tool-call`, `plugin:antigravity/plan`, `plugin:antigravity/subagent`, `plugin:antigravity/command`), syncs ACP `plan` updates to native `todo/write` (`TodoPanel`), renders native Web Client cards (collapsible tool cards with diffs & locations, plan progress bar, subagent & command cards), and keeps `reasoning-delta` strictly for `agent_thought_chunk`.
- **Lossless Mid-Turn Steer & Soft Cancel**: Intercepts human steers on `agent/inbox/inserted`, bypass-consumes the inbox entry, appends `user/message` (`surfaceOp: 'append'`), tracks durable `forwardedMessageIds` (eliminating `ACP_DUPLICATE_PROMPT` false positives), merges concurrent Prompt A + Prompt B into a single DSH `stream()`, and uses soft `session/cancel` without killing the live ACP subprocess.
- **Full ACP Native Capabilities**: Supports `session/set_mode` (`default` / `accept-edits` / `plan`), real-time `usage_update` + `_meta.antigravity.tier` context window, `session_info_update` title sync, `elicitation/create` → `ctx.userQuestions`, collision-safe native slash command passthrough (`/agy-compact`, `/agy-plan`, `/agy-mode`, non-colliding commands) with silent `/compact` receipt synthesis, `session/fork`, `session/list`, `session/load`, `additionalDirectories`, and `embeddedContext`.
- **Bidirectional Subagent Architecture**:
  - **DSH → Antigravity**: Registers `antigravity` (plus companion mode) on `ctx.subagents.registerProvider` supporting both `one-shot` and `continuable` modes.
  - **Antigravity → DSH**: Upgraded loopback HTTP MCP bridge supporting multi-role DSH subagent routes (`subagentRoleRoutes`), returning pure structured JSON only.
- **Pre-Session Prompt Append & Read-Only-by-Default MCP Gateway**:
  - Extracts non-tool persona/instructions and `@changfenhuang/dsh-genui` fence syntax via `ctx.agentPresets.presetForSession` + `ctx.systemPrompt.assemble`, strictly writing to `_meta.antigravity.systemPrompt.append` (with UI preview).
  - Pre-session selectable loopback MCP Gateway defaults to `@restregular/dsh-memory` read-only tools (`memory_search`, `memory_get`, `memory_list`, `memory_scopes`), keeps all privacy write operations (`memory_save`, `memory_forget`, etc.) **OFF by default** and gated by explicit opt-in + DSH approval confirmation, supports optional read-only domain tools (e.g. `dsh-finance-tools`), and strictly excludes `dsh-context`, DSH built-in tools (`bash`/`fs`/`edit`/`todo`/`plan`), and other LLM providers.

## Compliance Guarantees (Antigravity Supplemental Terms §6)

1. Invokes only the unmodified official `agy acp` binary.
2. Never extracts, caches, proxies, or pools Antigravity OAuth tokens.
3. Never overrides the system prompt or strips `agy` native tools (`_meta.antigravity.systemPrompt.append` is strictly append-only).
4. Privacy-sensitive MCP bridges default to read-only; write tools are disabled by default and require explicit enablement plus per-call DSH human approval.

## Migrating from `antigravity-native` (P5)

- Package name changes from `dsh-antigravity-native` to `@altairpaca/dsh-antigravity`.
- Unified Provider ID changes from `antigravity-native` to `antigravity` (both LLM Provider and Subagent Provider).
- Existing `antigravity-native` sessions remain readable in DSH history; start new sessions under provider `antigravity` after replacing the plugin entry in your DSH profile `cordis.yml`.
