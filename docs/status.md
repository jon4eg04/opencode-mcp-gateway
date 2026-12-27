# Status, limitations, and backlog

## R1 acceptance status

R1 is the single-operator, single-OpenCode-backend baseline. Acceptance evidence is recorded in [README.md](../README.md#verified-status).

- **Server Instructions (A3) acceptance record:** 2026-12-27, implementation commit `f6aa599`, recorded in `e1cc08e` on branch `v2/windows`. In real ChatGPT after connector refresh, the manager observed the temporary test block in MCP instructions/tool metadata, called `bridge_health` successfully, and received the exact unique private marker after the fixed test phrase; old permission-policy descriptors were absent from all 18 registered tools. A subsequent `-Restore` cycle and read-only `CHECK_OK (baseline)` confirmed original config/default-instructions hashes, no test process or override, and Gateway health OK.
- Automated validation: GitHub Actions CI runs Windows and Ubuntu with Node 20 and 26 (`pnpm run validate`). The acceptance implementation (`f6aa599`) passed that matrix; the final documentation commit is verified by the same workflow. Ubuntu is CI-only and has no claimed live deployment acceptance.
- Windows live coverage includes OAuth 2.1 via external HTTPS in real browser ChatGPT, existing sessions/history/files, async tasks with correlation and idempotency, session visibility with Desktop, native permission prompts/Allow Once and denial, SSH tunnel interruption/recovery, scope/forbidden-path checks, and Server Instructions delivery and refresh after reconnect.
- Known client boundary: an already open ChatGPT thread can retain a sticky tool/instructions metadata snapshot; deeper client caching behavior is not guaranteed. Use a fresh chat/connector refresh when validating metadata changes.

## R2 Multi-node Hub status

- **Implemented and automated-test covered:** strict protected `mode: "hub"` config (mutually exclusive with node config), dedicated `hub-init`/`hub-doctor`/`hub-start` commands, protected enrollment helper (`init-node`/`add`/`remove`/`check`, `--dry-run`, no overwrite/token printing), shared 18-tool catalog/HTTP transport with standalone behavior preserved, immutable static project->node routing, pinned authenticated node contract handshake, bounded node HTTP (redirect/compression/content-type/JSON-RPC/envelope caps, whole-operation deadlines, cancellation, no mutation replay), strict DTO/identity binding/secret scanning/256 KiB envelope enforcement, health and project aggregation with explicit offline/limited/partial/issue states, per-node/total concurrency and shared transport limits, cluster isolation/failure recovery, and enrollment/staged cutover documentation.
- **Automated coverage:** `tests/hub/` covers config/CLI/doctor, enrollment helpers, node-client edge/negative cases, aggregation malformed/secret/offline cases, runtime dispatch/idempotency/no-replay/limits, OAuth metadata/auth failures, two real Gateway HTTP nodes backed by fixture OpenCode servers (overlapping native session/message IDs, all 18 tools, async flows per node, native permission boundaries, redacted file/find/diff/permissions/forms/VCS), lost-response reconciliation, offline node isolation/recovery, and standalone contract snapshots. No real model calls or live infrastructure are used.
- **Not claimed:** live two-host Hub acceptance, restricted SSH tunnel/service installation or supervision, Windows scheduled-task setup, Ubuntu user-systemd/linger setup, Apache/reverse-proxy cutover, real ChatGPT/OAuth connector verification through Hub, and real-model smoke. These are separate operator-approved Phase 7 steps in [deployment.md](deployment.md#multi-node-hub-enrollment-and-staged-cutover). Automated tests are not live acceptance.
- **Operational boundaries:** Hub is single-operator over explicitly trusted nodes (not multi-tenant isolation); node remains authoritative for local scope/provenance/locks/idempotency/cursors/redaction/native permissions; Hub is not full DLP; node rate/concurrency limits remain in effect (Hub caches verified contract for 30 s by default and re-verifies after errors/probes so normal dispatch sends one node `tools/call`).

## Known limitations

- Native OpenCode permissions are authoritative; Gateway/Hub do not create or match permission policies. Permissions are not an OS sandbox and do not isolate same-user processes; allowed shell is not OS-confined to the project directory.
- Known-secret redaction and sensitive-path filtering are not full DLP and cannot detect every possible secret. Binary detection is bounded; truncated/omitted results are explicit and must not be treated as complete.
- VCS status is read-only local audited Git and fails closed on unsafe configuration/attributes/submodules/nested repositories; line stats and `branch.default` may be unavailable. No commit/push/stage/deploy tool exists.
- Gateway/Hub do not manage OpenCode processes, tunnels, reverse proxies, OS services, or elevation. Network routing, TLS, credentials, node enrollment/tunnels, and service lifecycle remain operator responsibilities.
- Node and Hub config changes require explicit validated restart. A disconnected/limited node is reported explicitly; no automatic node registration, secret discovery, route inference, dynamic failover, or automatic mutation replay exists.
- The static Hub design is single-operator/trusted-nodes; compromised nodes/Hub are outside its guarantees. Multi-user ACL, automatic startup, and package release/deployment are not part of R2.

## Separate backlog (not promised)

### R1.1 — operator-managed startup and recovery

Design separately after confirming OpenCode v2 service/Desktop compatibility: prefer native OS/user service mechanisms; if explicit local OpenCode start is needed, allow only a preconfigured local process without arbitrary paths/arguments/commands from MCP and without competing processes. Diagnose/retry connectivity, but do not promise automatic recovery when the machine is off or Gateway is stopped. Requires a separate approved design and headless reboot/login acceptance.

### R2 Phase 7 — staged live rollout (operator and orchestrator)

Follow [deployment.md](deployment.md#multi-node-hub-enrollment-and-staged-cutover) after review/CI acceptance: protected backups, unique identities/tokens/loopback routes, restricted tunnels, read-only staging/synthetic smoke, approved single-writable cutover with unchanged public OAuth resource/metadata, failure isolation/recovery and tested rollback. Live acceptance evidence belongs in private operator notes; update public docs only with verified neutral status.
