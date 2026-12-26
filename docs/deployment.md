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

- **Windows:** primary development and live acceptance; verify ACLs on config and instructions; no elevation or service installation is implemented in R1.
- **Ubuntu/Linux:** supported runtime and CI coverage (Node 20/26); live Ubuntu deployment is not claimed. Use ordinary-user permissions and operator-managed process/network mechanisms.
- R1 does not implement automatic startup, headless recovery, or multi-environment routing; see [status.md](status.md).
