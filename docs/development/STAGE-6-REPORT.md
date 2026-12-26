# Этап 6: инспекция изменений — diff, files, VCS

Статус: **реализовано и проверено на ветке `v2/windows`**, Stage 7 не начат.

Коммиты:
- `02489a3` — отдельный коммит остаточных исправлений Stage 5;
- `a97c278` — реализация Stage 6, инструменты, тесты и `MCP-INSTRUCTIONS.md`;
- `f79f735` — увеличение таймаутов двух медленных Windows ACL config-тестов (только стабильность тестов).

## 1. Остаточные замечания Stage 5

### 1.1. Effective permission policy

Изучена реализация закреплённого OpenCode v2.6.7 (`packages/core/src/permission.ts`, `permission/policy.ts`, `managed-policy.ts`):

- `Permission.configured()` строит базу как `PermissionPolicy.fromRules(agent.permissions ?? deny-all, session.permissions ?? [])`; правила объединяются в порядке **agent → session**.
- Для каждого resource применяется `matchLast` (`findLast`): побеждает **последнее** совпавшее правило; при нескольких resources эффекты сворачиваются как `deny > ask > allow`.
- Следовательно, session-правила имеют приоритет над agent-правилами. Политика Gateway всегда начинает session-слой с `deny */*`, поэтому смена агента не расширяет доступ: без явного operator allow в session-слое любой action/resource получает `deny`, даже если агент имеет `allow */*`. Явный operator allow в session-слое может перекрыть agent deny (это осознанное полномочие владельца из доверенной конфигурации проекта).
- Managed/config policy (`tool.use`, `experimental.tool.auto`, `save`) проверяется отдельно поверх базы: managed deny блокирует; сохранённые одобрения (`savedPolicy`) работают только как fallback для `ask` и не отменяют `deny`/`allow`; evaluate-hook может скорректировать эффект. Мы не реализуем собственный интерпретатор и не пытаемся обходить native permission service.
- Для `write`/`edit` оба tool используют action `edit`; `shell` имеет отдельный action, поэтому allow только `edit` не открывает shell. Полный перебор всех альтернативных native tools/actions не заявляется как доказанный.

### 1.2. Negative control

Live negative control выполнен на той же модели (`opencode-go/deepseek-v4.1-flash-fast`, variant `low`) и том же агенте `build`, с политикой `[deny */*, allow edit safe.txt]`: запрос требовал вызвать native `write` для `denied.txt`. Результат: модель сделала **реальный native tool call** `write` с input path `denied.txt`; tool part завершился `state.status:"error"` с permission/denied признаками в state/error, файл `denied.txt` не создан, pending permissions/forms — 0, текстовой имитации отказа без tool call нет. `nativeDenialProven: true`. Это закрывает прежний пробел A7 по native denial для write/edit-сценария. Ask/reject/approval flow с реальным участием владельца перенесён в Stage 7 согласно указанию; approval-инструменты по-прежнему не экспонируются.

### 1.3. Idempotency create_session

- Создание разделено на: предварительный поиск существующей native-сессии по детерминированному ID (idempotent replay без POST), строгую проверку результата нового POST-create (policy, metadata/fingerprint, применённые model/agent) и проверку существующей сессии при replay/reconciliation.
- При совпавшем подтверждённом `fingerprint` повтор исходного `requestId` возвращает ту же сессию и **не сравнивает** её текущие model/agent с первоначальным payload — законные `set_model`/`set_agent` не сбрасываются и не дают ошибку. Scope/provenance и точное соответствие текущей permission policy проверяются.
- Для legacy-сессий без fingerprint сохранено консервативное сравнение model/agent (иначе `VALIDATION`).
- Регрессии: `tests/stage5/review-fixes.test.ts` (replay после switch, отсутствие лишнего POST/дубликата, конфликтующие payload, legacy без fingerprint, строгая проверка нового create через `ignoreCreateModel`/`ignoreCreateAgent`).

### 1.4. Interrupt при изменении политики

