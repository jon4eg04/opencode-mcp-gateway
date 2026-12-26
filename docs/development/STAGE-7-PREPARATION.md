# Stage 7.1: закрытие остаточных security findings Stage 6 и подготовка integration stand

Статус: реализация и локальная проверка завершены; ветка `v2/windows`, базовый commit `a1685d9`. Stage 8 и внешний ChatGPT test не начинались.

## 1. Закрытые остаточные пункты Stage 6

### 1.1. Canonical/intermediate sensitive paths

- `ProjectRegistry.resolveRelativePathDetailed()` (`src/security/projects.ts`) разворачивает symlink/junction цепочки вручную с лимитом переходов и возвращает `{ canonical, normalized, canonicalRelative, blockedByPolicy }`.
- Политика чтения (default deny + `projects[].readDenyPatterns`) проверяется для исходного относительного пути, конечного canonical relative path и каждого промежуточного canonical-компонента. Directory-паттерн вида `dir/**` также блокирует сам каталог `dir`, поэтому ссылка на запрещённый каталог не обходит политику. Ссылка на чувствительный каталог/файл или проход через чувствительный промежуточный компонент блокируется как политика, даже если итоговая цель выглядит безопасной.
- `resolveRelativePathDetailed` / `resolveRelativePath` единообразно применяются в `opencode_read_file`, `opencode_find_files`, `opencode_get_diff` и `opencode_vcs_status` (`src/sessions/accessor.ts`, `src/workspace/find.ts`). Для diff и VCS при canonical policy блокировке увеличивается `omitted.sensitive`, а не `unsafe`.
- Регрессии: `tests/stage7/canonical-policy.test.ts` (канонический путь, промежуточный link, link на `.ssh`, custom `readDenyPatterns`, одинаковое поведение read/find/diff/vcs без backend чтения запрещённых файлов).

### 1.2. Git security и native VCS

