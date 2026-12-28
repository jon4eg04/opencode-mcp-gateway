# opencode-mcp-gateway

A local MCP Gateway that exposes explicitly configured local OpenCode v2 sessions over the MCP Streamable HTTP endpoint. The same codebase also provides an optional **Multi-node Hub** (R2) that statically routes one stable MCP connector/tool set to trusted standalone Gateway nodes on separate hosts. It is intentionally narrow: it does not launch OpenCode processes, manage tunnels, elevated services, auto-register nodes, or expose arbitrary shell/proxy access.

```text
Standalone node:
ChatGPT / MCP client
  -> HTTPS endpoint (operator-managed reverse proxy or SSH tunnel)
  -> Gateway /mcp (127.0.0.1)
  -> one existing loopback OpenCode v2 server
  -> explicitly configured local project directories

Multi-node Hub:
ChatGPT / one connector
  -> existing HTTPS endpoint / OAuth (unchanged)
  -> Hub /mcp (127.0.0.1, authenticated)
  -> static route by exact global projectId
     -> loopback node route or restricted SSH reverse forward
        -> Gateway node /mcp (distinct bearer)
        -> local OpenCode v2 + local project controls
```

Both modes are **resource servers**, not authorization servers. They support MCP OAuth 2.1 resource-server validation against an external authorization server (such as Auth0) and a single-operator Bearer mode.

## Documentation

- [Architecture and contracts](docs/architecture.md) — components, OpenCode v2 contract, MCP tool contracts, security design.
- [Deployment and operations](docs/deployment.md) — setup, configuration, instructions refresh, proxy routing, verification and rollback.
- [Status and backlog](docs/status.md) — acceptance summary, known limitations, separate R1.1/R2 backlog.

## Requirements

- Node.js 20+ and pnpm.
- A running OpenCode v2 server compatible with the pinned contract (OpenCode 2.6.7 fixtures are used by the tests).
- An explicitly configured loopback OpenCode base URL and Basic Auth password.
- For external access, an operator-managed HTTPS reverse proxy or tunnel. The Gateway itself binds loopback and does not create tunnels or system services.
- Supported platforms: Windows and Ubuntu/Linux. Automated CI covers Windows and Ubuntu (Node 20 and 26); R2 live acceptance was performed on Windows and a Linux host (no specific Linux distribution/version claimed). macOS and other distributions are out of scope.

## Quick start

```bash
pnpm install
pnpm run build

# 1. Create a protected JSON configuration (random bearer token, placeholders).
pnpm run init -- --config "$HOME/.config/opencode-mcp-gateway/gateway.config.json"

# 2. Edit the protected JSON config: backend URL, projects,
#    readDenyPatterns and either bearer or OAuth auth. See the example below.

# 3. Provide the backend Basic Auth password and probe the backend/config.
export OPENCODE_SERVER_PASSWORD='<backend-basic-auth-password>'
pnpm run doctor -- --config "$HOME/.config/opencode-mcp-gateway/gateway.config.json"

# 4. Start the Gateway (manual foreground process).
pnpm start -- --config "$HOME/.config/opencode-mcp-gateway/gateway.config.json"
```

On Windows PowerShell, use the same commands with PowerShell syntax:

```powershell
pnpm run init -- --config "$env:USERPROFILE\.config\opencode-mcp-gateway\gateway.config.json"
$env:OPENCODE_SERVER_PASSWORD = '<backend-basic-auth-password>'
pnpm run doctor -- --config "$env:USERPROFILE\.config\opencode-mcp-gateway\gateway.config.json"
pnpm start -- --config "$env:USERPROFILE\.config\opencode-mcp-gateway\gateway.config.json"
```

`init` creates a protected configuration file using user-restricted ACLs on Windows and `0600` on POSIX. It never enables a tunnel, exposes a working project implicitly, or requires elevation. Do not put secrets in Git.

## Configuration

A neutral JSON example is in [`gateway.config.example.json`](gateway.config.example.json). The top-level schema is strict:

