# Architecture and contracts

This document describes the permanent standalone Gateway (R1) and Multi-node Hub (R2) architecture. For user-facing setup, security limits, and verified status see [README.md](../README.md); for operations and rollback see [deployment.md](deployment.md).

## Runtime shape

```text
Standalone node:
ChatGPT / MCP client
  -> operator-managed HTTPS endpoint (reverse proxy or tunnel)
  -> Gateway /mcp (loopback, authenticated Streamable HTTP JSON)
  -> typed OpenCode v2 HTTP client
  -> one existing loopback OpenCode Server
  -> configured projects, native sessions and OpenCode-owned permissions

Multi-node Hub:
ChatGPT / existing connector + OAuth
  -> existing HTTPS reverse proxy
  -> Hub /mcp (loopback, authenticated, same 18 tool catalog)
  -> immutable global projectId -> node route (one node only)
  -> stateless authenticated MCP JSON over fixed loopback endpoint
     (direct loopback forward or restricted SSH reverse forward)
  -> standalone Gateway node /mcp (distinct bearer)
  -> that host's OpenCode v2 + local scope/session/permission controls
```

Gateway/Hub are single Node.js processes. They do not start, stop, or supervise OpenCode, create tunnels or OS services, write a project database, or store session mappings. OpenCode native session IDs are the only session IDs. Hub is a static route/aggregation/dispatch layer; each node remains the authority for its local filesystem, sessions, cursors, locks, idempotency and native permissions.

## Components

| Path | Responsibility |
|---|---|
| `src/cli.ts` | Standalone `init`/`doctor`/`start`/`help`; Hub `hub-init`/`hub-doctor`/`hub-start`; legacy service commands return unsupported migration errors. |
| `src/config/gateway.ts`, `src/config/bootstrap.ts` | Strict node JSON config validation, CLI/env precedence, protected config creation, legacy rejection. |
| `src/mcp/instructions.ts` | Loads default/override instructions (standalone `MCP-INSTRUCTIONS.md`, Hub `MCP-HUB-INSTRUCTIONS.md`); UTF-8, non-empty, 16 KiB maximum. |
| `src/mcp/catalog.ts`, `src/mcp/capabilities.ts` | Single source of truth for all 18 tool names, titles/descriptions, input schemas, annotations, local JSON-schema contract, handler binding and shared result wrapping. |
| `src/mcp/tools.ts` | Standalone tool handlers (native OpenCode/session behavior) registered through the shared catalog. |
| `src/server/mcp-http.ts`, `src/server/http.ts`, `src/server/fetch.ts`, `src/server/rate-limit.ts` | Shared Express loopback transport, mandatory header auth, Host/Origin checks, stateless MCP JSON, body/concurrency/rate limits, `/health`, OAuth metadata paths; standalone runtime assembly. |
| `src/auth/oauth.ts` | OAuth 2.1 resource-server validation (issuer, audience, scopes, subjects, JWKS) and protected-resource metadata. |
| `src/opencode/client.ts` | Typed OpenCode v2 client: URLs, headers, timeouts, redirect refusal, bounded responses, runtime decoders, typed errors. |
| `src/sessions/accessor.ts`, `src/sessions/cursors.ts` | Scope/session operations, idempotency, status correlation, busy/write guards, bounded history/diff, read-only pending permissions/forms, opaque cursors. |
| `src/security/projects.ts`, `src/security/file-policy.ts`, `src/security/paths.ts`, `src/security/secure-file.ts` | Canonical project registry, per-operation scope/location checks, sensitive-path and file policy, protected config ACL/file helpers. |
| `src/workspace/find.ts`, `src/workspace/git-status.ts` | Bounded streaming find and fail-closed read-only local Git status. |
| `src/hub/config.ts` | Strict `mode: "hub"` protected config validation: loopback/fixed `/mcp` endpoints, unique node/port/token/global project IDs, bounded counts/lengths, Hub auth (OAuth/bearer) without backend credentials, inventory init. |
| `src/hub/registry.ts` | Immutable/frozen route snapshot from config; projectId -> exactly one configured node/project; no runtime mutation or aliases. |
| `src/hub/node-client.ts` | Thin bounded version-checked MCP JSON client: pinned initialize/tools-list contract, cached verification, strict JSON-RPC/envelope validation, no arbitrary methods/URLs/headers, no redirects/compression/SSE, streaming byte cap, deadlines/abort, no retries. |
| `src/hub/result-schemas.ts` | Strict bounded Zod DTOs for node `bridge_health`, `list_projects` and all 16 project-tool results and typed error envelopes. |
| `src/hub/runtime.ts`, `src/hub/http.ts`, `src/hub/limits.ts` | Hub MCP server identity/instructions, project dispatch/binding/secret checks, health/list_projects aggregation, per-node/total concurrency, bounded probes, Hub HTTP startup. |
| `src/hub/enroll.ts`, `scripts/hub-node-enroll.mjs` | Pure protected node/Hub config enrollment helpers and dry-run/check/add/remove script with no token printing or silent overwrite. |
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