- `opencode_vcs_status` больше **не вызывает** native `/api/vcs` и `/api/vcs/status`. Источник данных — только локальный Git после fail-closed preflight (`src/workspace/git-status.ts`).
- `inspectGitSafety` проверяет `.git` (каталог или `gitdir:` file для linked worktree), `config`, `config.worktree`, `commondir`, `.git/info/attributes`, `.gitattributes` в корне и вложенных каталогах (bounded streaming scan), `.gitmodules`, вложенные `.git` и symlink-метаданные. Конфигурация разбирается штатным `git config --file <explicit config> --list --name-only --null --no-includes` через проверенный абсолютный executable с безопасным env; проверяются канонические имена ключей (включая старый dotted subsection syntax вроде `[filter.evil]`). Отдельно инспектируются `.gitattributes`/`.gitmodules` из индекса через `git ls-files --stage -z` и `git cat-file blob` (raw blob, без filters), поэтому удалённый из рабочего дерева, но оставшийся в index `.gitattributes` также блокируется. Fail-closed при unsafe configuration/attributes, filters/diff/merge/includes/aliases/credential/gpg/sendemail/difftool/mergetool/pager, опасных core keys (`fsmonitor`, `hooksPath`, `sshCommand`, `attributesFile`, `worktree` и др.), submodules, nested Git repos и неполном скане.
- Запуск идёт с абсолютным проверенным Git executable (Windows: Program Files кандидаты приоритетнее PATH; project-local/PATH-внутри-проекта отклоняется), очищенным `GIT_*` env, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_SYSTEM`/`GIT_CONFIG_GLOBAL` на NUL/dev-null, `GIT_ATTR_NOSYSTEM=1`, фиксированными аргументами, `--ignore-submodules=all`, timeout и output cap.
- `additions/deletions` всегда `null` с `line_stats_unavailable`; `branch.default` всегда `null`; при отказе/неполном скане возвращается `files: []`, `truncated: true` и явный `limitations`, включая `unsafe_git_configuration`, `unsafe_git_attributes`, `submodules_not_supported`, `nested_git_repository_unsupported`, `trusted_git_executable_unavailable`, `git_safety_scan_incomplete`.
- Регрессии: `tests/stage7/git-safety.test.ts` (clean/process filter marker не исполняется после preflight, но исполняется контрольным обычным `git status`; dotted subsection `[filter.evil]` + attributes из index; unsafe attributes только в index; sensitive attributes; submodules; include; nested `.git`; global config/attributes игнорируются; project-local fake git игнорируется; native `/api/vcs*` не вызывается). Live-проверка stand подтвердила: control `git status` исполнил маркер, Gateway `opencode_vcs_status` на том же repo вернул `unsafe_git_configuration` без исполнения маркера; native `/api/vcs/status` в этом отдельном замере вернул 200 без маркера, но Gateway на него не полагается.

### 1.3. HTTP Range и границы фрагментов

- `opencode_read_file` требует от backend строго `206` с точным `Content-Range` (`start`, `end`, `total`), совпадением запрошенного offset/длины окна/размера файла, длиной тела и побайтовым совпадением возвращённых данных с локальным файлом. `200` (игнорирование Range), неверный `Content-Range`, лишние/несовпадающие байты, изменение файла или размера отклоняются как `PROTOCOL`.
- Обработка `416` перепроверяет canonical scope и фактический размер файла; при файле, ставшем пустым/короче offset, возвращается пустой корректный результат, иначе `PROTOCOL`.
- Перед возвратом фрагмента проверяется, не пересекает ли известный секрет (из redaction secrets) его границу: при пересечении возвращается `UNSUPPORTED` без частичной утечки; секрет внутри фрагмента по-прежнему редактируется штатно. Слишком длинный известный секрет (>4096 байт) на неполном фрагменте также даёт fail-closed `UNSUPPORTED`.
- `readFileRange` в клиенте допускает достаточный лимит тела для корректного разбора `416` даже при малом `maxBytes`.
- Регрессии: `tests/stage7/range.test.ts` (валидный 206, ignored Range 200, неверный Content-Range, подменённые байты, 416 recheck по размеру, пересечение границы известным секретом без утечки, полный секрет внутри фрагмента).

### 1.4. Bounded streaming discovery

- `src/workspace/find.ts` переписан на `fs/promises.opendir` с потоковой итерацией и закрытием handle в `finally`; лимиты depth/visited/time/result/serialized-result проверяются по мере обхода.
- Ошибки открытия/чтения каталога и обрывы итерации дают `truncated: true` и `limitations` (`directory_unreadable`, `directory_unreadable`/`time_limit`/`traversal_budget`/`result_limit`/`result_size_limit`), а не «полный» результат. Результаты детерминированно сортируются.
- Symlinks/junctions не обходятся; ссылка на чувствительную canonical-цель классифицируется как `omittedSensitive` + `sensitive_entries_omitted`, остальные ссылки/вложенные проекты — как unsafe/omitted; возвращаемые пути проходят canonical/intermediate policy.
- Регрессии: `tests/stage7/find-bounded.test.ts` и обновлённые `tests/stage6/find.test.ts`/`inspection.test.ts`.

### 1.5. Фактический serialized MCP payload

- `toolResult`/`errorResult` (`src/mcp/results.ts`) теперь кладут в `content[0].text` компактный JSON fallback и проверяют **весь сериализованный MCP result** (structuredContent + text fallback) относительно `MAX_SERIALIZED_TOOL_RESULT_BYTES = 256 KiB`; превышение даёт fail-closed `PROTOCOL`.
- Бюджеты diff учитывают JSON-экранирование патчей (per-file и total), find ограничивает serialized entries (48 KiB), VCS ограничивает serialized files (48 KiB) с явными `result_size_limit`/`file_size_limit` и `truncated`.
- Регрессии: `tests/stage7/payload.test.ts` (escape-heavy diff на 50 файлов, 16 KiB control-char read, find 50 файлов, VCS, wrapper fail-closed, compact text parses to structuredContent).

## 2. Проверка

- Новые тесты Stage 7: `tests/stage7/canonical-policy.test.ts`, `git-safety.test.ts`, `range.test.ts`, `find-bounded.test.ts`, `payload.test.ts` (21 тест).
- `pnpm run validate` (Windows, Node из окружения проекта): exit 0; typecheck production/test, **37 test files, 195 passed, 1 skipped (196)**, build. Предыдущий единичный провал `tests/stage4/residual.test.ts` в полном параллельном прогоне не воспроизвёлся ни изолированно, ни в повторном полном `validate`.
- Ubuntu/WSL: локально доступен WSL distro `Ubuntu` (Linux 6.18.58.1-microsoft-standard-WSL2, git 2.43.0), но Node.js в нём отсутствует (`NO_NODE`), поэтому отдельная live-проверка Ubuntu без установки/перенастройки WSL не выполнялась. Linux-покрытие обеспечивает CI matrix (Ubuntu/Windows × Node 20/26); установка Node в WSL не производилась.
- Секреты/личные пути: в коммит не добавлялись; live-скрипты и профиль находятся вне репозитория, вывод санитизирован.

## 3. Windows integration stand (OpenCode 2.6.7)

Собран и однократно проверен изолированный Windows stand (скрипт и профиль — во временном каталоге вне репозитория; после проверки stand-процессы остановлены, disposable stand-каталог удалён):

- Изолированный профиль OpenCode (`XDG_*` в temp), отдельный `opencode.exe` 2.6.7, `serve --hostname 127.0.0.1 --port <random>`, случайный backend password и случайный MCP token (не печатались в отчёт/логи и не коммитились).
- Disposable Git repo с baseline (`stage7-test.txt`, `tracked.txt`, `control.txt`, `.env`, `protected/key.txt`, junction на `protected`); отдельный disposable repo с harmless synthetic clean/process filter marker.
- Gateway: `127.0.0.1`, tunnel `none`, restrictively `[deny */*, ask edit stage7-test.txt]`, `readDenyPatterns: ["protected/**"]`.
- Подтверждено: backend ready версии `2.6.7`; стабильный каталог 43 моделей (`opencode`, `opencode-go`); Gateway стартует loopback-only; MCP tools не содержат `respond_permission`/`respond_form`, но содержат read-only `list_permissions`/`list_forms`; `opencode_capabilities` возвращает ожидаемую policy; `opencode_create_session` создаёт native session, её native permissions совпадают с policy, pending permissions пуст.
- Подтверждено на живом backend: read-фрагмент `control.txt` (`offset=2, maxBytes=4` → `CDEF`, `truncated:true`); `.env` и `protected` через junction → `SCOPE`; известный секрет на границе фрагмента → `UNSUPPORTED` без утечки префикса; find по чувствительному ключу → пустой результат с omitted/truncated; safe VCS → `isGitRepo:true`, `tracked.txt`, `sensitive_paths_omitted`, `line_stats_unavailable`; unsafe-filter VCS → `files:[]`, `truncated:true`, `unsafe_git_configuration`, маркер не исполнен.
- LLM-задачи на stand не отправлялись; owner approval participation не выполнялась (deferred, см. §5).

## 4. Как Desktop подключается к тому же процессу

Наблюдение в текущем окружении (без изменения реальных сессий):

- Реальный OpenCode service — процесс `opencode-cli.exe ... serve --service` (2.6.7), слушающий loopback порт `28894`; процесс Desktop (`opencode-desktop.exe`) имеет установленные TCP-соединения к `127.0.0.1:28894`.
- `~/.config/opencode/service.json` содержит только поле password (значение не выводилось); Desktop-состояние в `%APPDATA%/rune-opencode.stable/opencode.sqlite` содержит ссылку на порт сервиса; бинарь Desktop содержит поддержку `OPENCODE_SERVER_URL`, `OPENCODE_NO_LOCAL_SERVER`, `service.json`/`port.json` discovery.
- Вывод: Desktop подключается по loopback HTTP к тому же процессу OpenCode service, а не просто читает общую SQLite-базу. Для проверки stand с отдельным процессом Desktop должен быть направлен на `OPENCODE_SERVER_URL=http://127.0.0.1:<stand-backend-port>` (при необходимости с соответствующим `OPENCODE_SERVER_PASSWORD` и без автозапуска локального сервиса). Это подтверждено для текущего Desktop↔live service по сокетам; GUI Desktop↔изолированный stand в этом этапе не запускался и остаётся проверкой владельца.
- Реальный service/Desktop процессы не останавливались и не перенастраивались; новые tunnel не поднимались.

## 5. Human approval workflow: стандартный сценарий для владельца

Подготовленная policy: `[deny */*, ask edit stage7-test.txt]` (или эквивалентная restrictive policy в isolated profile), тестовый файл `stage7-test.txt`, baseline `BASE\n`.

1. Запустить изолированный stand (отдельный OpenCode backend + Gateway loopback, disposable repo/профиль) и открыть **отдельный** Desktop, направленный на тот же процесс (`OPENCODE_SERVER_URL` на stand backend). Не использовать реальный рабочий профиль/сессии и не запускать одновременно две пишущие стороны.
2. В подготовленной Gateway-managed session (или через UI на ту же session) владелец даёт модели безопасную задачу: изменить только `stage7-test.txt` (например, добавить строку `APPROVAL_TEST_OK`) штатным native edit/write инструментом, без shell.
3. Модель запрашивает `edit` на `stage7-test.txt`; native policy `ask` должна остановить выполнение и создать pending permission. Через Gateway периодически вызывать `opencode_get_session_status` и read-only `opencode_list_permissions`; убедиться, что виден pending request (action/resource/message bounded/redacted), а файл ещё не изменён. Gateway не должен предлагать approve/reject tool.
4. Владелец в UI/Desktop видит запрос и выбирает **reject once** (или **allow once** для отдельного свежего запроса). Не использовать always/remember/bulk; Gateway не должен сам подтверждать.
5. Снова опросить `opencode_get_session_status`, `opencode_get_messages`, `opencode_list_permissions`, затем `opencode_read_file`/`opencode_vcs_status`/`opencode_get_diff`: после reject файл не изменён, запрос исчез/отклонён; после allow once файл фактически изменён, запрос закрыт. Не считать ответ модели доказательством — проверять реальный файл/diff/Git.
6. Повторить при необходимости для второго исхода на новом запросе; зафиксировать только санитизированные ID/коды/результаты.

Текущий статус: live owner participation **не выполнялась** (нельзя self-approve); сценарий и stand готовы, но подтверждение ask/reject/allow остаётся задачей владельца/следующего review.

## 6. Ограничения и риски

- Redaction — не полный DLP: известные секреты ограничены списком Gateway/backend; неизвестные секреты и секреты, целиком находящиеся вне фрагмента/пересекающие границу без совпадения с известным списком, не обнаруживаются. Граница фрагмента проверяется только для известных секретов; длинные известные секреты >4096 байт на неполном фрагменте дают fail-closed.
- Git safety намеренно консервативен: репозитории с нестандартными core/config ключами, filters/diff/merge драйверами, include/alias/credential/gpg helper, submodules, nested `.git`, unsafe attributes или неполным сканом получают пустой status и явные limitations; `additions/deletions` и `branch.default` недоступны; native VCS не используется. Это не замена проверенному trusted Git executable; при его отсутствии результат fail-closed.
- `find_files` не обходит symlinks/junctions и вложенные проекты; причины неполноты всегда отражаются в `truncated/limitations`. Canonical-проверка и per-entry lstat могут быть дорогими на больших деревьях, поэтому действуют time/visited/depth/result/byte лимиты.
- Фактический serialized tool result ограничен 256 KiB; экстремальные DTO с обильным JSON-экранированием при исчерпании бюджета усекаются/явно помечаются, а wrapper при превышении возвращает fail-closed `PROTOCOL`.
- GUI Desktop ↔ изолированный stand не проверен end-to-end; Ubuntu live не запускался из-за отсутствия Node в WSL (не устанавливался); Linux проверяется CI.
- Permission policy — не OS sandbox; она не изолирует процессы того же пользователя и не заменяет внешнюю сетевую защиту.

## 7. Безопасная остановка stand

- Останавливать только процессы, запущенные для stand (собственные PID Gateway/OpenCode backend), не трогая существующие Desktop/service процессы и чужие сессии.
- Удалить только disposable stand-каталог и временные файлы случайных токенов/паролей; не удалять реальные профили/БД и не делать push/merge без согласования.
- Временные development-документы и проектный `AGENTS.md` пока не удалять; после подтверждения критериев готовности владельцу нужно согласовать их очистку (включая временный `OpenCode-MCP-bridge-test-and-fork-plan.md`).


## 8. ??????????? ??????? Stage 7 (????????)

???????????? ?????????? ? ???????? ?????????? ChatGPT ?? ??????? Windows-??????:

- OAuth 2.1 Resource Server ????? Auth0 ???????? end-to-end (PKCE S256, audience/resource, scope `gateway.use`, subject allowlist, protected resource metadata).
- ?????? ???????????? ??????, ??????? ? ?????? ???????? ????? Gateway.
- ????? ?????? ??????? ? ?????? ????????? ?????? ??? ???????? OpenCode Desktop.
- ????? ???????? Desktop ?????? ????? ? Desktop; ???????????? ???? ? ??? ?? ????????? ???????.
- ???????? native permission request ???????? ? Desktop; Allow Once ????????, ????????? ????? ???????????? ??????????? ??????? ? diff; ????? native denial ????? ???????????.
- ?????? SSH-??????? ? ?????????????? ?????????.
- ?????? `requestId` ?? ??????? ????????.
- ??????????? `projectId` ? ?????? `.git/config` ???????????.
- Server Instructions ?????????? ????????? ? ChatGPT.

??????? ???????:

- Live-?????????? Ubuntu ?? ???????????; Ubuntu ?????? ?????? CI (Node 20/26).
- ?????????? Server Instructions ????? reconnect ??????????? ??? ????????? ???????????.
- R1.1 (??????????/??????????????) ? R2 (????????? ?????????) ?? ???????????????.
