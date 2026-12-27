# Deployment and operations

This document covers running and restoring Gateway. Gateway is an operator-managed process; it does not install OS services, create tunnels, or launch OpenCode. Supported platforms are Windows (primary live acceptance) and Ubuntu/Linux (CI-only live acceptance).

## Requirements and initial setup

- Node.js 20+ and pnpm.
- One running loopback OpenCode v2 server compatible with the pinned 2.6.7 contract.
- A protected JSON Gateway config and the OpenCode Basic Auth password in the process environment.

```bash
pnpm install
pnpm run build
pnpm run init -- --config "$HOME/.config/opencode-mcp-gateway/gateway.config.json"
export OPENCODE_SERVER_PASSWORD='<backend-basic-auth-password>'
pnpm run doctor -- --config "$HOME/.config/opencode-mcp-gateway/gateway.config.json"
pnpm start -- --config "$HOME/.config/opencode-mcp-gateway/gateway.config.json"
```

On Windows PowerShell:

```powershell
pnpm run init -- --config "$env:USERPROFILE\.config\opencode-mcp-gateway\gateway.config.json"
$env:OPENCODE_SERVER_PASSWORD = '<backend-basic-auth-password>'
pnpm run doctor -- --config "$env:USERPROFILE\.config\opencode-mcp-gateway\gateway.config.json"
pnpm start -- --config "$env:USERPROFILE\.config\opencode-mcp-gateway\gateway.config.json"
```

`init` creates a protected config and never overwrites an existing one without explicit `--force`. On Windows use verified effective ACLs; on POSIX use `0600`. Never commit config, passwords, tokens, private paths, or session data. `doctor` validates config and probes the backend without changing sessions; `start` serves MCP in the foreground until stopped. There is no built-in restart/service command; use the operator's own process manager or terminal.

## Runtime configuration

- `server.host` remains loopback (`127.0.0.1` or equivalent); `allowedHosts` is an explicit Host-header allowlist. Do not expose the loopback port directly to the internet.
- `opencode.baseUrl` is the configured loopback OpenCode v2 URL. Use one existing OpenCode process; do not start a competing process against the same working database.
- `projects[]` lists explicitly allowed canonical project directories and optional `allowedSessionIds`, `allowAllSessions`, and `readDenyPatterns`. Legacy `projects[].permissions` is rejected with migration guidance; remove it rather than migrating sessions.
- Instructions precedence: `--instructions-file` > `OPENCODE_GATEWAY_INSTRUCTIONS_FILE` > `server.instructionsFile` > `MCP-INSTRUCTIONS.md`. The file must be UTF-8, non-empty, and at most 16 KiB.

## Network and authentication

Gateway is an MCP resource server, not an authorization server. Use OAuth 2.1 resource-server configuration with an external authorization server for ordinary ChatGPT access, or header Bearer mode for a single operator/test setup. URL query/path tokens are unsupported. The operator provides HTTPS, TLS, DNS, reverse proxy, or tunnel routing externally; do not change Gateway auth to work around a routing problem.

For a reverse proxy, route both `/mcp` and the OAuth protected-resource metadata paths (`/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp`) to the loopback Gateway. Public liveness is `GET /health` → `{"ok":true}`; MCP and metadata behavior are documented in [README.md](../README.md).

## Changing instructions and reconnecting clients

Instructions are read once when Gateway starts. After editing the configured instructions file or override:

1. Restart the Gateway through the operator's normal process mechanism.
2. Refresh/reconnect the MCP client or connector so it performs a new `initialize` and refreshes tool metadata.
3. Open a new ChatGPT/chat thread. Existing threads can retain a sticky tool/instructions metadata snapshot; deeper client caching is outside Gateway control.

Instructions are advisory; authentication, scope, permission, and limit checks remain enforced in code. Do not use instructions for authorization or secrets.

## Verification and rollback