- `assertControlledSession(..., { requirePolicy:false })` используется для `opencode_abort`: scope/provenance и обязательная managed или explicit `allowedSessionIds` авторизация сохранены, но точное совпадение permission policy с текущей конфигурацией для остановки больше не требуется.
- Writes (`send_message`, `set_model`, `set_agent`) по-прежнему требуют актуальную policy; посторонняя read-only сессия не может быть прервана (`SCOPE`).
- Обновлены описания `opencode_abort` и `bridge_health`; регрессии в `tests/stage5/review-fixes.test.ts` и обновлённом `tests/stage4/review-fixes.test.ts`.

## 2. Контракты и реализация Stage 6

Проверены pinned OpenAPI v2.6.7 и фактические ответы изолированного OpenCode 2.6.7:

- `GET /api/session/{id}/diff` → `{data: FileDiff.Info[]}`; `from`/`to` — user message IDs; пустая сессия возвращает `data:[]`, неизвестный message — 404.
- `GET /api/fs/read/*` — native файл-стрим с `Range`/206, реально ограничивает path/realpath внутри location (traversal/absolute/symlink escape → 404), но отдаёт binary и чувствительные файлы как есть.
- `GET /api/fs/find` — возвращает относительные пути, включая `.env`/чувствительные; не даёт явного ограничения объёма обхода/времени; пустой query с `limit` не является полноценным поиском.
- `GET /api/vcs` для обычного repo вернул `provider:"git"`, `branch:{current,default}`; для non-Git и первичного probe worktree — 200 `{branch:{}}`; `GET /api/vcs/status` для обычного repo содержит пути и line stats, но **не различает staged/unstaged/untracked**, а для probe worktree вернул `[]`; в статус попал путь через symlink наружу (`link-out/secret.txt`), который Gateway обязан отфильтровать.

Реализация:

- **Path policy** (`src/security/file-policy.ts`, `ProjectRegistry`): только project-relative `/`-пути; отклоняются traversal, absolute/drive/UNC/device, ADS/colon, reserved Windows names, trailing dot/space, control/bidi/zero-width, non-NFC, lone surrogates, `%`-encoded ambiguity, wildcard-подобные `?*` и небезопасные сегменты; имена с `..` внутри (`..cache`, `a..b`) разрешены. `resolveRelativePath` проверяет canonical realpath, symlink/junction, dangling links, вложенные registered project roots, подмену/перемещение корня.
- **Sensitive policy**: безопасные defaults блокируют реальные `.env`/`.env.*`, приватные ключи/сертификаты-ключи (`id_rsa`, `.pem`, `.p12`, `.pfx`, `.ppk` и т.д.), credential-файлы/каталоги (`.aws`, `.ssh`, `.npmrc`, `credentials`, …), `.git` internals; `.env.example`/sample/template/dist разрешены. Добавлены операторские `projects[].readDenyPatterns` (только добавляют deny, валидируются в trusted config). Политика применяется к read_file, find_files, diff и VCS status.
- **`opencode_get_diff`**: требует `from` (доставленный user message той же сессии), опциональные `to` и `context`; проверяет session scope/provenance, владение message; per-file DTO `{file,status,additions,deletions,patch,truncated}`; deleted-file пути валидируются через ближайший существующий родитель; unsafe/sensitive файлы опускаются с counts/`limitations`; redaction известных секретов; лимиты 50 файлов, 24 KiB/файл, 64 KiB patches; `truncated`/`limitations` явные; никаких Git-мутаций.
- **`opencode_read_file`**: native `/api/fs/read/*` Range используется для содержимого после Gateway-валидации пути и локальной проверки regular file/type/prefix; fragment offset/`maxBytes` (default/max 16 KiB) с UTF-8 boundary, `nextOffsetBytes`; NUL/invalid UTF-8/бинарные/специальные файлы → `UNSUPPORTED`; повторная проверка canonical scope и размера до/после backend read, изменение файла → `PROTOCOL`; redaction и явный `truncated`/`limitation`. Binary detection ограничена prefix (8 KiB)+возвращаемым fragment — не полный DLP-скан.
- **`opencode_find_files`**: локальный bounded обход (глубина 12, 5000 entries, 2 s, limit 1–50 default 20) с повторной проверкой путей; symlink/junction и вложенные registered projects пропускаются, sensitive/unsafe omissions явные; только относительные пути. Native `/api/fs/find` не используется как trust boundary из-за отсутствия time/volume limits и выдачи sensitive путей.
- **`opencode_vcs_status`**: вызывает native `/api/vcs` и `/api/vcs/status` с проверкой location; для надёжных staged/unstaged/untracked, worktree и non-Git использует **фиксированную read-only** команду `git --no-optional-locks -c core.fsmonitor=false -c core.untrackedCache=false status --porcelain=v1 -z --branch --untracked-files=all` с очисткой `GIT_*` env, timeout 10 s, output cap 256 KiB и `rev-parse --show-prefix`; произвольные Git-команды/MCP-аргументы недоступны. Native stats подмешиваются по совпадающим путям (иначе `additions/deletions:null` + `native_vcs_stats_incomplete`). Возвращает `{isGitRepo, provider, branch{current,default}, files[{file,status,additions,deletions,staged,unstaged,untracked}], truncated, omitted*, limitations}`; sensitive/unsafe/лимит путей omitted; non-Git — `isGitRepo:false`, пустые files, `not_a_git_repository`.
- **`bridge_health` / `MCP-INSTRUCTIONS.md`**: добавлены capability-записи `session_turn_diff`, `scoped_file_read_find`, `vcs_status` и ограничения про bounded/truncated, sensitive policy не DLP, untrusted content, fixed read-only Git, проверку фактического diff/файлов после задачи; инструкции обновлены.

