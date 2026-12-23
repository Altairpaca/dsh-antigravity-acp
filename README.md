# `@altairpaca/dsh-antigravity`

Independent Antigravity ACP integration for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness), targeting `agy acp 1.5.25+` and DSH `0.3.0-rc.1+` (the 0.3.x and 0.4.x lines).

> **Independent Evolution & Attribution**
> This repository evolves independently from [`vaspike/dsh-antigravity-native`](https://github.com/vaspike/dsh-antigravity-native) (MIT). Original MIT copyright notices are preserved in [LICENSE](./LICENSE).

## Install

Requirements: DSH `0.3.0-rc.1+` (0.3.x and 0.4.x; tested against `0.3.0-rc.5` and `0.4.0-alpha.1`; `0.4.0` stable is covered by the compatibility manifest but was not yet published for runtime testing), Node.js `>=24.22.3` (or `26.13.1+`), and the official Antigravity CLI (`agy`, `1.5.25+` recommended; tested against `1.6.0`). DSH 0.2.x is no longer supported; use plugin 0.5.0 for that line. The CLI can be installed/updated and signed in from the plugin's settings (see below), or you can install and sign in yourself first.

```sh
# DSH Web
dsh plugin --profile web add @altairpaca/dsh-antigravity

# DSH Desktop
dsh plugin --profile desktop add @altairpaca/dsh-antigravity
```

After installing, check **Settings → Antigravity ACP** for the connection and model catalog, then pick an Antigravity model in a **new conversation**. The package is configured to include built artifacts; when working from a source checkout, run `npm install && npm run build` before loading it.

## CLI install, update, and sign-in (official channel)

The **Antigravity CLI** card at the top of **Settings → Antigravity ACP → Connection** owns the `agy` lifecycle and is strictly a wrapper around the official CLI:

- **Install / update**: reads Google's official release manifest (the same updater service behind `https://antigravity.google/cli/install.sh`), verifies the payload's `sha512`, stages it, and atomically replaces the current executable. A failure never damages the working binary. It does not pipe a remote shell script into bash and does not use third-party mirrors. The target is the file `binaryPath` actually resolves to; when the CLI is missing it defaults to `~/.local/bin/agy` (`%LOCALAPPDATA%\agy\bin\agy.exe` on Windows).
- **Sign-in**: runs the official `agy login --no-browser`, shows the sign-in URL the CLI itself printed, lets your browser complete Google's page, then writes the authorization code (or the full callback URL) you paste back into that same CLI child. Sign-in is confirmed with `agy login --status`.
- **Compliance boundary**: the plugin never reads, stores, or forwards OAuth tokens or credential files, and never calls OAuth endpoints. The link and code stay inside the official CLI's own flow.
- After an install/update or a fresh sign-in the model catalog refreshes automatically; running AGY conversations keep their process and the new binary applies from the next conversation.


## Web settings and when they apply

**Antigravity ACP** in Settings has five sections: Connection & models, Defaults, Current session, Subagents, and Advanced & diagnostics. Profile settings can be edited without selecting an Antigravity model in the current conversation. DSH’s native subagent model allowlist is managed separately.

Each field states its real effect boundary:

- **Next AGY conversation**: process/launch flags, startup mode, extra directories, MCP gateway, prompt append, sandbox and auto-approve. Saving never kills a running conversation; it keeps its current flags until it ends naturally.
- **Next turn**: tool-progress display, timeouts, context window, session pool, DSH agent-message forwarding, and the current conversation's ACP mode override.
- **Next directory refresh**: model-discovery workspace.

**Permission sync**: by default AGY follows the conversation's DSH permission preset — `danger-full-access` turns the AGY sandbox off and treats `approval never` as allow; `workspace-write` keeps the sandbox on; `read-only` starts in ACP `plan` mode. With `approval ask`, every ACP tool request goes through DSH approval. You can switch to a manual override, or apply a per-conversation override from the Current session tab: approval and mode apply next turn, while sandbox/auto-approve need a new conversation (the UI warns when the live process has drifted).

**Optional AGY → DSH role bridge**: In **Antigravity ACP → Subagents → DSH routes AGY may call**, select the DSH provider/model routes that AGY can delegate to. Route selections and explicit role mappings (`subagentRoleRoutes`) apply to the next AGY conversation. This is the reverse direction, not a way for DSH to start Antigravity teammates.

To change startup mode or MCP tools for a draft, select an Antigravity model in a conversation that has not started its first turn. Saving a mode records a startup preference, not confirmation from AGY. A draft cannot grant tools or writes outside the active profile's policy.

## Native Antigravity subagents and Team tasks

DSH delegates to Antigravity through its native `subagent` tool, using `antigravity` as the model provider. The plugin does not register a separate `subagent_antigravity` tool or an Antigravity-specific subagent backend. DSH creates and manages the continuable child; the plugin connects its model turns to the official `agy acp` runtime.

Team Tasks MCP is optional. It gives an Antigravity teammate access to the root session’s native DSH board under the teammate’s own identity. Keep the brief, dependencies, ownership, and progress on that board rather than copying them into each delegation prompt.

### Set up and delegate

1. In DSH’s **Plugins → Subagent → Model selection**, turn on **Allow agents to choose models for Subagents** and allow the intended `antigravity` provider/model route. DSH records this allowlist when a root session is created, so start a new root session after saving it.
2. For shared board access, set **Settings → Antigravity ACP → Subagents → Team Tasks MCP** to **Off** (`off`, the default), **Read only** (`read-only`, list and get), or **Collaborate** (`collaborate`, read plus the limited actions below). Installing in the Web profile does not enable Team writes; explicitly choose **Collaborate** if you need them. A new or reconnected ACP connection registers tools and picks up expanded access. Lowering permissions on an existing connection is enforced on its next tool call, even if AGY still lists the tool.
3. In the root session’s model and reasoning menu, turn on **Use Agent Teams**. Create a small, ready task on the root’s Team board with its brief, scope, and acceptance criteria. Use DSH’s native `subagent` with `provider: "antigravity"` and `model` set to the allowed model ID. Root Antigravity conversations and other conversations that are not DSH teammates do not receive the board tools.
4. For the first delegation prompt, send only the task ID (replace it with the ID from your board):

   ```text
   task-1
   ```

   The teammate can use `team_task_get` to read the brief and act according to the current owner and revision. If the lead already assigned it the task, it should not claim it again.

### Background work, messages, and results

`subagent` returns the teammate’s name after DSH accepts the delegation, without waiting for the answer. DSH tracks it in the native subagent tree and delivers the usual completion notice to the calling agent if it is still online, normally including the final answer. A completion notice or a Team status change does not itself become an AGY prompt. Board changes do not wake idle teammates or end their waits.

Use DSH’s existing `send_message` to give a running teammate new instructions or ask an idle teammate to continue. **Forward DSH agent/team messages** is on by default under **Antigravity ACP → Subagents**. An explicit Off setting prevents these messages from being forwarded to AGY. The Team MCP bridge adds no messaging tools.

### Tools and permission boundaries

The Team bridge uses loopback HTTP directly if the official `agy acp` advertises HTTP MCP support, and standard stdio otherwise. Both transports use the same board and permission checks.

- `team_task_list` lists tasks on the root’s shared board; `team_task_get` reads one task by `task_id`, including its current revision.
- In **Collaborate** there is also `team_task_create` (a new unowned pending task, with `blocked_by` for ordering and `write_scopes` for the intended files) and `team_task_update`, whose `action` covers `claim`, `release`, `edit`, `set_dependencies`, `complete`, `reopen` and `delete`. Every change to an existing task requires `task_id` and the current `expected_revision`. If the revision is stale, read the task again and recheck ownership and status before retrying.
- `team_member_list` and `team_message_send` are the only conversation channel between the two roles: DSH’s own `send_message` is a Host tool and an ACP session cannot call it. Without this channel a teammate can only change task state, which the Lead never notices unless it happens to read the board, so collaboration degrades into polling. A running member receives a message at its next step; an inactive one starts a new turn.
- **The Lead gets the board too**, with one extra `action`: `reassign` (pass `owner` to assign, omit it to unassign). The reason is that DSH never hands its tool schemas to an ACP session (the adapter does not read `options.tools`), so an AGY Lead cannot reach the native `team_task_*` tools either. This MCP route is therefore the only entry point for both roles, not a second path. The teammate surface omits `reassign` so it is never advertised an action it can only fail.
- Team must be enabled in the root, and the caller must be a real DSH Antigravity teammate. Writes remain subject to DSH permissions and approval; task ownership and write-scope hints do not grant filesystem access.
- A session’s `_meta.antigravity.systemPrompt.append` carries a **role-aware** Team section that describes only the tools this bridge actually exposes, and the MCP `initialize` instructions state the role’s first step. DSH’s own `team:policy` section is not forwarded: it is written for `subagent`, `wait_agent` and `list_agents`, none of which exist in an ACP session.
- A settling teammate produces a `subagent-settled` notice, a different source kind from `agent-message`. With **Forward DSH team/subagent messages** on, both reach AGY as user prompts, so a teammate’s result does not sit unread on the DSH side.

### Acceptance checklist

- With **Team Tasks MCP → Off**, dispatch an Antigravity teammate through native `subagent` and check that DSH shows it in the normal subagent tree. Confirm there is no separate Antigravity delegation tool.
- In **Collaborate**, delegate a harmless unowned task using only its ID. Check that the teammate reads it, then uses current revisions to claim, edit, and complete it. Confirm that the same task shows the teammate as owner and `completed` on the lead’s board. For a task already assigned by the lead, check that no claim is needed.
- Have the teammate split out a child task with `team_task_create` and `blocked_by`. Check that it lands on the same board and cannot be claimed before its dependency completes. Then walk `release`, `reopen` and `delete` and check that status and revision advance the way DSH defines them.
- Check that the Team guidance in a teammate’s session names only the tools it actually has (no `subagent`, `wait_agent`, or `list_agents`), and that **Read only** guidance does not advertise `team_task_create`.
- Check that a stale revision, a blocked or already owned claim, and a write to another teammate’s task are refused without changing the board.
- In **Read only**, check that list/get work but writes do not. In **Off**, check that a fresh connection exposes no Team tools. Downgrade an open connection and check that the next disallowed call is denied; turn off Team in the root and check that board access is denied.
- With Team on, change a task while the teammate is idle. Check that the board change alone does not start a turn. Try `send_message` while the teammate is idle and again while it is working. Check that the same DSH teammate receives each follow-up and DSH reports completion to the caller.
- Delegate a task that finishes on its own and check that the `subagent-settled` notice reaches AGY’s next turn with the `[DSH subagent finished]` prefix. Turn **Forward DSH team/subagent messages** off and check that the same notice no longer arrives.

## Key Features

- **Native-style tool timeline**: Chat shows compact ACP tool rows in first-observed order. Progress and results update the same row. Expand it to see reported commands, code, MCP input/output, or file diffs. DSH does not rerun these tools.
- **Inline agent loop**: The main conversation interleaves reasoning, messages, and ACP tool rows in observed order. Progress and results update the same row without a second activity view. DSH 0.3.0 removed the per-block placement hook the 0.2.x compatibility build patched, so a tool row that lands mid-reply is shown as its own row in the surrounding step instead of inside the assistant block.
- **Provider-true context meter**: In Antigravity conversations the composer's context meter reports the occupancy AGY itself reports, clamped to AGY's window, instead of DSH's own estimate. Its parts — conversation, tools, system prompt, and AGY's built-in context — always add up to that total, and DSH's native meter yields to it for these conversations only.
- **Native step list**: AGY's `update_steps` tool calls and ACP plan updates drive DSH's native steps/todo list directly. No second plan card is drawn in the transcript, so a plan is never rendered twice.
- **Live quota and model catalogue**: Entering or switching an Antigravity conversation, switching models, and finishing a turn refresh the Host's cached catalogue and quota. The sidebar quota card re-reads that cache every few seconds (hidden tabs are skipped) instead of waiting for a page reload.
- **Steering and soft cancel**: Send human guidance during a turn or cancel through ACP without stopping the subprocess.
- **ACP session features**: Use mode changes, usage and title updates, native questions (AGY's `ask_question` is answered through DSH's own question card), session fork/list/load, additional directories, embedded context, and supported slash commands such as `/agy-compact`.
- **Native DSH delegation**: Run Antigravity as a continuable DSH subagent through the native model allowlist, with optional access to the existing Team board.
- **Optional reverse delegation**: Give AGY selected DSH routes through the separate AGY → DSH role bridge.
- **Pre-Session Prompt Append & Read-Only-by-Default MCP Gateway**:
  - Extracts non-tool persona/instructions and `@changfenhuang/dsh-genui` fence syntax via `ctx.agentPresets.presetForSession` + `ctx.systemPrompt.assemble`, strictly writing to `_meta.antigravity.systemPrompt.append` (with UI preview).
  - Pre-session selectable loopback MCP Gateway defaults to `@restregular/dsh-memory` read-only tools (`memory_search`, `memory_get`, `memory_list`, `memory_scopes`), keeps all privacy write operations (`memory_save`, `memory_forget`, etc.) **OFF by default** and gated by explicit opt-in + DSH approval confirmation, supports optional read-only domain tools (e.g. `dsh-finance-tools`), and strictly excludes `dsh-context`, DSH built-in tools (`bash`/`fs`/`edit`/`todo`/`plan`), and other LLM providers.

## Integration boundaries (Antigravity Supplemental Terms §6)

1. Invokes only the unmodified official `agy acp` binary.
2. Never extracts, caches, proxies, or pools Antigravity OAuth tokens.
3. Never overrides the system prompt or strips `agy` native tools (`_meta.antigravity.systemPrompt.append` is strictly append-only).
4. The memory MCP gateway defaults to read-only; memory writes require explicit enablement and DSH human approval. The separate Team task bridge defaults to Off.

## Migrating from an earlier plugin build

- **DSH `0.3.0-rc.4` session-title admission.** Conversations titled by an earlier plugin build can fail to open with `SessionFormatError: session/title messageSeqs must be empty exactly for a user title`. Plugin 0.7.0 writes valid provider titles. Repair existing local sessions with `node scripts/repair-session-titles.mjs` (dry run) then `node scripts/repair-session-titles.mjs --apply`; originals are backed up under `/tmp` before the atomic rewrite. Pass `--root <dir>` for a non-default DSH home.
- If moving from `dsh-antigravity-native`, the package is now `@altairpaca/dsh-antigravity` and the model provider ID is `antigravity`. Earlier `antigravity-native` sessions remain readable in DSH history; use `antigravity` for new sessions.
- `subagentModels`, `subagentProviderEnabled` and `subagentDefaultMode` were removed from the plugin config. Delegation to Antigravity runs through DSH’s native `subagent` tool and its own **Subagent → Model selection** allowlist, so these keys no longer exist; an old profile that still carries them loads fine because the schema ignores unknown keys, but nothing reads them. The separate AGY → DSH role bridge is still available.