- Automated verification: `pnpm run validate` (production and test typechecks, tests, build). CI runs Windows and Ubuntu with Node 20 and 26.
- Runtime check: `pnpm run doctor -- --config <path>` validates configuration and backend auth; `GET /health` confirms the local listener.
- Keep a protected backup of the Gateway config and any operator instructions file outside Git. Restore the exact backed-up files, verify protected permissions, restart the operator-managed Gateway process, then refresh/reconnect the MCP connector and open a new chat. Verify `/health` and, if needed, a fresh `bridge_health` tool call.
- Gateway has no persistent session database: native OpenCode sessions remain in OpenCode. Do not delete or rewrite legacy v1 `.env`, `sessions.json`, or operator service files automatically; legacy CLI commands return an unsupported migration error. Existing OS/tunnel services must be managed separately by the operator.

## Platform notes

- **Windows:** primary development and live acceptance; verify ACLs on config and instructions; no elevation or service installation is implemented in R1/R2.
- **Ubuntu/Linux:** supported runtime and CI coverage (Node 20/26); live Ubuntu deployment is not claimed. Use ordinary-user permissions and operator-managed process/network mechanisms.
- R1 does not implement automatic startup, headless recovery, or multi-environment routing; R2 Hub provides static multi-node routing but no automatic node registration, tunnel creation, service installation or live deployment. See [status.md](status.md) and the Hub section below.

## Multi-node Hub enrollment and staged cutover

R2 Hub mode reuses standalone Gateway nodes with distinct bearer tokens. Hub owns only the external MCP endpoint/auth, static route snapshot, bounded node transport/validation and aggregation. Each node keeps its local project directories, OpenCode URL/password, native sessions, scope, write guards, cursors, redaction, sensitive-path checks and native permissions. **No step in this section has been performed against live infrastructure by the implementation agent; everything below is an operator-approved Phase 7 procedure.**

### 1. Prepare protected configs and unique identities

- Choose globally unique stable `projectId`s and node IDs before enrollment. A project's Hub `projectId` must exactly equal its node-local project ID. Never recycle a node/project ID for another backend/database and never add aliases.
- Use `hub.config.example.json` and `gateway.config.example.json` only as neutral templates. Real configs must be protected: Windows effective ACL restricted to the ordinary current user (no inherited ACEs), or POSIX `0600` owned by the user. Keep configs, token files and backups outside Git and chat.
- The Hub config contains no OpenCode URL/Basic Auth password and no local project directories. Node configs keep `OPENCODE_SERVER_PASSWORD` in the node process environment/protected runtime secret mechanism, never in config or command arguments.
- Generate/transfer secrets outside chat. After `pnpm run build`, create a protected Hub skeleton (`pnpm run hub:init -- --config <protected-hub-config>`; it has a generated Hub token and no implicit routes and is not startable until nodes are added), then use the enrollment helper for protected config editing without printing tokens:

```bash
# On each node host, as the ordinary runtime user:
node scripts/hub-node-enroll.mjs init-node \
  --config "$HOME/.config/opencode-mcp-gateway/gateway.config.json" \
  --project "my-project=My Project=/absolute/canonical/project/path" \
  --opencode-url "http://127.0.0.1:4096" --port 8787 \
  --token-out "$HOME/.config/opencode-mcp-gateway/node.token" --dry-run

# Repeat without --dry-run after checking the plan. Refuses overwrite without
# explicit --force (which requires an existing protected config).

# Export/copy node.token over an operator-approved secure channel to the Hub
# host into a protected file, then add the explicit route there:
node scripts/hub-node-enroll.mjs add \
  --hub-config "$HOME/.config/opencode-mcp-gateway/hub.config.json" \
  --node-id "node-alpha" --name "Alpha Host" \
  --endpoint "http://127.0.0.1:9881/mcp" \
  --project "my-project=My Project" \
  --token-file "$HOME/.config/opencode-mcp-gateway/node-alpha.token" \
  --backup "$HOME/.config/opencode-mcp-gateway/hub.config.json.backup" --dry-run
```

`add` is idempotent only for an identical route and refuses to overwrite a differing node route; `remove` is idempotent (no-op if absent) and refuses to remove the last node; `check` validates protected Hub config without network probes; `--dry-run` writes nothing. After adding, run `pnpm run hub:doctor -- --config <protected-hub-config>` and require exit code 0 (`Aggregate status: ok`). `hub-doctor` performs fresh authenticated node handshake + `bridge_health` probes and prints only safe node IDs/status/failure categories, no tokens, endpoints or paths.

