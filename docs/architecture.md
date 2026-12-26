# Architecture and contracts

This document describes the permanent R1 architecture. For user-facing setup, security limits, and verified status see [README.md](../README.md); for operations and rollback see [deployment.md](deployment.md).

## Runtime shape

```text
ChatGPT / MCP client
  -> operator-managed HTTPS endpoint (reverse proxy or tunnel)
  -> Gateway /mcp (loopback, authenticated Streamable HTTP JSON)
  -> typed OpenCode v2 HTTP client
  -> one existing loopback OpenCode Server
  -> configured projects, native sessions and OpenCode-owned permissions
```

Gateway is a single Node.js process. It does not start, stop, or supervise OpenCode, create tunnels or OS services, write a project database, or store session mappings. OpenCode native session IDs are the only session IDs.

## Components

| Path | Responsibility |
|---|---|
| `src/cli.ts` | `init`, `doctor`, `start`, `help`; legacy service commands return unsupported migration errors. |
| `src/config/gateway.ts`, `src/config/bootstrap.ts` | Strict JSON config validation, CLI/env precedence, protected config creation, legacy rejection. |
| `src/mcp/instructions.ts` | Loads the default or trusted operator instructions file at startup; UTF-8, non-empty, 16 KiB maximum. |
| `src/mcp/tools.ts` | Registers 18 MCP tools, safe result wrappers, capability/limitation metadata. |
| `src/server/http.ts`, `src/server/fetch.ts`, `src/server/rate-limit.ts` | Express loopback transport, mandatory auth, Host checks, stateless MCP JSON, body/concurrency/rate limits, `/health`. |
| `src/auth/oauth.ts` | OAuth 2.1 resource-server validation (issuer, audience, scopes, subjects, JWKS) and protected-resource metadata. |
| `src/opencode/client.ts` | Typed OpenCode v2 client: URLs, headers, timeouts, redirect refusal, bounded responses, runtime decoders, typed errors. |
| `src/sessions/accessor.ts`, `src/sessions/cursors.ts` | Scope/session operations, idempotency, status correlation, busy/write guards, bounded history/diff, read-only pending permissions/forms, opaque cursors. |
| `src/security/projects.ts`, `src/security/file-policy.ts`, `src/security/paths.ts`, `src/security/secure-file.ts` | Canonical project registry, per-operation scope/location checks, sensitive-path and file policy, protected config ACL/file helpers. |
| `src/workspace/find.ts`, `src/workspace/git-status.ts` | Bounded streaming find and fail-closed read-only local Git status. |
| `src/errors.ts`, `src/types.ts` | Typed errors and shared types. |

## Configuration and identity invariants

- Listener/backend options use an explicit JSON config (`--config` or `OPENCODE_GATEWAY_CONFIG`) with CLI overrides where documented. Unknown keys and legacy v1 environment variables/CLI options are rejected.
- `opencode.baseUrl` is a loopback URL; `OPENCODE_SERVER_PASSWORD` is supplied through the environment and never stored in the repo. `server.host` remains loopback and `allowedHosts` is explicit.
- Instructions source precedence: `--instructions-file` > `OPENCODE_GATEWAY_INSTRUCTIONS_FILE` > `server.instructionsFile` > packaged `MCP-INSTRUCTIONS.md`. Files are read once at startup; restart and reconnect are required after edits.
- Projects have a stable `id`, display `name`, canonical `directory`, optional `allowedSessionIds`, `allowAllSessions`, and read-denial patterns. Duplicate IDs, invalid paths, and legacy `projects[].permissions` are errors.
- Authentication is either header Bearer mode for a single operator or OAuth 2.1 resource-server mode against an external authorization server. There is no URL query/path token support. Public liveness is only `/health`; protected-resource metadata is public in OAuth mode.

## OpenCode v2 contract

Gateway targets the pinned OpenCode v2.6.7 contract, encoded in `tests/fixtures/opencode-v2.6.7/` (OpenAPI subset with provenance and representative responses). Runtime responses are decoded strictly and bounded; HTML, malformed JSON, missing fields, redirects, and oversized responses are protocol errors.