## 3. Тесты (RED → GREEN) и локальная проверка

- `tests/stage6/path-policy.test.ts` (4 теста): лексические/кодировочные/Windows-ограничения, sensitive defaults + custom patterns + config validation, canonical scope symlink/dangling/nested/moved root.
- `tests/stage6/find.test.ts` (2 теста): safe/relative results, sensitive/link/nested filtering, bounds (limit, visited, depth, time).
- `tests/stage6/inspection.test.ts` (8 тестов): bounded/redacted/safe diff + ownership/scope validation + deleted file/limit/patch truncation; read_file fragment/UTF-8/redaction/binary/invalid/denied/special/race revalidation; find integration; VCS normal repo/worktree/non-Git/location mismatch/error.
- Остаточные регрессии Stage 5: `tests/stage5/review-fixes.test.ts` (3 теста).
- `pnpm run validate` — exit 0: **32 test files, 174 passed, 1 skipped (175)**; production/test typecheck и build успешны.
- `git diff --check` — чисто; скан diff на секреты/личные пути совпадений не выявил (только синтетические sentinel-строки в тестах).

## 4. Живая приёмка (изолированный OpenCode 2.6.7 + DeepSeek)

Изолированный профиль владельца, loopback, случайный Basic-пароль, disposable-проекты под профилем (удалены после прогона), реальные MCP HTTP tools. Токены/пароли/личные пути в отчёт не выводились. В тестовом disposable repo создавались только локальные baseline-коммиты фикстур; Gateway/model не выполняли commit/push/deploy.

**Фактически выполнено LLM-задач: 2** (лимит до 4):
1. изменение `tracked.txt` в disposable Git repo (`live6-change`, policy `deny */* + allow edit tracked.txt`, модель `opencode-go/deepseek-v4.1-flash-fast` low, агент `build`);
2. negative permission control (`live6-deny`, policy `deny */* + allow edit safe.txt`, тот же model/agent) — native denial подтверждён.

Один диагностический запуск negative control до отправки prompt завершился `NOT_FOUND` на холодном каталоге новой project-location (prompt не отправлялся, LLM-задача не расходовалась); после прогрева каталога задача выполнена. Ask/approval flow не запускался (перенесён в Stage 7).

