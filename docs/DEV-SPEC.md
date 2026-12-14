# Dev spec — Antigravity ACP settings / permission / subagent models

Status: implementation contract for `feat/all-acp-surface-dev` (do not redesign
without updating this file).

## User requirements being implemented

1. Every ACP-related profile setting must be visible and editable in Settings,
   not silently hard-coded (mode, sandbox, auto-approve, approval policy,
   prompt append, MCP gateway, additional directories, timeouts, context
   window, prompt cap, session pool, title, tool updates, subagent routes…).
2. Settings must NOT depend on whether the current conversation selected an
   Antigravity model. Each field shows its REAL effect boundary:
   - `下个 AGY 对话生效` (`next-conversation`) — sampled when a new AGY
     conversation/process/bridge starts; running conversations are not
     interrupted and keep the old value.
   - `下轮对话生效` (`next-turn`) — copied to live sessions / read per turn;
     the next turn of a running conversation sees it.
   - `下次刷新目录生效` (`catalog`) — sampled by the next model discovery.
3. Permission: follow the DSH conversation permission by default, or override it
   for an Antigravity conversation. At minimum the two must stay in sync and the
   UI must show the mapping and any drift.
4. Subagents: model exposure is a checkbox list (not a free-text/dropdown), and
   changes apply to newly started conversations/delegations.

## Host contract (already implemented on `feat/all-acp-surface-dev`)

### Config fields (`src/host/config.ts`, metadata in `src/shared/config-meta.ts`)

All fields are editable through `configForms.get('antigravity')`.

| field | kind | effect | meaning |
| --- | --- | --- | --- |
| binaryPath | text | next-conversation | `agy` executable |
| discoveryWorkspace | text | catalog | model discovery cwd |
| defaultMode | mode | next-conversation | ACP mode for new AGY conversations |
| permissionFollowDsh | checkbox | next-conversation | follow DSH permission preset |
| sandbox | checkbox | next-conversation | ignored when following DSH; manual override |
| autoApproveTools | checkbox | next-conversation | ignored when following DSH; manual override |
| permissionOverrideApproval | text (`dsh`/`allow`/`deny`) | next-turn | ACP permission answer in manual mode |
| additionalDirectories | string-list | next-conversation | `_meta.antigravity.additionalDirectories` |
| enablePromptAppend | checkbox | next-conversation | append DSH instructions |
| enableMcpGateway | checkbox | next-conversation | MCP gateway |
| mcpGatewayAllowWrite | checkbox | next-conversation | allow write tools in gateway |
| mcpGatewayAllowedPlugins | string-list | next-conversation | plugin allowlist |
| bridgeAllowedRoutes | route-list (checkbox list of DSH provider/model) | next-conversation | models AGY may call through the DSH bridge |
| subagentRoute | text | next-conversation | legacy default bridge route (advanced) |
| subagentRoleRoutes | role-map | next-conversation | explicit role→route map (advanced) |
| requestTimeoutMs | number | next-conversation | ACP process/discovery timeout |
| stopGraceMs | number | next-conversation | subprocess stop grace |
| contextWindow | number | next-conversation | advertised context window |
| maxPromptBytes | number | next-turn | prompt size cap |
| sessionIdleTtlMs | number | next-turn | idle ACP session TTL |
| maxCachedSessions | number | next-turn | live ACP session LRU cap |
| allowNonLocalhost | checkbox | next-conversation | allow non-loopback deployment |
| generateTitle | checkbox | next-turn | model-generated titles (per utility call) |
| showToolUpdates | checkbox | next-turn | compact tool/plan progress |
| forwardAgentMessages | checkbox | next-turn | forward DSH agent/team messages as user prompts (opt-in) |

### Permission semantics

`EffectivePermission` = `{ source: 'dsh' | 'manual', sandbox, autoApproveTools, approval: 'dsh'|'allow'|'deny', mode, reasons[] }`.

Follow-DSH mapping:

- `danger-full-access` → agy sandbox off; approval `never` → `allow`.
- `workspace-write` → agy sandbox on; approval `never` → `deny`.
- `read-only` → agy sandbox on, ACP mode `plan`; approval `never` → `deny`.
- approval `ask` → forward each ACP request to DSH's approval service.
- DSH service unavailable → fall back to manual profile settings (reason
  `dsh:unavailable→manual`).