`hub-init -- --config <path>` creates a protected placeholder Hub config with generated random Hub/node tokens (never printed). `OPENCODE_HUB_CONFIG` may name the config path; Hub commands reject standalone `OPENCODE_GATEWAY_*`/`OPENCODE_SERVER_*`/`OPENCODE_BASE_URL` overrides.

### 2. Reserve loopback routes and establish private transport

Hub node endpoints must be exact canonical `http://<literal-loopback>:<port>/mcp` URLs; each node gets a distinct loopback port/endpoint. A disconnected or offline node must remain an explicit offline/partial result, not a reason to add a public endpoint.

- **Direct local/private forwarding:** for same-host nodes or an operator-managed private tunnel terminating on loopback, forward a dedicated Hub loopback port to the node's loopback `/mcp` listener. Do not expose either loopback listener publicly.
- **Remote node via restricted SSH reverse forwarding (template; operator-managed):** on the Hub host keep a dedicated least-privilege tunnel user/key, locked `known_hosts` host key, no shell/pty/agent/X11 forwarding, and a stable remote loopback port. On the node SSH server use `GatewayPorts no` (or equivalent loopback-only listener) and restrict the key, e.g. key options `restrict,port-forwarding,permitlisten="127.0.0.1:<hub-loopback-port>"` where supported by the server OpenSSH version; otherwise restrict forwarding/listen addresses equivalently. Example client shape (placeholders only, never root, never public bind):

```bash
ssh -N -T \
  -o BatchMode=yes -o IdentitiesOnly=yes -o ExitOnForwardFailure=yes \
  -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/protected/path/known_hosts \
  -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
  -i /protected/path/node-alpha-tunnel-key \
  -R 127.0.0.1:9881:127.0.0.1:8787 \
  tunnel-user@node-alpha.example.invalid
```

Supervise the tunnel separately with bounded reconnect/backoff (for example a systemd user unit with `Restart=always` and a bounded `RestartSec`, or an operator-managed scheduled task) and confirm the remote listen address is `127.0.0.1` only. Do not use `GatewayPorts yes`, root/privileged shells, broad keys, public listeners or the existing direct tunnel. Verify with `ss -ltn`/`Get-NetTCPConnection` as the appropriate user/host before changing Hub config. A new node needs this central port/route/credential/allowlist provisioning; it is not zero-touch.

### 3. Run nodes and Hub headlessly under the ordinary user

- **Windows:** run node/Hub as the ordinary user; store `OPENCODE_SERVER_PASSWORD` in a protected runtime secret location (not command args, not logs). For headless background startup, create an operator-approved Scheduled Task (or equivalent supervisor) that invokes `node dist/cli.js start --config <protected-node-config>` / `node dist/cli.js hub-start --config <protected-hub-config>` with a hidden/non-interactive launcher (`powershell -NoProfile -WindowStyle Hidden ...` or a `.vbs`/scheduled-task action), no flashing interactive console, and verify effective ACLs on config/token/backup files. The task identity, secret injection mechanism, working directory, restart policy/backoff and logs are explicit operator steps; this repository installs no Windows service/task. Restart only after explicit validation and approval.
- **Ubuntu/Linux:** create ordinary-user units under `~/.config/systemd/user/` (operator step; not installed by this repository), with protected `EnvironmentFile`/credential retrieval for `OPENCODE_SERVER_PASSWORD` and `Restart=on-failure`/bounded `RestartSec`, then `systemctl --user enable --now ...`. Enable linger only if the operator requires user services before login (`loginctl enable-linger <user>` — privileged/operator step). Keep the existing OpenCode backend process/service unchanged and ensure only one writable Gateway instance maps to each backend/project; Gateway does not spawn/supervise OpenCode.

### 4. Rotation, revocation and config changes