## Multi-node Hub configuration and identity

- Hub config requires `"mode": "hub"` and top-level `server`, `auth`, `nodes` plus optional `readOnly` (default `true`); node configs have no `mode` and keep their exact existing schema/behavior. Node and Hub loaders are mutually exclusive; Hub commands reject standalone env overrides and node-only flags such as `--opencode-url`. `readOnly: true` is staging-safe: all five mutation tools are rejected before any node/network dispatch, independent of annotations; explicitly setting `readOnly: false` opts into writable routing after operator approval.
- Each node has a stable unique bounded `nodeId`, display name, exact canonical `http://<literal-loopback-IP>:<port>/mcp` endpoint (literal 127/8 or `[::1]` only—no `localhost`/DNS, no credentials/query/fragment/redirect/discovery), distinct independently generated bearer token (32–512 safe ASCII token characters, never equal to other nodes or Hub token), and a nonempty explicit project allowlist. At most 16 nodes and 128 total projects. Unique node IDs, normalized endpoints, unique non-Hub ports, tokens and globally unique `projectId`s are enforced; node endpoint ports must not overlap the Hub listener port including CLI/env overrides. Config validation also rejects unsafe worst-case aggregate `list_projects` serialized envelopes over 256 KiB and known tokens/endpoints embedded in display data. Config snapshot is immutable for process lifetime; changes require explicit validated restart.
- Project IDs are globally unique and equal node-local project IDs. No aliases, concatenation, rewrite, fallback, dynamic inference or recycling. Native session/message IDs and opaque cursors stay native and are scoped by `projectId`; a cursor/ID from one route is never remapped to another.
- Hub auth reuses standalone OAuth 2.1 protected-resource validation (both metadata paths) or header bearer (safe token character set) for isolated smoke tests. Hub never stores OpenCode Basic Auth passwords or local project directories. Expected config/instruction file protections (Windows effective ACL / POSIX `0600`, regular non-symlink) apply.

## Hub node protocol, compatibility and bounds

Hub treats each node as a fixed configured endpoint running the existing stateless Streamable HTTP JSON MCP interface. It is a narrow client, not an arbitrary proxy:

- Requests are only fixed JSON-RPC `initialize`, `tools/list`, and `tools/call` for a locally known tool name, POSTed with only node bearer, JSON content headers and `Accept: application/json, text/event-stream` (required by MCP transport); node must answer `200 application/json` (SSE/other content types rejected). Client OAuth/access tokens, arbitrary headers, URLs, methods and tool names are never forwarded.
- Compatibility handshake: authenticated `initialize` with protocol version `2025-11-25` must return exact `protocolVersion`, `capabilities.tools.listChanged === true`, and `serverInfo` name `opencode-chatgpt-bridge` / version `0.1.0`; then `tools/list` must return exactly the local 18 tool names with canonical-equal local `inputSchema` and `annotations` (no extra fields, no pagination, no trusting node descriptions/instructions as policy). Any mismatch fails closed before forwarding (`UNSUPPORTED`).
- Successful contract verification is cached per node for 30 s by default to avoid tripling node rate-limit consumption; fresh `bridge_health` / `list_projects` probes always force a handshake, and any node request error/malformed result invalidates the cache so the next operation re-verifies. Cached success is never used for health/availability claims.
- HTTP controls: manual redirect refusal (any 3xx rejected), `Content-Encoding` must be absent/identity (compression rejected before reading), content type must be media type `application/json`, response body streamed with a 384 KiB cap independent of `Content-Length` (node tool result is itself capped at 256 KiB, leaving JSON-RPC/envelope overhead), request cap 320 KiB, UTF-8 fatal decode + JSON parse, strict JSON-RPC 2.0 response keys/version/exact ID/result-or-error, no retries/resends. Every request uses an explicit deadline/AbortController and parent cancellation; timers/listeners/bodies are cleaned up in `finally`.
- Default deadlines/concurrency: Hub dispatch whole-operation deadline 30 s (node SessionAccessor operation deadline is 15 s, plus handshake/response overhead), handshake call cap 4 s, fresh probe deadline 5 s, per-node concurrency 4, total node concurrency 16, bounded probe parallelism 8 across nodes (no queues), immediate `BUSY` on saturation, and shared transport limit 16 concurrent MCP HTTP requests / 256 KiB body / default rate limiter. Slow/offline nodes use only their own slots and never block healthy nodes.

## Hub result handling and aggregation