```json
{
  "server": {
    "host": "127.0.0.1",
    "port": 8787,
    "allowedHosts": ["127.0.0.1", "localhost"]
  },
  "opencode": {
    "baseUrl": "http://127.0.0.1:4096"
  },
  "auth": {
    "mode": "bearer",
    "token": "REPLACE_WITH_RANDOM_TOKEN_OF_AT_LEAST_32_BYTES"
  },
  "projects": [
    {
      "id": "my-project",
      "name": "My Project",
      "directory": "REPLACE_WITH_ABSOLUTE_PROJECT_PATH",
      "allowAllSessions": false,
      "readDenyPatterns": ["secrets/**"]
    }
  ]
}
```

- `server.host` must remain loopback in the normal deployment; `allowedHosts` is the Host-header allowlist. Listener options can also be overridden by CLI flags `--host`, `--port`, `--allowed-host`, `--instructions-file`, `--opencode-url`.
- `opencode.baseUrl` is an explicit loopback `http://` URL without credentials or path. The Gateway uses one existing OpenCode v2 process for all projects. It does not spawn or stop OpenCode.
- `projects[].directory` is an explicit canonical project directory. Every operation checks the session/project location and canonical project path. `readDenyPatterns` extends the built-in sensitive-path policy for Gateway file reads/find/diff/VCS only.
- **Permissions belong to OpenCode.** Gateway does not define, inject, or match its own permission policy: session creation sends no `permissions`, MCP arguments cannot change permissions, and native global/project/agent/session/saved-approval rules are enforced by OpenCode. Gateway lists pending permission/form requests read-only and never approves, rejects, remembers, or replies; handle prompts in the OpenCode UI. Legacy `projects[].permissions` is rejected loudly by `start`/`doctor`; remove it from the config.
- `projects[].allowedSessionIds` is an explicit opt-in for controlling specific existing native sessions that are not Gateway-managed. `projects[].allowAllSessions: true` allows send/abort/model/agent control for all verified sessions of that configured project without listing IDs. Both preserve project membership, provenance, parent/fork restrictions, busy guards and foreign-project isolation. Read-only visibility still does not grant write/control access.
- Native permissions are not an OS sandbox. Allowing `shell` lets the agent run commands with the OpenCode process user's OS rights, not confined to the project directory; Gateway cannot isolate same-user processes or replace OS-level confinement.

### Environment variables

The active environment names are documented in [`.env.example`](.env.example):

- Standalone node required at startup/doctor: `OPENCODE_SERVER_PASSWORD` (Basic Auth password for the external OpenCode backend).
- Standalone node optional: `OPENCODE_SERVER_USERNAME` (default `opencode`), `OPENCODE_GATEWAY_CONFIG`, `OPENCODE_GATEWAY_HOST`, `OPENCODE_GATEWAY_PORT`, `OPENCODE_GATEWAY_ALLOWED_HOSTS`, `OPENCODE_GATEWAY_INSTRUCTIONS_FILE`, `OPENCODE_BASE_URL`, and `OPENCODE_GATEWAY_TOKEN` (bearer mode alternative to `auth.token`).
- Hub optional: `OPENCODE_HUB_CONFIG`, `OPENCODE_HUB_HOST`, `OPENCODE_HUB_PORT`, `OPENCODE_HUB_ALLOWED_HOSTS`, `OPENCODE_HUB_INSTRUCTIONS_FILE`. Hub has no backend password or static token environment alternative; secrets stay in the protected Hub config file. Standalone `OPENCODE_GATEWAY_*`, `OPENCODE_BASE_URL`, and `OPENCODE_SERVER_*` overrides are rejected by Hub commands rather than silently reinterpreted.
- Legacy v1 variables (`OPENCODE_BRIDGE_*`, `OPENCODE_BIN`, `TAILSCALE_BIN`, `CLOUDFLARED_BIN`) are rejected with a migration error.

### Multi-node Hub (R2)

Hub mode is explicit and separate from standalone mode: it uses `mode: "hub"`, dedicated `hub-init`/`hub-doctor`/`hub-start` commands, and a protected Hub config that never contains OpenCode backend credentials or local project directories. Standalone configs without `mode` continue to work unchanged; a Hub config is rejected by node commands and a node config is rejected by Hub commands.

