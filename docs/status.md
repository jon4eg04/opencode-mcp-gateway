# Status, limitations, and backlog

## R1 acceptance status

R1 is the single-operator, single-OpenCode-backend baseline. Acceptance evidence is recorded in [README.md](../README.md#verified-status).

- **Server Instructions (A3) acceptance record:** 2026-12-27, implementation commit `f6aa599`, recorded in `e1cc08e` on branch `v2/windows`. In real ChatGPT after connector refresh, the manager observed the temporary test block in MCP instructions/tool metadata, called `bridge_health` successfully, and received the exact unique private marker after the fixed test phrase; old permission-policy descriptors were absent from all 18 registered tools. A subsequent `-Restore` cycle and read-only `CHECK_OK (baseline)` confirmed original config/default-instructions hashes, no test process or override, and Gateway health OK.
- Automated validation: GitHub Actions CI runs Windows and Ubuntu with Node 20 and 26 (`pnpm run validate`). The acceptance implementation (`f6aa599`) passed that matrix; the final documentation commit is verified by the same workflow. Ubuntu is CI-only and has no claimed live deployment acceptance.
- Windows live coverage includes OAuth 2.1 via external HTTPS in real browser ChatGPT, existing sessions/history/files, async tasks with correlation and idempotency, session visibility with Desktop, native permission prompts/Allow Once and denial, SSH tunnel interruption/recovery, scope/forbidden-path checks, and Server Instructions delivery and refresh after reconnect.
- Known client boundary: an already open ChatGPT thread can retain a sticky tool/instructions metadata snapshot; deeper client caching behavior is not guaranteed. Use a fresh chat/connector refresh when validating metadata changes.

## Known limitations

- Native OpenCode permissions are authoritative; Gateway does not create or match permission policies. Permissions are not an OS sandbox and do not isolate same-user processes; allowed shell is not OS-confined to the project directory.
- Known-secret redaction and sensitive-path filtering are not full DLP and cannot detect every possible secret. Binary detection is bounded; truncated/omitted results are explicit and must not be treated as complete.
- VCS status is read-only local audited Git and fails closed on unsafe configuration/attributes/submodules/nested repositories; line stats and `branch.default` may be unavailable. No commit/push/stage/deploy tool exists.
- R1 does not manage OpenCode processes, tunnels, reverse proxies, OS services, or elevation. Network routing, TLS, credentials, and service lifecycle remain operator responsibilities.
- The Gateway is a single-operator/single-backend design. Multi-user ACL, multi-environment routing, automatic startup, and package release/deployment are not part of R1.

## Separate backlog (not promised)

### R1.1 — operator-managed startup and recovery

Design separately after confirming OpenCode v2 service/Desktop compatibility: prefer native OS/user service mechanisms; if explicit local OpenCode start is needed, allow only a preconfigured local process without arbitrary paths/arguments/commands from MCP and without competing processes. Diagnose/retry connectivity, but do not promise automatic recovery when the machine is off or Gateway is stopped. Requires a separate approved design and headless reboot/login acceptance.

### R2 — multiple environments

Design and approve separately: explicit stable `environmentId` + `projectId` + `sessionId`, routing and health for multiple configured environments, local access checks on each machine, and no arbitrary SSH/URL/host from MCP. Must preserve project isolation and avoid ambiguous selection when names collide. Requires new specification, threat review, and tests; not an extension assumed by R1.
