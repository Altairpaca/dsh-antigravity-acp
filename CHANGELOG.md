# Changelog

All notable changes to `@altairpaca/dsh-antigravity` are documented in this file.

This project evolved independently from `vaspike/dsh-antigravity-native` (MIT).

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
