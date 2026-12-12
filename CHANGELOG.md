# Changelog

All notable changes to `@altairpaca/dsh-antigravity` are documented in this file.

This project evolved independently from `vaspike/dsh-antigravity-native` (MIT).

## 0.6.0 (2026-12-12)

### Changed
- **DSH 0.3.0 support.** The plugin now targets DSH `0.3.0-rc.1` and the `0.3.x` line (Node.js `>=24.22.3` or `26.13.1+`); DSH `0.2.x` is no longer supported. Every DSH runtime package (`@deepseek-ai/dsh-*`, Cordis `~4.2.0`) is a peer dependency, so one copy is resolved from the Host installation instead of a plugin-local duplicate.
- **Session and plugin records.** DSH 0.3.0 moved the `Session` class and `appendPluginRecord`/`pluginRecordOf` into `@deepseek-ai/dsh-session-store` and split Session data into `@deepseek-ai/dsh-session-data`; the plugin follows that layout and never raw-appends a `plugin:` record into a durable log (0.3.0 drops the `ignorable` marker there, which would corrupt the Session on reopen).
- **Model catalogue and model-change announcements** follow the 0.3.0 adapter registration contract (`replace()` + `llm/models-updated`), and the subagent provider declares `continuable` instead of implementing the removed `prepareContinuable()`.
- **MCP gateway** lists tools with `ctx.tools.getAll()` (0.3.0 removed `definitions()`), passes parsed call arguments, and keeps the same read-only defaults and write approval gate.
- **Attachments** use the 0.3.0 durable references (`ImageAttachmentRef`/`FileAttachmentRef`), `readImageRequest` with `maxImageBytes`/`imageTargetBytes`, and `readFileStream` instead of the removed `readText`/`readImage(id)`.
- **Model-family guard** reads `session/event` as `(session, event)` again, so its silent restore-on-switch path runs instead of only failing at the next step.
- **Settings routes** treat an unreadable turn boundary (`SESSION_STATE_UNREGISTERED`) as "not blank" instead of returning 500.
- Theme variables in the plugin UI now use the 0.3.0 `--dsw-alias-*` design tokens.

### Removed
- **0.2.2-rc.5 Chat compatibility build** (`compat/`). DSH 0.3.0 removes the per-block placement hook the patch targeted, so the patch is no longer built, shipped, or referenced. ACP tool rows now render as their own rows in the surrounding step.
- Dead view-node fields (`beforeAssistantBlock`, `observedToolActivity`) that only the retired patch consumed.

## 0.5.0 (2026-12-12)

### Added
- **Official CLI lifecycle (`cli-platform`, `cli-install`, `cli-probe`, `cli-login`, `cli-manager`)**: the Settings Connection tab can now install or update `agy` from Google's own release manifest with a verified `sha512` and an atomic replace, and run the CLI's official sign-in flow from DSH. The Host shows the URL `agy login --no-browser` prints, opens it in the user's browser, pipes the pasted authorization code back to that same child, and confirms the session with `agy login --status`. No OAuth token is read, written, or forwarded, and no non-official install channel is used.
- CLI card in **Settings → Antigravity ACP → Connection**: binary path/version, latest published version, install/update progress, sign-in state, sign-in URL + code submission, cancel, and a compliance note.

## 0.4.0 (2026-12-12)

### Added
- **AGY-true Context Meter (`context-meter`, `context-reading`)**: Antigravity conversations report the occupancy AGY itself reports, clamped to AGY's window, instead of DSH's own estimate. Its parts — conversation, tools, system prompt, and AGY's built-in context (system prompt, built-in tool schemas, and the file/command traffic that only lives on AGY's side) — always sum to that total. DSH's native meter yields to it for these conversations only, and `request/context` keeps its window so other statistics stay correct.
- **Native Step List (`update_steps`)**: AGY's `update_steps` tool calls and ACP `plan` updates drive DSH's native steps/todo list. Duplicate titles are disambiguated rather than dropped, every change replaces the whole list, and an empty list clears it. No second plan card is drawn in the transcript.
- **Live Quota & Catalogue Freshness (`refresh-triggers`)**: Entering or switching an Antigravity conversation, switching models, and settling a turn refresh the Host's cached model catalogue and quota. The sidebar quota card re-reads that cache every few seconds and immediately when a hidden tab becomes visible.
- **AGY Question Bridge (`elicitation`)**: AGY's `ask_question` round trip is bridged to DSH user questions — the ACP form schema is planned back into real questions, answers are mapped into the exact ACP `content`, lossy mappings are reported, and the optional `debugElicitation` diagnostics switch logs the whole round trip.