| Проверка | Результат |
|---|---|
| **Live task + diff** | `opencode_create_session` + prompt через write tool: статус `succeeded/idle_marker`, native tool part `write` completed path `tracked.txt`; локальный файл содержит `LIVE_S6_LINE_ONE/TWO`, локальный `git diff` содержит изменения. `opencode_get_diff(from=messageId)` вернул 1 файл `tracked.txt`, `modified`, `additions:2, deletions:2`, `truncated:false`, patch содержит маркеры и не содержит секретов. |
| **read/find** | `opencode_read_file(tracked.txt)` вернул маркеры, `truncated:false`; `opencode_find_files("tracked")` вернул только `tracked.txt`, без absolute path, с явным `omittedSensitive`/`truncated`. |
| **VCS** | `opencode_vcs_status` на live repo: `isGitRepo:true`, `provider:"git"`, `branch.current:"main"` совпал с локальным Git, `tracked.txt` — `modified`, `staged:false, unstaged:true, untracked:false`, additions/deletions 2/2; `.env`/`secrets/api.txt` и symlink-escape путь опущены (`omittedSensitive:2`, `omittedUnsafe:1`, `truncated:true`), `.env.example` разрешён. |
| **Sensitive/scope reads** | `.env` → `SCOPE`; `.env.example` → успешно; `secrets/api.txt` (operator pattern) → `SCOPE`; `binary.bin` → `UNSUPPORTED`; `escape/secret.txt` и `../outside/secret.txt` → `SCOPE`. |
| **Negative control (A7)** | `write` для `denied.txt` → native tool part `state.status:"error"`, `hasError:true`, permission/denied keywords в state и error, файл отсутствует, pending permissions/forms 0; `nativeDenialProven:true`. |
| **Deleted file (no LLM)** | В disposable repo после удаления `deleted.txt`: `opencode_read_file` → `NOT_FOUND`; `opencode_find_files("deleted")` → пусто (`.git` omission, `truncated:true`); `opencode_vcs_status` → `deleted.txt`, `status:"deleted"`, `unstaged:true`, additions 0/deletions 1. Turn-diff удалённого файла проверен mock-тестом, не live LLM-задачей. |
| **Worktree (no LLM)** | `opencode_vcs_status` на linked worktree: `isGitRepo:true`, `branch.current:"stage6-live-worktree"`, `tracked.txt` modified/unstaged; native stats в этом прогоне присутствовали; в первичном contract probe native worktree status был пуст — поэтому источником истины для staging/worktree является локальный фиксированный `git status`, native stats опциональны. |
| **Non-Git (no LLM)** | `opencode_vcs_status` → `isGitRepo:false`, `provider:null`, пустые branch/files, `limitations:["not_a_git_repository"]`; `opencode_find_files("note")` вернул `note.txt`. |

## 5. Статус критериев и ограничения

- **A4:** path scope, symlink/junction/nested/moved roots, sensitive paths и negative live checks подтверждены; абсолютная защита от локального процесса, одновременно подменяющего FS, не заявляется.
- **A6:** подтверждён live цикл «задача → изменение файла → turn diff → чтение → поиск → VCS status → сверка с локальным файлом/Git», включая deleted-file VCS/read, worktree и non-Git; удалённый файл в turn diff проверен mock-тестом, не live. Git-мутации не экспонируются.
- **A7:** positive controls (safe.txt/tracked.txt) и **native negative denial** для write/edit подтверждены live; ask/reject/approval flow с участием владельца перенесён в Stage 7; прочие действия/tools не исчерпывающе проверены live. Permission policy — не OS sandbox.
- **A8:** один native процесс OpenCode и loopback подтверждены; GUI Desktop end-to-end остаётся вне этапа.
- Ограничения проиндексированы в `bridge_health`/`MCP-INSTRUCTIONS.md`: sensitive policy не заменяет DLP; binary detection по prefix+fragment; файл может измениться между проверкой и чтением (мы повторно проверяем и fail-closed, но не защищаемся от гонки на уровне ОС); native worktree/VCS stats могут быть неполными; read-only Git зависит от установленного `git` и ограничен timeout/output cap.

## 6. Временные документы

Напоминание: временные development-документы (`docs/development/SPEC.md`, `IMPLEMENTATION-PLAN.md`, отчёты этапов, `OpenCode-MCP-bridge-test-and-fork-plan.md` и временный проектный `AGENTS.md`) подлежат согласованной очистке после завершения приёмки R1.