Key operation groups: `/api/info` health/version; `/api/session` list/create/get with `location.directory`; `/api/session/{id}/model` and `/agent`; `/api/session/{id}/prompt` (async `delivery: queue`, `resume: true`, native idempotency ID); `/active`, `/inbox`, `/message` with cursors; `/interrupt`; `/diff`; read-only `/permission` and `/form`; `/api/fs/read/*` with Range; `/api/fs/find`; `/api/vcs*` (not used for Gateway VCS status). See fixture provenance for the pinned source hash.

## MCP tool contracts

Gateway exposes 18 tools over stateless Streamable HTTP JSON. Results use structured content plus text fallback, typed error codes, and explicit `truncated`/`limitations` fields. There are no tools for shell, arbitrary commands, permissions approval, form responses, session deletion/move/fork, or process/tunnel management.

| Tool | Contract summary |
|---|---|
| `bridge_health` | No arguments. Safe Gateway/backend readiness, compatibility, verified capabilities, and limitations; never returns credentials or internal paths. |
| `list_projects` | Configured project IDs, names, availability. |
| `opencode_list_sessions` | Scoped native OpenCode sessions (including Desktop sessions), bounded page, opaque continuation cursor. |
| `opencode_get_session` | Safe metadata for one scoped native session; foreign, stale, or unverifiable moved history rejected. |
| `opencode_create_session` | Idempotent native create with `requestId`, optional catalog model/agent; inherits OpenCode permissions; no `parentID`/fork or permission arguments. |
| `opencode_send_message` | Async queue prompt with stable `requestId`; acceptance only, never final answer; scoped/authorized session and busy/write guards. |
| `opencode_get_session_status` | Bounded status correlated to the supplied message ID/turn where provable; returns `unknown` when history is insufficient; reports pending counts. |
| `opencode_get_messages` | Bounded, redacted visible user/assistant history with opaque continuation and explicit truncation. |
| `opencode_abort` | Interrupts execution in the configured OpenCode server process only; control semantics, not blocked by the write guard; never interrupts another process. |
| `opencode_capabilities` | Scoped allowlisted model/agent availability; no provider configuration, headers, credentials, or Gateway permission policy. |
| `opencode_set_model`, `opencode_set_agent` | Explicit idle-session switches with read-only verification; only available catalog values; no global/Desktop changes or permission arguments. |
| `opencode_list_permissions`, `opencode_list_forms` | Read-only, bounded, redacted pending items owned by the scoped session; never approve/reject/respond. |
| `opencode_get_diff` | Scoped turn diff with per-file bounded patches/summaries and explicit truncation/limitations. |
| `opencode_read_file` | Project-relative UTF-8 text fragment through validated backend Range; rejects escapes, sensitive paths, binary/special files; bounded and redacted. |
| `opencode_find_files` | Bounded streaming project-relative path search; never follows symlinks/junctions; reports truncation/omissions. |
| `opencode_vcs_status` | Read-only local audited Git status; fail-closed on unsafe config/attributes; no commit/push/stage/deploy mutation and no native `/api/vcs*` dependency. |

## Security design and limits

- **Scope:** `SessionAccessor`/project registry are the single access boundary. Validate canonical project paths, backend location, session membership, provenance, and parent/fork restrictions per operation. Controlling an existing non-Gateway session requires explicit `allowedSessionIds` or `allowAllSessions: true`.
- **Permissions:** OpenCode evaluates global/project/agent/session/saved-approval rules. Gateway neither injects nor compares policy; pending requests/forms are read-only. Permissions are not an OS sandbox and do not isolate same-user processes.
- **Data boundaries:** Sensitive-path defaults plus operator `readDenyPatterns` apply to read/find/diff/VCS, including original/canonical/intermediate link components. Known secrets are redacted from visible text; redaction is not DLP. Untrusted message/file/diff/tool content never changes scope or authorization.
- **Bounds:** HTTP body, concurrency, rate, timeout, page, history, diff, file, and serialized MCP result limits apply; oversized or incomplete results fail closed or report `truncated`/`limitations`. See README for current limits.
- **No hidden side effects:** Gateway does not spawn OpenCode, manage services/tunnels, write legacy state, or expose elevation/arbitrary shell endpoints. Errors do not include credentials or raw upstream bodies.