- Config is read once at startup; no hot reload. Treat any change as a planned restart, never silently reuse old routes.
- To rotate a node bearer: generate a new distinct >=32-byte token in protected storage, update the node protected config and restart/reload the node per local procedure, update the Hub protected route/token via remove+add or explicit operator edit with backup, run `hub-doctor`, verify routes, then revoke/discard the old token. Do not route the same node ID to a different backend/database; use explicit re-enrollment/new ID with human approval for incompatible migrations.
- To remove/revoke a node: stop/disallow the tunnel/route per approval, remove its Hub route (`hub-node-enroll remove ... --dry-run` then without dry-run), validate/restart Hub explicitly, and remove credentials/protected files according to operator retention. Never delete native OpenCode sessions as part of revocation.
- Restart semantics: stop old process cleanly, verify `/health` liveness and authenticated `bridge_health`/`list_projects`, then refresh/reconnect the connector and use a new chat when tool/instructions metadata must refresh. Existing chats may cache metadata.

### 5. Staged read-only verification and single-writable cutover

1. **Backup first:** protected backups outside repo of the existing Apache/reverse-proxy mapping (both `/mcp` and both `/.well-known/oauth-protected-resource*` paths), old Gateway/node configs, Hub config, OAuth issuer/audience/resource/scopes and startup definitions. Never edit the live working config during staging without approval.
2. **Start candidate on a spare loopback port** using synthetic/test scopes or an isolated synthetic node first. Verify Hub auth (or isolated bearer smoke config), `hub-doctor`, two-node `list_projects`/`bridge_health`, offline/partial and failure isolation (stop only an approved test tunnel/node and verify healthy node remains; restart/recover). Do not expose Hub publicly yet and do not disturb the existing direct route/tunnel.
3. **Read-only staging against the same live OpenCode backend** is allowed only at ingress/Hub until direct writable ingress is quiesced: verify authenticated contract/health, project allowlist, existing session listing/reading, bounded messages, read-only file/find/diff/VCS and sensitive-path denials through Hub. Do not send create/send/abort/model/agent mutations through a parallel Hub while another direct writable Gateway for the same backend/project remains active. Use a disposable synthetic backend/project for write smoke if available.
4. **At the approved maintenance point:** quiesce the old direct writable ingress first so two independently writable Gateway/Hub paths never serve the same backend/project concurrently. Validate proxy syntax (`apachectl configtest`/platform equivalent), then atomically point the existing public `/mcp` and both protected-resource metadata paths to the Hub loopback port and reload gracefully. Preserve the existing public hostname/URL and OAuth resource/audience/scopes; do not add DNS records, OAuth apps or ChatGPT connectors for a node. Keep the old proxy mapping/config/node route ready for rollback.
5. **Verify after cutover:** fresh MCP `initialize` (Hub identity/instructions and same 18 schemas), `bridge_health`/`list_projects` showing expected nodes/projects, actual reads of existing sessions from both nodes, a controlled new test session + create/send/poll/status/messages + read/diff using synthetic/disposable scope or approved window, native permission denial/approval behavior unchanged, and offline isolation by temporarily stopping only an approved test node/tunnel and recovering it. Confirm no tokens/endpoints/prompts/file contents leak into logs/responses and no unintended public ports are open.
6. **Rollback:** if cutover fails, revert only the tested proxy mapping to the backed-up old route, restore protected config/startup from backup, restart under approval and verify fresh health/connector initialize; avoid any window with two writable Gateways for the same backend and do not delete native sessions. Retire old routes/services/credentials only after verified stability and explicit operator approval. Ubuntu remains CI-only unless separately live-accepted.

### Local synthetic Hub smoke (no live hosts or real models)

Automated synthetic smoke (loopback HTTP Hub + two real Gateway processes/in-process HTTP servers + fixture OpenCode backends, distinct tokens, no real model calls):

```bash
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run typecheck:test
pnpm exec vitest run tests/hub/integration-routing.test.ts tests/hub/integration-tools.test.ts tests/hub/hub-auth.test.ts tests/hub/cli.test.ts
# or a compact one-command smoke that prints PASS/FAIL and closes all servers:
pnpm run smoke:hub
```

`pnpm run validate` runs production/test typechecks, the full test suite and build. These are automated checks, not live acceptance.
