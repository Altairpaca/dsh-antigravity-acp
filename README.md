# `@altairpaca/dsh-antigravity`

Independent, full-featured Antigravity ACP plugin for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness), built for `agy acp 1.5.25+` and DSH `0.2.2-rc.5+`.

> **Independent Evolution & Attribution**
> This repository evolves independently from [`vaspike/dsh-antigravity-native`](https://github.com/vaspike/dsh-antigravity-native) (MIT). Original MIT copyright notices are preserved in [LICENSE](./LICENSE).

## Web settings and recovery

Open **Antigravity ACP** in Settings for Connection & models, Current session, Subagents, and Advanced & diagnostics. The catalog shows its source and refresh time. If the plugin cannot confirm a reasoning level, AGY uses its own default. Unverified historical entries are informational only; the plugin never silently routes a prompt to another model or provider. Refresh also tells the DSH picker to reload its catalog.

To change startup mode or MCP tools, first select an Antigravity model in a conversation that has not started its first turn. Saving a mode records a startup preference, not confirmation from AGY. A draft cannot grant tools or writes outside the active profile's policy. Advanced profile settings use DSH's own plugin configuration form and do not edit the current draft's choices.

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
