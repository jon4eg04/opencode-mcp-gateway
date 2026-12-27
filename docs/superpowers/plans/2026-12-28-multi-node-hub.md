# Multi-node MCP Hub — implementation plan

Date: 2026-12-28 · Feature branch `feature/multi-node-hub`
Normative specification: [2026-12-28-multi-node-hub.md](../specs/2026-12-28-multi-node-hub.md).
Baseline: e3671193c9d5443ea2ac2d85ef8abfd2a3078097.

## Execution rules

Follow the specification, AGENTS.md and available engineering/superpowers guidance. Read source, tests and permanent docs first. Work only on this feature branch in a clean isolated checkout/worktree; preserve unrelated local changes and the working deployed process. Do not edit operator config, credentials, DNS, Apache, OAuth, scheduled tasks, OpenCode processes, or existing tunnel. Do not merge main, publish a release or deploy. The operator has authorized the feature branch only. Stage implementation with focused tests first; after each phase run relevant tests and commit logical changes. If a security/compatibility requirement cannot be met, stop and report rather than silently relaxing it. No actual model execution or production writes during development.

## Phase 0 — baseline and contract inventory

- Verify clean baseline, git branch/HEAD, package scripts, runtime versions and tests. Run pnpm install --frozen-lockfile and pnpm run validate or report exact pre-existing reproducible failures.
- Inventory tool schemas/annotations, actual public result DTOs (including nested projectId), cursor/native id semantics, timeout/response limits, config/ACL and auth/reporting paths. Read pinned OpenCode fixtures. Save the baseline contract as an automated comparison where practical.
- Pay particular attention to existing Git 2.43 process-filter fixture failure if reproducing Linux; prove production fail-closed behavior before a targeted portable fixture correction, retain safety assertions and separate unrelated fix.
- Decide file/module seams from code, not speculative rewrites. Describe any needed spec deviation before implementing it.

## Phase 1 — shared MCP and server seams, no behavior change

Relevant files: src/mcp/tools.ts, src/mcp/results.ts, src/server/http.ts, src/config/gateway.ts, src/cli.ts, tests/stage1 and contracts.
- Introduce a single typed tool contract/catalog/dispatch seam supporting standalone implementations and a Hub implementation (e.g. handlers behind a typed dispatcher with same Zod schemas). SSOT for tool names/descriptions/annotations, exact inputs and implicit security checks; preserve local session accessor, registry and local validation code.
- Extract/reuse common HTTP security/transport/auth/rate/result functionality for both modes. Keep default server identity and instructions behavior stable. No global mutable cross-node state or weakening of types to any; typed schemas and safe runtime DTOs.
- Tests: current tools/list snapshot (same names, schemas, annotations), standalone behavior, auth metadata, unknown/legacy config rejection, supported tool results and bounds. All prior tests remain passing.

## Phase 2 — strict Hub config / CLI

- Add explicit Hub config discriminator or dedicated hub-start/hub-doctor commands, example config with placeholders only; old gateway config/CLI works exactly. Reuse trusted protected config reader with POSIX/Windows permissions and safe instructions handling. No node-side Basic Auth password needed by Hub.
- Define fixed per-node endpoint, unique token, unique nodeId and projectId allowlist; validate exact loopback and fixed /mcp, bounded counts/lengths and duplicates; do not allow arbitrary route supplied by client, token injection, remote URL or conflicting flags. Preserve native project IDs with no translation. Node registry immutable for process lifetime; central changes explicit validated restart.
- Hub doctor validates config then performs bounded authenticated probes, prints safe evidence, no tokens/paths/raw upstream errors, nonzero for invalid config/incompatible nodes; distinguish degraded/unavailable from syntax. Standalone doctor unchanged.
- Tests: valid examples, protected loader, malformed/unknown inputs, duplicate ID/endpoint/token, URL attacks, unsafe permissions, unwanted env overrides, standalone backward compatibility, no backend credentials for Hub mode.

## Phase 3 — bounded node client and explicit route registry

- Implement under src/hub/ (suggested structure config.ts, registry.ts, node-client.ts, dispatcher.ts, health.ts; exact layout by code). Use fixed configured loopback path and node-specific bearer and narrow typed MCP calls, compatible with existing server's stateless JSON behavior. Prefer existing SDK/HTTP bounded helpers where suitable, but prove no hidden retries for mutations, no redirects, no SSE/indefinite stream; use narrow adapter if needed. No generic HTTP/JSON-RPC proxy.
- Build validated compatibility handshake (pinned tool contract/version/capabilities; fixed local definitions, no importing node instructions); check authenticated route and project allowlist membership. Reverify after node errors/recovery and bounded fresh probes; fail closed on mismatch. Use explicit deadlines, streaming byte cap, validated content type/JSON-RPC version/ID/envelope/DTO and safe errors; include decompressed bytes in bounds. Apply per-node/pool concurrency cap, finite queue/no queue, cancellation and no automatic replay.
- For each tool determine expected DTO and validate only safe known fields incl projectId/nested identities, preserve text/structured content semantics through safeTool/result helper; reject suspicious envelopes or unknown metadata rather than raw passthrough. Preserve typed safe logical errors, no raw upstream bodies or secret echo; unknown mutation outcomes remain unknown. No project/session remapping or ID generation at Hub.
- Tests: fake node + real HTTP fixture server; distinct credentials, request counters, ID mismatch, wrong bearer, incompatible contract/version, project mismatch, response timeout/oversized chunks/redirect/non-JSON/unknown fields, no leak, retry classification, same requestId preserved; per-node rate and cancellation.