### Changed
- The opened quota panel shares one three-row window unit (label + value, a full-width bar, then the reset stamp); the sidebar card keeps its original compact two-column layout.
- The panel no longer starts an `agy` probe every 60 seconds: readouts poll the Host cache, while probes run on explicit actions, conversation entry, model switches, and finished turns.

### Fixed
- **Context Pressure Overshoot (`event-mapper`)**: Usage samples AGY reports above its own window are clamped, so the meter can no longer show more than 100% or a six-digit token count against a smaller window.
- **Model Catalogue Propagation (`adapter`)**: Background catalogue refreshes now reach DSH's model picker, so a newly released model appears without waiting for the 10-minute reuse window; a refresh never resets the conversation's current selection.
- **Quota Card Drift (`quota-panel`)**: The sidebar card and the Host cache no longer drift apart between page reloads.

## 0.3.0 (2026-12-08)

### Added
- **Native DSH Subagents & Team Tasks MCP (`team-mcp`)**: Antigravity runs as a continuable DSH subagent via the native `subagent` tool (`provider: "antigravity"`), with an optional `Team Tasks MCP` bridge (`off` / `read-only` / `collaborate`) supporting loopback HTTP or stdio transport, revision CAS, and DSH human approval.
- **Usage Quota Card & API (`usage-quota`)**: Fetches Antigravity plan quota status and displays it in **Settings → Antigravity ACP**.
- **Inline Native Chat Timeline & Compatibility Build (`compat/`)**: Interleaves reasoning, assistant text, and ACP tool calls in first-observed order using DSH Session Format v4 snapshot records, native-style tool receipts (Bash, TypeScript `run_code`, MCP), and an optional `compat/` build for `@deepseek-ai/dsh-client-ui-chat` (`0.2.2-rc.5`).
- **Model Catalog `thought_level` Discovery**: Probes `thought_level` capabilities across advertised models on an isolated ACP session without hardcoding model tiers, and preserves cached model rosters across transient refresh failures.
- **DSH Preset Adaptation**: Adapts DSH preset instructions and `dsh-doc` skill catalogs cleanly into append-only `_meta.antigravity.systemPrompt.append` without overriding system prompts or stripping native `agy` tools.

### Fixed
- **HMR Storage Domain Reuse (`binding-store`)**: Closes stale `antigravity` storage domain handles when `already-open` is hit during plugin hot reload, and awaits `adapter.dispose()` + store close in the effect disposer.
- **Session Reopen & Steer Handoff (`steer-router`, `timeline-definitions`)**: Prevents blank conversations on cold reopen when a tool completion arrives before a start record, and preserves queued DSH steers when an ACP turn finishes before forwarding.

## 0.2.0 (2026-12-07)

### Added
- Independent `@altairpaca/dsh-antigravity` package identity (`antigravity` provider), bilingual documentation (`README.md`, `README.zh.md`), and five-section **Antigravity ACP** web settings UI.
- DSH permission preset sync (`danger-full-access`, `workspace-write`, `read-only`), per-conversation overrides, and explicit manual auto-approve confirmation.
- Pre-session prompt append preview and read-only-by-default loopback MCP Gateway (`@restregular/dsh-memory` read-only tools enabled by default; memory writes gated by explicit opt-in and DSH approval).
- Reverse AGY → DSH role bridge (`subagentRoleRoutes`) and durable mid-turn steer forwarding (`forwardedMessageIds`).