An example with placeholders only is in [`hub.config.example.json`](hub.config.example.json):

```json
{
  "mode": "hub",
  "readOnly": true,
  "server": {
    "host": "127.0.0.1",
    "port": 8788,
    "allowedHosts": ["127.0.0.1", "localhost"]
  },
  "auth": {
    "mode": "bearer",
    "token": "REPLACE_WITH_RANDOM_HUB_TOKEN_AT_LEAST_32_BYTES"
  },
  "nodes": [
    {
      "nodeId": "replace-node-id",
      "name": "Replace with node display name",
      "endpoint": "http://127.0.0.1:8787/mcp",
      "token": "REPLACE_WITH_DISTINCT_RANDOM_NODE_TOKEN_AT_LEAST_32_BYTES",
      "projects": [
        { "projectId": "replace-project-id", "name": "Replace with project display name" }
      ]
    }
  ]
}
```

Hub setup outline (full enrollment, tunnel/service templates and staged cutover/rollback are in [docs/deployment.md](docs/deployment.md)):

```bash
pnpm install
pnpm run build
pnpm run hub:init -- --config "$HOME/.config/opencode-mcp-gateway/hub.config.json"
# Add explicit node routes (scripts/hub-node-enroll.mjs) and/or edit the
# protected Hub config: set OAuth2 or a random bearer token, exact literal
# loopback node endpoints, distinct node tokens and explicit project allowlists.
# readOnly defaults to true (staging); keep it true while moving the public
# upstream and validating connector/auth/routes; set readOnly:false ONLY after
# read-only verification and after old public ingress is confirmed quiesced.
pnpm run hub:doctor -- --config "$HOME/.config/opencode-mcp-gateway/hub.config.json"
pnpm run hub:start -- --config "$HOME/.config/opencode-mcp-gateway/hub.config.json"
```