- Project tools resolve exact `projectId` against the immutable snapshot before any network call; unknown/empty IDs return `SCOPE`/`VALIDATION`, and only the resolved node is called once. In `readOnly=true` mode the five mutation tools return bounded `UNSUPPORTED` before even route resolution/network dispatch. Original validated arguments (`projectId`, native IDs, `requestId`, opaque cursors, model/agent/etc.) are sent unchanged.
- For `tools/call`, strict envelope validation requires exactly one text block equal to `JSON.stringify(structuredContent)` plus `structuredContent`, no unknown envelope/content fields. Success structured content is parsed by a strict bounded DTO schema for that tool (unknown fields rejected, list/count/length caps), then checked for top-level/nested `projectId`, returned `sessionId`/`requestId`/message/diff/model/agent bindings to the request. Error results must be the known `{ok:false,error:{code,message,retryable}}` DTO with allowed code. Known Hub/node tokens and configured endpoints are detected by traversal over decoded string values/keys plus their JSON-escaped serialized variants (not raw serialized text only); detection covers success, typed error, health/project payloads and aggregate output, failing closed with fixed safe messages and no raw node/error logging. Safe structured content is rebuilt as `structuredContent` + compact JSON text via the shared `toolResult`/256 KiB serialized-envelope helper; no raw upstream errors, metadata, instructions or unknown fields are forwarded.
- Error/phase semantics: pre-dispatch handshake/connection/auth/incompatible/protocol failures map to safe `UPSTREAM_UNAVAILABLE`/`UNSUPPORTED`/`PROTOCOL`/`BUSY` errors (retryable only where safe); explicit node HTTP 401/403/429 map to safe auth/busy errors. After a `tools/call` dispatch, timeout/disconnect/malformed/secret-bearing envelope on a write tool returns `TIMEOUT_OR_UNKNOWN` (reconcile create/send with original `projectId` + `requestId`; inspect state for abort/model/agent) and never auto-retries or routes elsewhere. Read-only post-dispatch transport failure maps to retryable `UPSTREAM_UNAVAILABLE`; malformed read result maps to `PROTOCOL`. Valid node logical errors are preserved with bounded typed code/message/retryable after secret scanning.
- `bridge_health` (Hub): local aggregation only; each `getStatus`/`getHealth`/`listProjects` call runs one bounded fresh probe per node (concurrency slots, 5 s deadline): authenticated contract handshake, validated node `bridge_health`, and—only when backend is available/compatible—validated node `list_projects`. Doctor calls `getStatus` once so health and project availability share the same probe without a duplicate hot loop. Reports `mode:"hub"`, `readOnly`, `mutationToolsEnabled`, Hub identity/authMode, aggregate `status` (`ok` = all nodes fully ready; `degraded` = >=1 healthy node but not all; `unavailable` = none), per-node `status` (`ok`/`degraded`/`unavailable`), `reachable`/`authenticated`/`compatible` proven flags, verified gateway/backend version when available, backend availability/compat, configured project count and safe failure category. Backend unavailable/incompatible or configured project missing/unavailable/duplicate/malformed make readiness degraded/unready; capabilities carry automated-hub evidence (`disabled_by_hub_read_only_staging_mode` for mutation-dependent IDs in readOnly) and `verification: "automated_hub_contract"` only; `liveHubAcceptance: "not_claimed"` and no standalone live-verification copy. Node instructions/limitations are ignored as policy; only validated backend status is extracted.
- `list_projects` (Hub): deterministic config-order list of only Hub-configured projects, preserving `id`/`name`/`available` and adding `nodeId`, node display name, `status` (`available`/`limited`/`offline`) and safe issue code, plus node summary and explicit `partial`/limitations. `available:true` requires node compatible + backend available/compatible + node list entry present/unique/`available:true`. Backend unhealthy reports `backend_unavailable`/`backend_incompatible` with projects limited/unavailable even if the directory check is true; extra node project IDs are ignored; missing configured entries -> `project_missing` limited; directory available false -> `project_unavailable` limited; duplicate entries or malformed/secret-bearing list -> whole node list fail-closed (`project_list_invalid`/`duplicate_project_entry`); unreachable/auth/incompatible/protocol/timeout -> offline with node issue. Config validation bounds worst-case aggregate JSON envelope (structured + text fallback) at config load, and runtime still enforces the shared 256 KiB result envelope.

## Security design and limits

- **Scope:** `SessionAccessor`/project registry are the single access boundary. Validate canonical project paths, backend location, session membership, provenance, and parent/fork restrictions per operation. Controlling an existing non-Gateway session requires explicit `allowedSessionIds` or `allowAllSessions: true`.
- **Permissions:** OpenCode evaluates global/project/agent/session/saved-approval rules. Gateway neither injects nor compares policy; pending requests/forms are read-only. Permissions are not an OS sandbox and do not isolate same-user processes.
- **Data boundaries:** Sensitive-path defaults plus operator `readDenyPatterns` apply to read/find/diff/VCS, including original/canonical/intermediate link components. Known secrets are redacted from visible text; redaction is not DLP. Untrusted message/file/diff/tool content never changes scope or authorization.
- **Bounds:** HTTP body, concurrency, rate, timeout, page, history, diff, file, and serialized MCP result limits apply; oversized or incomplete results fail closed or report `truncated`/`limitations`. See README for current limits.
- **Hub boundary:** Hub is single-operator/trusted-node only; compromised nodes/Hub are outside the guarantees. It uses distinct per-node bearers, static config routes, no arbitrary URL/header/method proxy, no auto-registration/secret discovery, no permission approval, no tunnel/shell actions, and validates every node result envelope/DTO/binding before rebuilding bounded output. Node-local redaction/scope/permission checks remain authoritative; Hub checks are not a full DLP.
- **No hidden side effects:** Gateway/Hub do not spawn OpenCode, manage services/tunnels, write legacy state, or expose elevation/arbitrary shell endpoints. Errors do not include credentials, node endpoints or raw upstream bodies.