Manual mode uses `sandbox` + `autoApproveTools` + `permissionOverrideApproval`.

Per-conversation override (`SessionPermissionOverride` = `{sandbox?, autoApproveTools?, approval?, mode?}`)
is stored in memory by the adapter and merges over the resolved plan.

### HTTP endpoints (owner-authenticated, under `/plugins/antigravity`)

`GET /permission?sessionId=...` and `POST /permission` `{sessionId, override}`:

```json
{
  "sessionId": "…",
  "dsh": { "available": true, "preset": "danger-full-access", "sandbox": "danger-full-access", "approval": "never" },
  "effective": { "source": "dsh", "sandbox": false, "autoApproveTools": false, "approval": "allow", "mode": "default", "reasons": ["dsh:danger-full-access", "approval:never→allow"] },
  "live": { "sandbox": false, "autoApproveTools": false },
  "override": null,
  "stale": false,
  "running": true
}
```

`POST /permission` returns the same shape; `override: null` clears it.
`sandbox`/`autoApproveTools` on the live process are fixed at launch; a `stale`
flag means a new conversation is required for those two. `approval`/`mode`
override applies to the next turn.

`GET /models`:

```json
{
  "agy": [{ "id": "gemini-3-pro", "name": "Gemini 3 Pro" }],
  "dsh": [{ "provider": "deepseek", "name": "DeepSeek", "models": [{ "id": "deepseek-chat", "name": "DeepSeek Chat" }] }]
}
```

### Subagent tools / bridges

- DSH → AGY: DSH's native `subagent` tool with provider `antigravity`. The plugin
  registers no delegation tool of its own; the model allowlist is DSH's
  Subagent → Model selection setting.
- AGY → DSH: MCP bridge routes are built from `bridgeAllowedRoutes` (each
  `provider/model[@effort]`); the first is role `default`, the rest get stable
  role names. `subagentRoute`/`subagentRoleRoutes` remain advanced overrides.
- Team board: `dsh-team-tasks` MCP over loopback HTTP (stdio relay when AGY does
  not advertise HTTP MCP). Both the Lead and a teammate get it, because an ACP
  session never receives DSH's tool schemas. Teammate surface: list/get/create/
  update(7 actions)/member list/message send; the Lead additionally gets
  `reassign`. Guidance is role-aware in `_meta.antigravity.systemPrompt.append`
  and in the MCP `initialize` instructions.

## Client UI requirements

Tabs (keep the DSH settings look; Chinese + English via `locale/*.json`):

1. `connection` — CLI path, discovery workspace, catalog status/refresh/CLI
   version/default model. No session dependency.
2. `defaults` — every `defaults`-group field, each with an effect badge
   (`下个 AGY 对话生效`). A permission card explains "follow DSH" vs override and
   shows the current DSH preset when a conversation is available. The
   sandbox/auto-approve checkboxes are visibly disabled (with hint) while
   `permissionFollowDsh` is on. Include the manual approval selector.
3. `currentSession` — live state only: if the main conversation is Antigravity,
   show mode requested/applied, live permission mapping (`/permission`), any
   drift warning, per-conversation override controls (POST `/permission`), MCP
   draft tools and prompt preview. If it is not Antigravity, show a short
   explanation — but never gate the global settings on this.
4. `subagents` — Team board mode (`teamMcpMode`) and AGY→DSH
   `bridgeAllowedRoutes` as CHECKBOXES grouped by provider from `/models.dsh`.
   Each group explains "下次 AGY 对话/子代理派发生效". Advanced: legacy
   `subagentRoute` and role map.
5. `advanced` — numbers, pooling, non-localhost, title, tool updates,
   diagnostics (redacted error code).

Interaction rules:

- Global draft/save stays revision-fenced via `configForms`; a successful save
  requires the Host `mutate` receipt and must read back.
- Checkbox lists must not drop stored-but-offline entries: keep unknown saved
  ids visible (disabled or marked `未在当前目录`) so saving does not silently
  delete them.