## Phase 4 — Hub dispatch and aggregation

- Wire shared MCP tool definitions into Hub without changing tool inputs. Resolve projectId before dispatch, pass exact validated args once to approved node, no fallback. Verify native idempotency/busy/authorization/cursor semantics survive. Keep public liveness minimal and authenticated health safe.
- Aggregate list_projects from explicit config plus fresh bounded per-node probes, include offline projects and nodeId/status; explicit partial and deterministic bounded output. Health per-node evidence and overall status, no false verified claims; one unhealthy node must not break healthy one. Use the same error codes and envelope bounds.
- Instructions: route by exact global projectId then native sessionId; explain offline/mixed state and original requestId reconciliation. Update descriptions only when needed. Do not substitute node-supplied instructions.
- Tests: two authenticated real Gateway HTTP instances against fixture OpenCode backends with distinct project IDs and sentinel files, colliding native IDs and deterministic delivery; assert every tool is routed or locally aggregated by the same shared catalog. Unknown/project mismatch no network; out-of-scope session/cursor/read, permission and write guard remain local; node disconnect/timeout/recovery does not duplicate or block other node; full 18-tool names and input schemas stable. Cover controlled create/send/status/messages mock flows, write-denied path, file/find/VCS/diff and deny policy via real dispatch, OAuth auth/metadata/challenges, limits and negative request/response cases. Mock lost response after delivery, prove no duplicate execution and original requestId reconciliation.

## Phase 5 — operator onboarding / cutover documentation

- Add neutral protected Hub/node example config, enrollment checklist and reproducible Windows/Linux install/check/run/remove scripts or command templates with dry-run/non-overwrite/re-run behavior where feasible. Keep existing deployment workflows and config untouched. Standardize dedicated tunnel credential provisioning and per-node unique port/IDs/allowlist, no root SSH or secret literals, locked SSH host key/loopback remote bind, own secrets outside repo/shell history, least privilege and service supervision/reconnect with backoff. On Windows document silent background invocation and effective ACL; Linux user service/linger and stable OpenCode backend dependency with protected runtime credential retrieval. If privileged provisioning or service install cannot be automated safely, state exact remaining operator step.
- Document staged read-only testing against same live OpenCode and single writable path at cutover. Backup/revert Apache proxy mapping, config, tokens and startup; existing OAuth resource/metadata unchanged; node rotation/revocation/restart, connector metadata refresh and new chat. No live operations done by implementation agent.
- Update README, docs/architecture.md, docs/deployment.md, docs/status.md, AGENTS.md, examples and package files consistently. Retain the single-node instructions as a supported mode; report only actual verified testing. No private infrastructure or production tokens/paths in the public repo.

## Phase 6 — verification, handoff and review gate

- Run focused tests, pnpm run validate (production+test typechecks, tests, build), existing Windows/Ubuntu CI matrix upon branch push (if CI trigger requires a PR, report and await review). Do not weaken existing tests or suppress failures. Inspect diffs, lint if configured, verify package contents/docs/example config and full tool catalog. No untested claims. Confirm worktree only has intended changes and no secrets. Push the explicitly authorized feature branch; no force push, no main merge. Report commit IDs, exact commands/results, test counts, outstanding failures/limits, how to run synthetic Hub smoke and precise deployment prerequisites.
- Review by orchestrator: inspect focused source/diffs and security tests independently against spec; ask implementing agent to correct findings on the same feature branch; then decide merge/release and staged deployment separately. Do not proceed to live environment until review/CI accepted.

## Phase 7 — staged rollout (operator and orchestrator; not implementation task)

1. Establish protected backups, unique node IDs/ports/credentials, verify existing direct route and existing backend invariants. Launch Hub candidate loopback with existing OAuth config in protected file or separate bearer smoke config. Stage node routes with existing Linux Gateway, and Windows candidate private route; do not replace live working connector yet.
2. Run authenticated two-node health/list and read-only smoke; actual writes only isolated disposable synthetic project/backend, or after a controlled writable-route switch. Validate tunnel loss and rejoin in safe test environment; verify service autorestart/reboot recovery (Linux user/systemd, Windows background scheduled task/service as operator-approved). Don't assume desktop-managed OpenCode service port/password persists after restart; check service identity/credentials on start/failure without printing them or spawning competing backend.
3. At approved maintenance point quiesce old writable ingress and switch existing reverse proxy to Hub, both metadata paths; verify syntax before graceful reload, preserve original config/route. Avoid two writable gateways for same backend; leave rollback available; preserve the old project IDs and native session access scopes. Test OAuth without re-registering an app where possible, fresh initialize, full visible projects and actual existing sessions. Controlled new session/send/poll with real result/diff and no changes to production code. Verify other node while one test connection is down; recover. Confirm no secrets in logs or exposed ports.
4. Only after successful live acceptance retire redundant old public/direct route or adapt existing Windows private route; no deletion of native OpenCode sessions. Test rollback before declaring stable. Record operational facts in appropriate private operator notes, not public repo; update neutral public docs with verified platform status.