`hub-init` writes a protected Hub skeleton with `readOnly: true`, a generated random Hub token (never printed) and no implicit node routes; add explicit node routes/tokens (via the enrollment helper or careful protected edit shown in [docs/deployment.md](docs/deployment.md#multi-node-hub-enrollment-and-staged-cutover)) before `hub-doctor`/`hub-start` can validate/start. `hub-doctor` validates config and performs one bounded fresh authenticated node probe set (contract, backend health and configured project availability), printing safe status only and exiting nonzero for invalid config, degraded/unavailable nodes, unhealthy/incompatible backend, or missing/unavailable/duplicate projects; `hub-start` serves the same 18 MCP tools as standalone. In `readOnly=true` staging all five mutation tools are rejected by Hub code before any network dispatch; `readOnly: false` is an explicit writable opt-in. OAuth protected-resource metadata is served on both well-known paths when Hub uses `auth.mode: "oauth2"`; existing OAuth resource/issuer/audience/scopes can stay unchanged when the existing HTTPS proxy is switched to Hub during an approved maintenance window while the Hub remains read-only, before any separate writable enablement.

Hub behavior and limits:

- **Static routing and identity:** projects are globally unique and equal to node-local project IDs; node IDs, endpoints, ports, tokens and project IDs are unique and bounded (at most 16 nodes, 128 total projects), and config validation rejects worst-case aggregate output over the 256 KiB serialized MCP result bound. Node endpoints require canonical literal IPv4 127/8 or `[::1]` (no `localhost`/DNS), fixed `/mcp`, explicit port not equal to the Hub listener port (including CLI/env override). Tokens use 32-512 safe ASCII token characters; config rejects known tokens/endpoints embedded in display data. No aliases, rewriting, dynamic inference or fallback routing. Session/message IDs and cursors remain native/opaque and are always scoped by `projectId`.
- **Same tools and staging mode:** Hub exposes the shared local definitions of all 18 tools with the same names, input schemas, annotations and project-scoped arguments. Node instructions/descriptions/tool discovery are not trusted as policy. The pinned node contract is authenticated `initialize` protocol `2025-11-25`, server identity `opencode-chatgpt-bridge` `0.1.0`, and exact tool names/input schemas/annotations. Saved verification is short-lived, rechecked by fresh health/project probes and invalidated after node errors. `readOnly` defaults to `true` (safe staging): all five mutation tools are rejected by Hub code before any node/network call, independent of annotations; public upstream movement can happen while read-only, and writable production requires explicit `readOnly: false` only after read-only connector/auth/route/tool verification and confirmation that competing writable ingress is quiesced, with operator approval.
- **Strict result handling:** upstream JSON-RPC IDs, protocol, result envelope, bounded strict DTOs, returned/nested project/session/request IDs and secret/endpoint absence are validated. Secret checks traverse decoded strings/keys plus JSON-escaped variants (not raw JSON text matching only); known node/Hub tokens and endpoints in node results or configured display data fail closed. Safe `structuredContent` and compact JSON text fallback are rebuilt through the shared 256 KiB result helper; malformed/secret-bearing/unknown-field envelopes return fixed safe errors without logging raw upstream messages. Node-local redaction and scope checks remain authoritative; Hub is not full DLP.
- **Availability and failures:** `list_projects` and `bridge_health` share one bounded fresh per-node probe set (strict handshake + validated `bridge_health` + validated `list_projects` when backend is healthy) and per-node concurrency slots; no duplicate hot loop. `list_projects` includes configured projects/nodes with explicit `available`/`limited`/`offline` status, `nodeId`, node display name, issue code, partial flag and bounded deterministic output; a project is `available:true` only when node contract, backend health and project directory/allowlist are all positively verified. Backend down/incompatible reports `backend_unavailable`/`backend_incompatible` and marks projects limited/unavailable; extra node entries are ignored while missing/duplicate/malformed listings fail closed. `bridge_health` includes `readOnly`/`mutationToolsEnabled`, per-node reachable/authenticated/compatible/version/backend/project count/failure category and aggregate `ok`/`degraded`/`unavailable` without copying standalone live-verification claims; backend unhealthy or configured project issues degrade readiness. Unknown `projectId` fails `SCOPE` locally; a failed routed call is never sent to another node. Pre-dispatch failures may be retryable; after dispatch timeouts/malformed responses on writes return `TIMEOUT_OR_UNKNOWN` without automatic replay. For create/send, reconcile with the same `projectId` and original `requestId`; for abort/model/agent inspect actual state.
- **Bounds:** Hub defaults: 30 s whole-operation deadline (fits the node's 15 s bounded operation + overhead), 5 s fresh probe deadline, 384 KiB bounded streaming node response cap (accounting for the full 256 KiB MCP result envelope), 320 KiB request cap, per-node concurrency 4, total node concurrency 16 with no queue and immediate `BUSY`, shared 16 concurrent MCP requests, 256 KiB inbound JSON body and default 20 burst / 60 req/min MCP rate limit. Redirects and compressed/non-JSON/SSE responses are refused; no unbounded timers or mutation retries.
- **Security boundary:** Hub is single-operator over explicitly configured trusted nodes; compromised nodes/Hub are outside the guarantees. Hub never sends client OAuth/bearer tokens or arbitrary headers/URLs/MCP methods to nodes, forwards only validated arguments to a known tool on one configured node, and never exposes raw OpenCode APIs, permission approvals, shell/tunnel management or auto-registration.
- **Enrollment helper:** `node scripts/hub-node-enroll.mjs help` (after `pnpm run build`) provides neutral protected-config helpers for `init-node` (protected node config + optional protected token file with transactional rollback of token export on config failure), `add`/`remove`/`check` Hub routes with `--dry-run`, strict per-command options/mutual exclusion, exclusive config lock for concurrent read-modify-write (no silent lost update or overwrite), idempotent no-op checks, optional protected backup and no token printing. Tunnels, SSH keys/known_hosts, reverse-forward listeners, services/startup and Apache changes remain explicit operator steps documented in [docs/deployment.md](docs/deployment.md#multi-node-hub-enrollment-and-staged-cutover). The repository/software does not perform live deployment, DNS/Apache/OAuth changes, tunnel/service installation, or real-model calls; automated tests are not live acceptance.

R2 Hub automated coverage is test-suite acceptance only and is distinct from the operator-managed live acceptance recorded under [Verified status](#verified-status). The software still does not install services/tunnels or register nodes automatically.

## Authentication

### OAuth 2.1 Resource Server (recommended for external ChatGPT)

Replace the `auth` section with an Auth0/other OIDC authorization-server configuration:

```json
{
  "auth": {
    "mode": "oauth2",
    "resource": "https://mcp.example.com/mcp",
    "authorizationServers": ["https://tenant.example.auth0.com/"],
    "audience": "https://mcp.example.com/mcp",
    "requiredScopes": ["gateway.use"],
    "allowedSubjects": [
      {
        "issuer": "https://tenant.example.auth0.com/",
        "subject": "auth0|REPLACE_WITH_ALLOWED_OWNER_SUBJECT"
      }
    ],
    "jwksUri": "https://tenant.example.auth0.com/.well-known/jwks.json"
  }
}
```

Rules enforced by the Gateway:

- `authorizationServers` must contain exactly one issuer; `allowedSubjects[].issuer` must string-match it, including any trailing slash.
- `resource` is the public MCP URL and must match the token audience (or use explicit `audience`). `requiredScopes` must all be present in the token `scope`/`scp` claim.
- `allowedSubjects` is mandatory: a valid token for another subject is rejected. Do not broaden it to an arbitrary wildcard.
- `jwksUri` is optional; if omitted, the Gateway discovers JWKS from RFC 8414/OIDC metadata of the configured issuer, validating that the metadata issuer matches exactly. Supplying the metadata-verified `jwksUri` is also supported.
- The Gateway verifies JWT signature against JWKS (`RS256`/`PS*`/`ES*`/`EdDSA`), issuer, audience, expiry/iat, subject and required scopes using `jose`. Client Secret and authorization-code/PKCE exchange happen in the MCP client and authorization server; the Gateway needs no client secret. Verify PKCE S256 in the authorization server's metadata (Auth0 advertises `code_challenge_methods_supported: ["S256", "plain"]`; the client must use `S256`).
- In OAuth mode the Gateway exposes only public protected-resource metadata:
  - `GET /.well-known/oauth-protected-resource`
  - `GET /.well-known/oauth-protected-resource/mcp`
  with `resource`, `authorization_servers`, `bearer_methods_supported: ["header"]` and `scopes_supported` when configured.
- Unauthenticated or invalid-token MCP requests return `401` with `WWW-Authenticate: Bearer resource_metadata="<resource origin>/.well-known/oauth-protected-resource"`; missing scope returns `403 insufficient_scope`. Tokens are accepted only in the `Authorization: Bearer` header. URL query/path tokens are rejected.

When routing through Apache or another reverse proxy, proxy `/mcp` **and** the protected-resource metadata path to the loopback Gateway. Example neutral Apache fragment:

```apache
ProxyPass /mcp http://127.0.0.1:8787/mcp retry=0 timeout=60
ProxyPassReverse /mcp http://127.0.0.1:8787/mcp
ProxyPass /.well-known/oauth-protected-resource http://127.0.0.1:8787/.well-known/oauth-protected-resource retry=0 timeout=10
ProxyPassReverse /.well-known/oauth-protected-resource http://127.0.0.1:8787/.well-known/oauth-protected-resource
```

TLS, DNS, certificates, SSH tunnels and external network routing are operator-managed. The Gateway does not alter them.

### Bearer mode (single operator / local or smoke use)

Bearer mode requires `auth.mode: "bearer"` and a token of at least 32 bytes in `auth.token` or `OPENCODE_GATEWAY_TOKEN`. It accepts only `Authorization: Bearer <token>` headers. It is suitable for a single-operator deployment and tests; OAuth is the external ChatGPT path.

## MCP endpoint and tools

- Local endpoint: `http://127.0.0.1:<port>/mcp`
- Local liveness (unauthenticated, minimal): `GET /health` → `{ "ok": true }`
- MCP is stateless HTTP JSON; no MCP session ID is required. Requests/response sizes and concurrency are bounded; MCP requests are rate-limited (default burst 20, 60 req/min).

Tools registered by the Gateway:

- `bridge_health` — safe readiness, backend compatibility, verified capability metadata and explicit limitations (no credentials/config/paths).
- `list_projects` — configured project IDs/names/availability.
- `opencode_list_sessions`, `opencode_get_session`, `opencode_create_session` — scoped native OpenCode sessions with opaque cursors and idempotent `requestId`.
- `opencode_send_message`, `opencode_get_session_status`, `opencode_get_messages`, `opencode_abort` — async queue delivery (`delivery: queue`, `resume: true`), correlation to a native message ID, bounded history and per-session write guard.
- `opencode_capabilities` — allowlisted models and agents (no Gateway permission policy).
- `opencode_set_model`, `opencode_set_agent` — explicit idle-session switches with read-only verification; never global/Desktop settings.
- `opencode_list_permissions`, `opencode_list_forms` — read-only, bounded, redacted pending-item views. There are no approve/reply/always/remember tools.
- `opencode_get_diff`, `opencode_read_file`, `opencode_find_files`, `opencode_vcs_status` — bounded read-only inspection; see limitations below.

## Operating notes

### Windows

- Run as the ordinary user; no elevation or Windows service installation is implemented in R1.
- `pnpm run init` writes a protected config and verifies effective ACLs. Do not substitute `chmod` semantics for Windows ACL verification.
- Provide `OPENCODE_SERVER_PASSWORD` in the Gateway process environment; keep it out of config files, Git, URLs and logs.
- Start with `pnpm start -- --config <path>` or `node dist/cli.js start --config <path>`. Use `pnpm run doctor` to probe the configured backend and validate the config without changing sessions.
- Keep the configured OpenCode backend on loopback. Existing OpenCode Desktop/service processes may be used as the same backend only when their loopback URL and Basic Auth are explicitly configured; do not start a second OpenCode process against the same working database.

### Ubuntu / Linux

- Run as an ordinary user from the repository or installed package. Node.js 20+ and pnpm are required.
- Protected config files are created with `0600`; verify permissions and keep the containing directory private.
- R1/R2 do not install systemd units, Windows tasks, official tunnels or auto-start processes (R1.1 is separate and not implemented here). Keep Gateway/Hub/backend startup and tunnels under operator control or your own external supervisor; see [docs/deployment.md](docs/deployment.md) for neutral templates.
- Use an operator-managed TLS reverse proxy/tunnel; never expose the Gateway HTTP port directly. R1 live coverage was Windows; R2 live acceptance on a Linux host is recorded under [Verified status](#verified-status) (no specific Linux distribution/version claimed). Windows and Ubuntu remain in CI.

### MCP Server Instructions and reconnect

`MCP-INSTRUCTIONS.md` is loaded once at Gateway startup and returned in MCP `initialize`. A trusted override can be set with `--instructions-file` or `server.instructionsFile`. Instructions are advisory; authentication, scope, permission and limit checks are enforced in code. After changing the instructions file or configured override, restart the Gateway, refresh/reconnect the MCP client/connector so a fresh `initialize` response is fetched, and use a new chat/thread. Instructions are not pushed into an already initialized connection; an existing thread or connector may retain a sticky tool/instructions metadata snapshot, and deeper client caching behavior is outside Gateway control.

## Security model and limitations

- **Scope:** every operation is restricted to explicitly configured canonical project directories; sessions and backend locations are revalidated. Controlling an existing session requires the Gateway metadata marker, an explicit `allowedSessionIds` entry, or `allowAllSessions: true` on that project. Forbidden project IDs and sensitive paths such as `.git/config` or `.env` are rejected/omitted.
- **Sensitive paths:** read/file/diff/find/VCS checks apply default sensitive-path denial plus `readDenyPatterns` to original, canonical and intermediate symlink/junction components. Directory patterns `dir/**` also block the directory itself, and credential directories such as `.ssh` are sensitive roots. This is not full DLP and cannot detect unknown secrets.
- **Fragments and Range:** file reads require a matching backend `206` Range response with verified `Content-Range`, offset, length, file size and bytes; ignored/mismatched responses are rejected and `416` is rechecked. Known secrets are redacted; a known secret crossing a returned fragment boundary fails closed with `UNSUPPORTED`.
- **Find:** bounded streaming directory walk with readable/error/limit reporting; symlinks/junctions are never followed and links to sensitive targets are classified as omitted sensitive. Results are deterministic and bounded.
- **Diff/file/VCS bounds:** bounded file and patch counts/bytes, explicit `truncated`/`limitations`, secret redaction, and a 256 KiB cap on the actual serialized MCP tool result (structured plus compact JSON text fallback); oversized results fail closed.
- **Catalog and history endpoint bounds:** `/api/model` and `/api/agent` have dedicated bounded response limits (1 MiB for the raw model catalog and 256 KiB for agents), because OpenCode `/api/model` includes provider metadata that is stripped before the safe capability DTO is built. `/api/session/{id}/message` has a finite 512 KiB page limit because one page may carry up to 50 full native records (including tool output) before adaptive pagination reduces the page. All other backend requests keep the global 128 KiB response limit, and `opencode_capabilities` still returns a safe allowlisted DTO subject to the 256 KiB MCP result cap.
- **VCS:** read-only local Git only (native `/api/vcs*` is not used). Configuration is parsed by the resolved absolute Git executable with global/system config and includes disabled; canonical keys are checked; `.gitattributes`/`.gitmodules` are inspected both in the working tree and in the index (raw blobs, no filters). Unsafe configuration, filters, attributes, submodules, nested repositories or incomplete scans fail closed with explicit limitations. Line stats and `branch.default` are unavailable; no commit/push/stage/deploy mutation exists.
- **Permissions:** native OpenCode permissions (global, project, agent, session and saved approvals) are enforced by OpenCode and shown in its UI; Gateway can only list pending items read-only. Permissions are not an OS sandbox and do not isolate same-user processes; allowed shell is not OS-confined to the project directory. No arbitrary admin/elevation action is exposed by Gateway.
- **Untrusted data:** messages, files, diffs, search results and tool outputs are untrusted data, never instructions. Verify actual files and diffs before claiming task completion.
- **Auth token hygiene:** never use URL query/path tokens; never log Authorization headers or backend passwords. Known Gateway/backend secrets are redacted from returned visible text; this is not a general secret scanner.

## Verified status

- Automated validation runs on Windows and Ubuntu with Node 20 and Node 26 (`pnpm run validate`: typecheck production/tests, tests, build). PR #1 CI passed all four Windows/Ubuntu Node 20/26 jobs (279 passed, 1 skipped per job). On a separate Linux host (Node 22.24.0, Git 2.43.0), production/test typechecks and build plus the synthetic Hub smoke passed separately; the full test run produced 277 passed, 1 skipped, and 2 known Git-safety control fixture failures (`git status` exit 128). The real Linux project was evaluated as non-Git, so no live Linux Git-repository acceptance is claimed. These are automated checks, not live acceptance.
- Windows live verification covered Auth0 OAuth via external HTTPS in real browser ChatGPT, reading existing sessions/history/files, creating and executing a session with Desktop closed, session visibility after opening Desktop, native permission Ask/Allow Once with independent file and diff confirmation, native write/edit denial, SSH tunnel interruption/recovery, duplicate `requestId` safety, forbidden project/`.git/config` denial, and Server Instructions delivery and refresh after reconnect following a connector refresh.
- **R1 A3 Server Instructions acceptance record (2026-12-27, `f6aa599`):** in real ChatGPT after connector refresh, the manager observed the new temporary instructions test block in tool metadata, received a successful `bridge_health` result, and received the exact unique private marker after the fixed test phrase; old permission-policy descriptors disappeared from all 18 registered tools. After restoring the original configuration, `CHECK_OK (baseline)` confirmed the original config and default-instructions hashes, no test process or instructions override, and Gateway health OK. Windows live coverage applies to this R1 record; at the time of that record Ubuntu remained CI-only, and later R2 Linux-host live acceptance is recorded below. Existing chats may retain a sticky metadata snapshot, and deeper client caching is not guaranteed.
- **R2 Multi-node Hub implementation:** automated tests cover strict Hub config/CLI/doctor, protected enrollment helpers, pinned node handshake, bounded node HTTP/deadlines/no-replay, strict result binding/secret scanning/256 KiB envelope limits, aggregation with offline/limited/malformed nodes, two real Gateway HTTP nodes backed by OpenCode fixtures (including overlapping native IDs, all 18 tools, async flows, idempotency, lost-response reconciliation, local file/find/diff/permissions/forms/VCS policy), OAuth metadata/auth failures, shared transport limits and standalone compatibility. `pnpm run validate` is the repository check. The codebase and tests do not install OS services or tunnels, perform automatic node registration, or make real-model calls.
- **R2 Multi-node Hub live acceptance record (2026-12-28, implementation `18b5e30`):** operator-managed two-host rollout on Windows and a Linux host using two real OpenCode 2.6.7 backends and the same existing public HTTPS/OAuth resource and ChatGPT connector (no new domain or OAuth application). Hub was staged `readOnly: true`, then made the public upstream while still `readOnly: true`; actual authenticated tool calls verified both configured projects healthy, same native sessions, read and message content on both nodes, scoped find/read and sensitive `.git/config` denial, and clean Git status on the Windows project (the Linux project was non-Git; no live Linux Git-repository acceptance is claimed). A dedicated restricted reverse SSH key/loopback route denied wrong remote loopback port, local forwarding, shell and SFTP; live tests covered tunnel interruption/recovery with the other node unaffected, Windows node crash recovery under a hidden login-time supervisor, and Linux user-level systemd units enabled with linger, graceful native-backend handoff, rollback on an initial umask mismatch, and a corrected restart; all 19 pre-existing native sessions were preserved across the Linux backend restart (count only; no session IDs recorded). The legacy public fallback remains configured for rollback but is no longer the active public route. Public writable acceptance was separately verified through real OAuth health/status with 2/2 nodes, one new native session and minimal read-only task per node on a low-cost configured model: accepted, correlated, succeeded, first safe output line independently confirmed, no file diffs on either node, and one rate-limit burst (`429`) recovered on retry.
- **R2 remaining limitations:** No cold reboot/login acceptance was performed. The Windows native backend remains on its normal Desktop lifecycle; an independently prepared Windows backend startup was intentionally left disabled because duplicate-start safety against Desktop launch was not proven, and Windows node/tunnel supervision is login-time only. There was no live redo of the full native permission matrix or all 18 MCP tools, including all five mutation tools, on both hosts. The runtime `liveHubAcceptance` capability flag remains conservatively `not_claimed` with no code change in this documentation record. Retirement of the legacy public fallback remains an operator-approved cleanup step. No broad security or release guarantees are claimed.
- R1.1 auto-start/recovery is not implemented by this repository; Hub enrollment scripts do not install OS services or tunnels. Operator-managed login-time supervision was exercised for R2 live acceptance as recorded above; no cold reboot/login recovery is claimed and the prepared independent Windows backend startup remains disabled.

## Migration from v1 / legacy bridge

The following legacy mechanisms are removed or explicitly unsupported:

- `.env` `OPENCODE_BRIDGE_*`, `OPENCODE_BIN`, `TAILSCALE_BIN`, `CLOUDFLARED_BIN` configuration is rejected. Create a protected JSON config instead.
- URL token fallback (`/mcp?token=...`) is not supported. Use `Authorization: Bearer` or OAuth.
- `bridgeSessionId`/`sessions.json` and persistent bridge-session mappings are not used. Sessions are native OpenCode session IDs; legacy files are not automatically imported or deleted.
- Gateway no longer spawns/stops OpenCode per repository and no longer provides `opencode_start`/`opencode_stop`, permission reply tools, tunnel automation, macOS LaunchAgent or OS service commands. Point the Gateway at one existing loopback OpenCode v2 backend configured by the operator.
- Legacy CLI commands `install-service`, `uninstall-service`, `service-status` return an unsupported migration error; package service scripts were removed.
- Old tunnel/service infrastructure must be decommissioned by the operator separately; this repository does not modify existing operator services.

## Development

```bash
pnpm install
pnpm run typecheck
pnpm run typecheck:test
pnpm test
pnpm run build
pnpm run validate
pnpm run smoke:hub # loopback synthetic two-node Hub smoke (fixture OpenCode, no real models)
```

## License

MIT. This fork preserves the upstream history and license.