- Every editable field shows its effect badge; a short legend explains the
  three boundaries.
- No setting may require selecting AGY in the current conversation.
- Preserve `data-agy-settings`, tablist, and the existing accessibility
  (aria-selected/tabIndex, keyboard arrows).
- Strings live in `locale/zh.json` + `locale/en.json`; `ui-copy.ts` types must
  compile (`TextKey`).

## Verification

```
npx tsc --noEmit
npm run build
node --test tests/p1-settings.test.ts tests/p4-passthrough.test.ts
```

Client tests run against built `lib/client.js` in jsdom. Real Web verification
uses an isolated profile; do not restart or repoint the user's running profile.

## Official CLI lifecycle (install / update / sign-in)

Goal: a machine that has never installed Antigravity can obtain and sign in to
the official `agy` CLI from **Settings → Antigravity ACP → Connection**, without
leaving DSH and without the plugin ever handling OAuth material.

### Compliance boundary (do not widen)

- Only the unmodified official binary is executed: `agy --version`,
  `agy login --status`, `agy login --no-browser`.
- Never read or write `~/.gemini/antigravity-cli/antigravity-oauth-token`, the
  OS keyring, or any OAuth endpoint; never extract, refresh, or forward a token.
- Sign-in uses the CLI's own documented non-browser flow: the Host shows the URL
  the CLI printed, the user's browser completes Google's page, the user pastes
  the authorization code (or full callback URL) back, the Host writes it to the
  same child's stdin, and then confirms the session with `agy login --status`.
- Install/update reads the same release endpoint as the official
  `https://antigravity.google/cli/install.sh`
  (`https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/<platform>.json`),
  verifies the manifest `sha512`, stages the payload, and atomically renames it
  into place. No `curl | bash`, no third-party mirror.

### Host modules

| module | responsibility |
| --- | --- |
| `cli-platform.ts` | official platform key, manifest URL, default/actual install target, version compare |
| `cli-install.ts` | manifest fetch/validate, streamed download + sha512, `.tar.gz` member extract (`.exe` direct copy), atomic install |
| `cli-probe.ts` | bounded `--version` / `login --status` capture and parsing |
| `cli-login.ts` | one sign-in flow (`idle → starting → waiting-code → submitting → verifying → succeeded/failed/cancelled`) |
| `cli-manager.ts` | status caching, single install job, login actions; wired in `index.ts` and disposed with the fiber |

### HTTP endpoints (owner-authenticated, under `/plugins/antigravity`)

| route | method | body | response |
| --- | --- | --- | --- |
| `/cli-status?fresh=1` | GET | — | `CliStatusPayload` (binary, release, platform, auth, install, login) |
| `/cli-install` | POST | `{}` | `{ install: CliInstallStatus }` |
| `/cli-login-start` | POST | `{}` | `{ login, auth }` |
| `/cli-login-code` | POST | `{ code }` | `{ login, auth }` (409 unless waiting for a code, 400 invalid code) |
| `/cli-login-cancel` | POST | `{}` | `{ login, auth }` |

Cached probes: `--version` / `login --status` for 10 s, release manifest for
5 min (30 s after a failure). One install job and one sign-in flow at a time; a
second concurrent install is `409 CLI_INSTALL_IN_PROGRESS`, a second
`cli-login-start` returns the running flow. Expected failures carry stable
`errorCode`s (`CLI_*` / `LOGIN_*`) in `{ "error": "<CODE>" }`.

### Client surface

The Connection tab shows a CLI card above the quota card: installed version,
latest version, install/update/reinstall button with byte progress, sign-in
status (`agy login --status`), the sign-in URL with an "open in browser" action,
an authorization-code field, cancel, and a compliance note. Polling runs only
while an install or sign-in flow is active.

### Verification

```sh
npx tsc --noEmit
npm run build
node --test tests/cli-install.test.ts tests/cli-login.test.ts tests/cli-http.test.ts
```

Real-channel check (no user files touched): install the official manifest into
a `/tmp` target, run `<target>/agy --version` and `agy login --status`, start a
sign-in flow through `CliLoginFlow` and confirm the extracted URL while leaving
the user's real installation and login untouched.
