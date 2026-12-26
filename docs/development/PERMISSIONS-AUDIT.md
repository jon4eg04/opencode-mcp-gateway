# Аудит разрешений OpenCode 2.6.7 и Gateway

Дата: 2026-12-26.
Статус: исследовательский отчёт для согласования модели разрешений; продуктовый код, рабочая конфигурация, native permissions и инфраструктура не изменялись.

## 0. Источники и проверенная база

- Gateway: ветка `v2/windows`, HEAD `a87fdc3556786c4d9b433f7e5082583ad9f8daa0`, рабочее дерево на момент аудита без незакоммиченных изменений (кроме этого отчёта).
- OpenCode: исходники тега `v2.6.7` (`e78283a2217c8c7501c5b45a4687ab1781f8e8c2`) и установленный `@opencode/cli` 2.6.7; живой backend `/api/info` подтвердил версию `2.6.7`.
- Исходники Gateway: `src/security/permissions.ts`, `src/config/gateway.ts`, `src/opencode/client.ts`, `src/sessions/accessor.ts`, `src/mcp/tools.ts`, `src/server/http.ts`, `tests/stage5/capabilities.test.ts`, `tests/stage4/delivery.test.ts`.
- Исходники OpenCode v2.6.7: `packages/schema/src/permission.ts`, `packages/core/src/permission.ts`, `permission/policy.ts`, `permission/saved.ts`, `shell/permissions.ts`, `shell/parse.ts`, `shell/scan.ts`, `tool.ts`, `tool/plugin/*`, `tool/mcp.ts`, `codemode/*`, `plugin/agent.ts`, `plugin/plan.ts`, `config/plugin/agent.ts`, `server/src/handlers/session.ts`, `handlers/permission.ts`, `protocol/src/groups/session.ts`, `groups/permission.ts`, `packages/plugin-browser/src/*`, `packages/desktop/*`.
- Живая проверка только чтением: локальный Gateway, ответы backend `/api/info`, `/api/agent`, `/api/model`, `/api/config`, `/api/permission/saved`, локальные OAuth metadata/challenge; внешний HTTPS endpoint; список процессов/портов; агрегированная сводка существующих сессий без заголовков и содержимого.

Терминология:

- **Инструмент (tool)** — имя, которое видит модель (`write`, `shell`, `opencode_session_create`, `browser_tabs_open`, …).
- **Permission action** — строка, с которой сравниваются правила (`edit`, `shell`, `read`, `browser`, `opencode_session_create`, …). Для ряда инструментов action не совпадает с именем инструмента (`write`/`patch` → `edit`).
- **Ресурс** — конкретное значение, к которому применяется правило: путь файла, фрагмент shell-команды, URL, шаблон glob/grep, id агента, model ref, имя MCP-сервера/URI, `*`.

Важно: в OpenCode 2.6.7 **имя инструмента, permission action и ресурс — разные сущности**, а доступность инструмента модели и проверка конкретного вызова устроены в два этапа (см. §2).

---

## 1. Каталог инструментов и разрешений OpenCode 2.6.7

### 1.1. Основные встроенные инструменты

| Инструмент модели | Permission action | Ресурс правила | Когда выполняется проверка | Примечания |
|---|---|---|---|---|
| `read` | `read` (+ `external_directory` при выходе из проекта; `skill` для `skill://`-URI) | путь файла/каталога (относительный внутри Location или абсолютный снаружи) | `FileAccess.authorizeRead` перед чтением; отдельно `permission.assert` для `read`; для skill URI дополнительно `skill` | Читает файлы, каталоги, изображения, PDF; для внешнего пути сначала запрашивается `external_directory` |
| `write` | `edit` (+ `external_directory`) | путь файла | `FileWrite.target` → `authorizeExternal`, затем `edit` | Создаёт/перезаписывает файл; `options.permission: "edit"` |
| `edit` | `edit` (+ `external_directory`) | путь файла | `FileWrite.authorize`; `read` проверяется только через `permission.allows` для подсказки, не является обязательным условием | Точная замена текста; `options.permission: "edit"` |
| `patch` | `edit` (+ `external_directory`) | путь каждого изменяемого файла | `permission.assert` для `edit` на hunk/файл | Многофайловый patch add/update/delete/move; `options.permission: "edit"` |
| `glob` | `glob` (+ `external_directory`) | шаблон поиска (`pattern`) | `permission.assert` с `resources: [input.pattern]` | Возвращает пути; **не проверяет `read` для найденных файлов** |
| `grep` | `grep` (+ `external_directory`) | шаблон/поисковая строка (`pattern`) | `permission.assert` с `resources: [input.pattern]` | Возвращает строки совпадений; **не проверяет `read` для каждого файла**; может раскрыть содержимое `.env` и других файлов, если `grep` разрешён |
| `shell` | `shell` (+ `external_directory`) | фрагменты разобранной команды (`resource` каждого сегмента), а для `external_directory` — workdir и каталоги из `cd`/`pushd`/`Set-Location` | `ShellPermissions.requests` → `permission.assert` для каждого запроса | Основной терминальный инструмент; синтаксический сканер, не OS sandbox (подробно §3.1) |
| `webfetch` | `webfetch` | URL без fragment | `permission.assert` для исходного URL; каждый redirect проверяется через `assertNotDenied` | Только HTTP/HTTPS, без credentials в URL; `save` — сайт (`origin`) |
| `websearch` | `websearch` | поисковый запрос | `permission.assert` | Использует выбранный websearch-провайдер; `save: ["*"]` |
| `skill` | `skill` | id skill (+ versioned id для внешнего origin) | `permission.assert` в инструменте `skill` | Загружает инструкции skill; для browser skill ресурс `browser` |
| `question` | `question` | `"*"` | `permission.assert` | Создаёт форму-вопрос; в `build` разрешён, в `general`/`explore` запрещён правилами агента |
| `todowrite` | `todowrite` | `"*"` | `permission.assert` | Регистрируется только при включённом flag `todo` (opt-in, по умолчанию выключен в релизах) |
| `subagent` | `subagent` | id агента-субагента | `permission.assert` | Создаёт/продолжает дочернюю сессию; дочерняя сессия наследует `metadata` и `permissions` родителя; глубина ограничена настройкой |
| `execute` | `execute` | только фильтрация доступности инструмента (`isActionDenied`) | **Нет runtime `permission.assert` для самого `execute`** | Code Mode JavaScript. Внутри `execute`: `tools.*` вызывают обычные проверки соответствующих инструментов; `fetch` проверяется как `webfetch`; `opencode://` fetch — как `shell` (`opencode api …`); `Bun.file`/`Bun.Glob` — `read`, `Bun.write` — `edit`. При `deny` на `execute` Code Mode отключается, а инструменты, которые иначе были бы только в Code Mode, становятся доступны напрямую (с собственными action) |
| `generate_image` | `generate_image` | model ref (`providerID/modelID[#variant]`) | `permission.assert`; для входных файлов — `read` + `external_directory`; для URL — `webfetch`; для записи файла — `edit` + `external_directory` | Платная генерация; результат сохраняется файлом/во временный каталог |
| `generate_video` | `generate_video` | model ref | Аналогично `generate_image`, плюс `webfetch`/`read` для референсов | Платная генерация |
| `classify` | `classify` (имя инструмента по умолчанию) | — (нет runtime assert) | Только скрытие по action в snapshot | Регистрируется только при наличии decision-модели; делает платный вызов модели |
| `cancel` | `cancel` | — (нет runtime assert) | Только скрытие по action | Только при `full_codemode`; отменяет собственные фоновые задачи/субагентов |
| `cd` | `cd` | — (нет runtime assert; при выходе из проекта отдельно `external_directory`) | `authorizeExternal` при внешнем каталоге | Только при flag `machines`; меняет cwd сессии |
| `structured_output` | `structured_output` | — | Доступность через session hook; дочерним Code Mode-сессиям добавляется `allow structured_output *` в конец `session.permissions` | Внутренний инструмент возврата результата из `agent()` Code Mode; обычной модели скрыт |
| `opencode_artifact_create` / `opencode_artifact_update` | Для видимости инструмента — `opencode_artifact_create` / `opencode_artifact_update`; во время выполнения — `read` (файлы/каталог) и `artifact_publish` | пути входных файлов; `destination:visibility` для публикации | `permission.assert` `read`, `external_directory`; `artifact_publish` — только явным exact-action allow | `artifact_publish` относится к `explicitActions`: wildcard `allow` (включая `allow */*`) его не разрешает; нужно отдельное правило именно с `action: "artifact_publish"` |
| `opencode_artifact_read` / `opencode_artifact_delete` | `opencode_artifact_read` / `opencode_artifact_delete` (по умолчанию effective name) | — (нет runtime assert) | Только скрытие по action | Чтение/удаление артефакта; внешнее хранилище/побочные эффекты |
| `opencode_models` | `opencode_models` | — (нет runtime assert) | Только скрытие по action | Поиск/список моделей, read-only |

### 1.2. Управление OpenCode, сессиями, worktree, автоматизациями, machines

| Инструмент модели | Permission action | Ресурс | Runtime assert | Примечания |
|---|---|---|---|---|
| `opencode_session_create`, `opencode_session_prompt` | `opencode_session_create`, `opencode_session_prompt` | — | Нет | Создание/промпт **другой** сессии; `create` копирует `permissions` родителя, если они есть, и может указать другой каталог; `prompt` не проверяет policy целевой сессии. Фактически обходит границу проекта Gateway, если разрешён |
| `opencode_session_search`, `opencode_session_read` | `opencode_session_search`, `opencode_session_read` | — | Нет | Только при flag `sqlite_fts`; поиск может идти по всем проектам (`scope: "all"`), чтение — по любой сессии |
| `opencode_session_rename`, `opencode_session_move`, `opencode_session_interrupt` | соответствующие effective name | Для `move` внешний каталог — `external_directory`; иначе нет | Нет (кроме `external_directory`) | Могут менять/перемещать/прерывать другие сессии; `interrupt` запрещает только прерывание самого себя/предков |
| `opencode_worktree_create`, `opencode_worktree_list` | соответствующие effective name | — | Нет | Только local environment |
| `opencode_worktree_remove` | `edit` (`options.permission: "edit"`) | путь worktree | `permission.assert edit` | Удаление файлов, требует `edit` |
| `automation_create`, `automation_update`, `automation_list`, `automation_pause`, `automation_resume`, `automation_delete` | соответствующие effective name | — | Для create/update дополнительно авторизуется действие (`shell` или набор actions Code Mode) в момент создания/изменения | `automation_*` persistent; `shell`-действие после одобрения при создании выполняется без повторной проверки; `code`-действие использует `Unattended` с заранее одобренными actions; список/пауза/удаление не проверяют отдельный permission assertion |
| `machine_list`, `machine_copy`, `machine_move` | `machine_list`, `machine_copy`, `machine_move`; у copy/move дополнительно `read`/`edit`/`external_directory` | пути source/target | Для copy/move — `read` и `edit` через file APIs | Только при flag `machines` и локальном environment |
| `machine_forward`, `machine_unforward` | `machine_forward`; `machine_unforward` — только скрытие | `"from to"` (например, `machine:port machine:port`) | `permission.assert machine_forward`; `unforward` — нет | Только при flag `machines`; проброс loopback-портов между машинами |
| `opencode_list_mcp_events` | `opencode_list_mcp_events` | имя MCP-сервера (`save`: server) | `permission.assert` | Только если подключён MCP-сервер с событиями |
| `opencode_list_mcp_resources` | `opencode_list_mcp_resources` | имена серверов (все или указанный; `save: servers`) | `permission.assert` | Read-only каталог ресурсов MCP |
| `opencode_read_mcp_resource` | `opencode_read_mcp_resource` | `"<server>:<uri>"` (`save: "<server>:*"`) | `permission.assert` | Чтение внешнего MCP-ресурса |
| `opencode_watch_mcp_event` | `opencode_watch_mcp_event` | имя сервера | Проверяется при авторизации event-watch/automation | Используется в automation/event flow, не как обычный tool name |
| `console_watch_watch`, `console_watch_unwatch`, `console_watch_watches`, `console_watch_events` | соответствующие effective name | — | Нет | Динамические инструменты OpenCode Console watches; регистрируются только при активном Console-соединении и flag `console_watches`; в текущем живом профиле не активны |

### 1.3. Динамические инструменты и расширения

| Источник | Имена инструментов | Permission action | Ресурс | Особенности |
|---|---|---|---|---|
| MCP-серверы OpenCode | Один инструмент на каждый tool сервера: `<normalizedServer>_<normalizedTool>` (спецсимволы заменены на `_`) | То же самое имя (`name(server, tool)`) | `["*"]` | Нельзя ограничить правило аргументами вызова: ресурс всегда `*`; `metadata.input` уходит в pending request, но не участвует в сопоставлении. `save: ["*"]`; инструменты, скрытые от модели MCP Apps, не регистрируются |
| Плагины OpenCode (JS/TS, builtin и external) | Произвольные; могут добавлять tool через `ctx.tool.add` | `options.permission` плагина, иначе effective tool id | Задаёт сам плагин; плагин может вызвать `ctx.permission.assert/ask` с произвольными action/resource | Плагин — доверенный код; может также влиять на правила через `permission.evaluate` hook и `agent.transform` |
| Browser plugin (встроенный в 2.6.7) | `browser_tabs_list`, `browser_tabs_open`, `browser_tabs_focus`, `browser_tabs_close`, `browser_navigate`, `browser_back`, `browser_forward`, `browser_reload`, `browser_stop`, `browser_frames`, `browser_snapshot`, `browser_find`, `browser_evaluate`, `browser_click`, `browser_hover`, `browser_drag`, `browser_fill`, `browser_fill_form`, `browser_select`, `browser_check`, `browser_press`, `browser_scroll`, `browser_wait`, `browser_screenshot`, `browser_dialog`, `browser_files_upload`, `browser_files_drop`, `browser_files_list`, `browser_files_get`, `browser_console`, `browser_network_list`, `browser_network_get`, `browser_trace_start`, `browser_trace_stop`, `browser_trace_analyze`, `browser_cpu_start`, `browser_cpu_stop`, `browser_cpu_analyze`, `browser_heap_snapshot`, `browser_heap_summary`, `browser_heap_query`, `browser_heap_object`, `browser_heap_compare`, `browser_lighthouse` | `browser` | Имя операции (`tabs.list`, `tabs.open`, `navigate`, `evaluate`, `files.upload`, `preview`, …) | Все инструменты имеют `options.permission: "browser"`. Плагин при старте добавляет всем агентам `browser * deny` и `skill browser deny`; при подключении Desktop к сессии добавляет **в саму session.permissions** `allow browser *` и `allow skill browser` (и убирает их при отключении); есть отдельный `permission.evaluate` hook, который перепроверяет deny из конфигурации/агента/сессии. Работает только при подключённом Desktop browser; загрузка/выгрузка файлов дополнительно требует `read`/`edit`/`external_directory` |
| Superpowers plugin (текущий установленный user plugin) | Инструменты не регистрирует | — | — | По коду это skills/инструкции и session hooks; новых permission actions нет |
| Внешние плагины (Promise API adapter) | Произвольные tools; видны в `/api/tool`/agent snapshot | `options.permission` или effective name | Зависит от плагина | Если плагин не вызывает `permission.assert` сам, для его инструмента действует только скрытие при полном `deny` для его action (см. §2.1) |
| `opencode-pty` / Desktop terminal | Не является модель-инструментом | Нет | — | Это PTY helper для терминала Desktop/API; пользовательский ввод в терминал и `POST /api/session/{id}/shell` не проходят через permission rules модели |

### 1.4. Полный перечень permission actions, встречающихся в v2.6.7

Явно используемые/проверяемые в коде:

- Файлы/поиск/терминал: `read`, `edit`, `external_directory`, `glob`, `grep`, `shell`
- Сеть: `webfetch`, `websearch`
- Агенты/диалог/планирование: `subagent`, `question`, `skill`, `todowrite`, `execute`
- Генерация/публикация: `generate_image`, `generate_video`, `artifact_publish`
- MCP: `opencode_list_mcp_events`, `opencode_list_mcp_resources`, `opencode_read_mcp_resource`, `opencode_watch_mcp_event`
- Machines: `machine_forward`
- Управление/служебные: `opencode_artifact_create`, `opencode_artifact_update`, `opencode_artifact_read`, `opencode_artifact_delete`, `opencode_session_create`, `opencode_session_prompt`, `opencode_session_search`, `opencode_session_read`, `opencode_session_rename`, `opencode_session_move`, `opencode_session_interrupt`, `opencode_worktree_create`, `opencode_worktree_list`, `opencode_worktree_remove` (но `remove` использует `edit`), `opencode_models`, `automation_create`, `automation_update`, `automation_list`, `automation_pause`, `automation_resume`, `automation_delete`, `machine_list`, `machine_copy`, `machine_move`, `machine_unforward`, `cd`, `cancel`, `classify`, `structured_output`
- Browser plugin: `browser` (ресурсы — имена операций)
- Динамические: `<normalizedMCPserver>_<normalizedTool>`, действия из `options.permission`/effective name сторонних плагинов, а также произвольные action, которые плагин передаёт в `permission.assert`

Исторические/legacy имена:

- В v1-конфиге и миграции `write`/`patch`/`apply_patch` → `edit`, `task` → `subagent`, `bash` → `shell`; `experimental_image_generate`/`experimental_video_generate` → `generate_image`/`generate_video`.
- **Важно:** это преобразование выполняется при загрузке/миграции конфигурации OpenCode. Gateway передаёт `session.permissions` напрямую через API создания/обновления сессии и не проходит через эту миграцию. Поэтому старые Gateway-сессии с `bash` в `session.permissions` продолжают содержать `bash`, и действие `shell` для них упирается в `deny */*`.
- `doom_loop` встречается в legacy-валидации, локализации и TUI-демо, но в v2.6.7 не найден runtime-механизм permission enforcement с таким action; `list`/`lsp`/`task` в локализации Desktop — legacy-подписи, не полный список актуальных действий.

---

## 2. Фактическая механика разрешений

### 2.1. Два этапа: доступность инструмента и проверка вызова

1. **Формирование snapshot инструментов для запроса** (`Tool.snapshot`, `packages/core/src/tool.ts`):
   - для каждого инструмента берётся action `tool.options.permission ?? effectiveName(tool)`;
   - если `PermissionPolicy.isActionDenied(policy, action)` истинно (то есть **при любом ресурсе** действие гарантированно `deny`), инструмент вообще не показывается модели;
   - иначе инструмент считается доступным: `allow` и `ask` одинаково проходят этот фильтр;
   - если `execute` не полностью запрещён, инструменты с `codemode` по умолчанию попадают в Code Mode; если `execute` полностью запрещён, Code Mode отключается, а такие инструменты показываются напрямую (но всё равно фильтруются по своим action).

2. **Проверка конкретного вызова**:
   - инструмент вызывает `permission.assert({action, resources, save, ...})` и ждёт результат; либо `assertNotDenied` / `allows`;
   - **если инструмент не делает такого вызова** (например, `execute`, `cancel`, `cd`, `classify`, `opencode_session_*`, `opencode_session_search/read`, `automation_list/pause/resume/delete`, `opencode_models`, `machine_list/unforward`, `opencode_artifact_read/delete`, `console_watch_*`, `structured_output`), то при `allow` **и при `ask`** он выполняется без запроса подтверждения: фильтр смотрит только на полный deny. Это важно: ставить `ask` для таких действий бессмысленно — запроса не будет; работает только `allow` vs `deny`.

### 2.2. Как вычисляется итоговый effect

Структура правила:

```json
{ "action": "shell", "resource": "*", "effect": "allow" }
```

`effect`: `allow`, `deny`, `ask`.

Порядок для обычной сессии (`Permission.evaluateInput`):

1. **Базовые правила сессии**: `agent.permissions` (текущий агент сессии) + `session.permissions`, одним списком, **last-match-wins**:
   - для одного ресурса побеждает последнее правило, у которого action и resource совпали;
   - более поздний слой перекрывает более ранний; `session.permissions` идёт после правил агента и может перекрывать как allow, так и deny агента;
   - wildcard в `action` и `resource`: `*` — любая последовательность (включая `/` и переводы строк), `?` — один символ; `\` нормализуется в `/`; если шаблон заканчивается на `" *"`, хвост становится необязательным (`"npm test *"` совпадает и с `"npm test"`); на Windows сравнение нечувствительно к регистру (для path actions — по правилам пути/тома, для остальных actions — из-за платформы; на Linux регистр учитывается);
   - специальное исключение `explicitActions = ["artifact_publish"]`: правило `allow` с другим (в т.ч. wildcard) action не разрешает `artifact_publish`; нужно правило с точным action `artifact_publish`.

2. Если ни одно правило не совпало — **по умолчанию `ask`**.

3. Если ресурсов в запросе несколько (например, составная shell-команда или массив файлов), `evaluateAll` объединяет эффекты по решётке **`deny > ask > allow`**: любой `deny` — отказ, иначе любой `ask` — запрос, иначе `allow`.

4. **Managed/config policies** (`policies` в конфиге, managed/Console policy): отдельный слой:
   - `tool.use` deny — жёсткий запрет (проверяется до обычного allow/ask; правила организации/управляемой конфигурации имеют приоритет над пользовательскими);
   - `experimental.tool.auto` deny превращает allow в ask с `metadata.required: true` (такой запрос нельзя авто-подтвердить auto-accept в Desktop);
   - `experimental.permission.save` deny отключает «Allow always» и игнорирует сохранённые approvals для этого action/ресурса (не превращает уже разрешённые вызовы в prompt);
   - `tool.use`/`experimental.tool.auto` deny также заставляют непрозрачную для сканера shell-команду требовать подтверждения.

5. **Plugin hook `permission.evaluate`** может изменить `effect`/`message` до финального решения (например, browser plugin проверяет deny из настроек агента/сессии).

6. **Сохранённые approvals** (`PermissionSaved`) — fallback-слой:
   - применяются только если базовое вычисление дало `ask`; `deny` и `allow` базового слоя не меняются;
   - сохранённое разрешение — `allow` для `(projectID, action, resource)`;
   - хранится в SQLite в таблице `permission` (уникальный индекс `project_id, action, resource`), привязано к проекту.

Итог: `deny` → `BlockedError` (инструмент не выполняется); `allow` → выполнение без диалога; `ask` → создаётся pending-запрос и выполнение ждёт решения человека (см. §2.3).

### 2.3. `allow`, `ask`, `deny`; Allow Once / Always Allow / Reject

- **`allow`** — инструмент выполняется сразу, без запроса. Ничего не сохраняется.
- **`deny`** — выполнение блокируется; инструмент получает `Permission.BlockedError`; если action полностью запрещён, инструмент заранее скрыт из списка. Для shell с deny-правилом неразбираемая команда блокируется с `UnverifiableError` (fail-closed), чтобы нельзя было обойти deny через eval/динамику.
- **`ask`** — создаётся запрос `Permission.Request` (`id`, `sessionID`, `action`, `resources`, `save`, `metadata`, `source`, `message`) и публикуется событие `permission.asked`; вызов инструмента ждёт `Deferred`.
  - В Desktop/TUI запрос показывается в permission dock (FIFO-очередь; для субагентов показывается происхождение; есть подробности/raw).
  - **Allow once** (`decision: "once"`) — завершает только текущий ожидающий вызов, ничего не сохраняет.
  - **Always Allow** (`decision: "always"`) — завершает вызов и сохраняет в SQLite (для проекта) правила из `request.save` как `allow` (если `save` пуст — фактически ничего не сохраняет). После этого сервер переоценивает остальные pending-запросы (в т.ч. других сессий) и автоматически завершает те, для которых новый policy даёт `allow` и которые не помечены `metadata.required`.
    - Для файлов `save` у `read`/`edit` обычно равен `"*"` (то есть разрешение действует на все файлы в рамках проекта, а не только на текущий файл); для `external_directory` — шаблон каталога/корня; для `shell` — шаблон префикса команды (например, `npm test *`); для `webfetch` — сайт (`https://host/*`); для MCP — `"*"`.
  - **Reject / Deny** (`decision: "reject"`) — завершает вызов ошибкой (`DeclinedError`), а если передан текст-исправление — `CorrectedError` с обратной связью модели. Отклонение также массово отклоняет остальные pending-запросы той же сессии и того же `source.messageID` (feedback применяется ко всей пачке параллельных tool calls).
  - Пока запрос ждёт, он хранится **только в памяти процесса OpenCode**; при закрытии Location/сервера pending получают `CancelledError`/reject, при удалении сессии — отклоняются.

- **Auto-accept в Desktop** — отдельный клиентский переключатель (Settings → General / Project settings / команда `permissions.autoaccept`), не является серверным правилом. Пока Desktop-клиент запущен и auto-accept включён, он автоматически отвечает `once` на новые и уже ожидающие запросы с `required !== true` (формы/вопросы не автоответятся). Настройка хранится на клиенте и не работает как сессионная permission policy при закрытом Desktop.

### 2.4. Уровни разрешений и их порядок

Фактически в OpenCode 2.6.7 существуют следующие слои:

1. **Встроенные правила агента** (`Agent.default` + плагины `AgentPlugin`/`PlanPlugin`/Browser plugin):
   - базовые `allow */*`, `read *.env ask`, `read *.env.* ask`, `read *.env.example allow`;
   - `build`: + `question allow`;
   - `general`: + `question deny`;
   - `explore`: + `* deny`, затем allow для `shell`, `grep`, `glob`, `webfetch`, `websearch`, `read` (+ env-правила), `external_directory`; `subagent deny`; при `full_codemode` + `execute allow`;
   - `plan`: + `question allow`, `edit * deny`, `edit <global>/.opencode/plan/* allow`;
   - `compaction`: скрытый primary, базовые allow-правила;
   - `title`, `summary`: скрытые primary, после базовых правил `* deny`;
   - browser plugin в post-фазе добавляет всем агентам `browser * deny` и `skill browser deny` (именно это видно в живом `/api/agent`).

2. **Конфигурация агентов и глобальные/проектные permission-правила OpenCode** (`config/plugin/agent.ts`):
   - `permissions` верхнего уровня из загруженных документов (глобальный конфиг, конфиг проекта `opencode.json`/`.opencode`, project overlay) добавляются в конец правил **каждого** агента;
   - затем `agents.<id>.permissions` из конфига/агентских markdown-файлов добавляются ещё позже;
   - remote/Console config не может добавлять `allow`-правила в агентов (только не-allow);
   - порядок: встроенные правила → глобальные/проектные permission правила → per-agent конфиг правила → browser deny (browser plugin в post). Из-за last-match-wins правила конфига могут перекрыть, например, `plan`'s `edit deny`.

3. **Session permissions** (`session.permissions` в БД сессии):
   - задаются при `POST /api/session` (`permissions`), наследуются дочерними сессиями от родителя (`input.permissions ?? parent?.permissions`), могут быть изменены `PATCH /api/session/:id` (`session.update` → `session.setPermissions`) или plugin API `ctx.session.update`;
   - вычисляются **после** правил агента и имеют приоритет last-match-wins;
   - поэтому session-правило может не только ограничивать, но и перекрыть встроенный `deny` агента (например, `plan`'s `edit deny` при наличии session `edit ask/allow`; `explore`'s ограничения при session allow; browser plugin отдельно перепроверяет это через hook);
   - browser plugin дописывает/удаляет в session.permissions `allow browser *` и `allow skill browser` при attach/detach.

4. **Сохранённые пользовательские approvals** (`permission` SQLite table):
   - создаются только через `Always Allow`;
   - fallback только для `ask` (не перекрывают `deny`/`allow` базового policy);
   - живут на уровне проекта OpenCode.

5. **Managed/config policies и plugin hooks** — дополнительные ограничения/переопределения (см. §2.2).

Итоговый порядок для конкретного инструмента: `agent.permissions` → `session.permissions` (обе — last-match-wins) → проверка managed/config `tool.use`/`experimental.tool.auto` → plugin `permission.evaluate` hook → если получилось `ask`, fallback на saved approvals → если всё ещё `ask`, проверка `Unattended` (для внутренних запусков без человека) → решение.

### 2.5. Агенты `build`, `plan` и остальные

| Агент | Режим | Ключевые правила (v2.6.7, живой `/api/agent` + исходники) | Практический эффект |
|---|---|---|---|
| `build` | primary, default | `allow */*`; `read *.env`, `*.env.*` ask; `*.env.example` allow; `question allow`; browser deny | Разрешает почти всё без подтверждения; env-файлы — ask; браузер — deny до attach |
| `plan` | primary | `allow */*`; env ask; `question allow`; `edit * deny`; `edit <dir>/.opencode/plan/* allow`; browser deny; плюс system/instructions Plan mode | Запрещает edit вне каталога планов; read/shell/прочие tools разрешены (модель ограничена инструкцией не менять код). Session permissions могут перекрыть `edit deny` (см. §2.4) |
| `general` | subagent | `allow */*`; env ask; `question deny`; browser deny | Субагент общего назначения; вопрос пользователю запрещён |
| `explore` | subagent | `* deny`, затем `shell allow`, `grep/glob/webfetch/websearch/read allow`, env ask, `subagent deny`, `external_directory allow` | Заявлен «read-only» в prompt, но правило `shell * allow` разрешает любые shell-команды, включая запись; это ограничение промптом, не permission |
| `compaction` | primary, hidden | Базовые `allow */*` + env ask; browser deny | Служебный агент сжатия контекста |
| `title`, `summary` | primary, hidden | Базовые правила, затем `* deny` | Служебные агенты без доступа к инструментам |
| Пользовательские агенты | primary/subagent/all | Определяются конфигом/агентскими `.md`; `agents.<id>.permissions` дописываются после общих правил | Могут быть скрытыми/отключёнными; remote config не может добавить allow |

Важно для Gateway: если Gateway создаёт сессию с `deny */*` + `allow edit *`, это session-правило стоит **после** `plan`'s `edit deny` и фактически снимает запрет `plan` на редактирование. Если нужна совместимость с ограничениями агента, нужно либо не задавать session allow поверх агентских deny, либо проверять/учитывать agent permissions.

### 2.6. Где хранятся и где управляются разрешения

- **Агенты и глобальные/проектные правила**: JSON/JSONC-конфиг OpenCode (`opencode.json`/`opencode.jsonc` в проекте и глобальном конфиге), `.opencode/`-каталоги, агентские `.md` файлы; для проекта действует также project overlay. UI Desktop не предоставляет полноценный редактор JSON-правил; он редактирует только auto-accept настройки. TUI имеет настройку `session.permissions`: `prompt | autoaccept` (клиентский autoaccept), не серверные правила.
- **Session permissions**: колонка `permission` (JSON) в SQLite-таблице сессии; меняется через `POST /api/session`, `PATCH /api/session/:id` (`permissions`) или plugin API. В исходниках Desktop/TUI не найдено отдельной страницы для прямого редактирования `session.permissions`; browser plugin и Gateway используют API.
- **Сохранённые approvals**: SQLite-таблица `permission` (`project_id`, `action`, `resource`, timestamps, unique index). Есть HTTP API:
  - `GET /api/permission/saved`
  - `PATCH /api/permission/saved/:id`
  - `DELETE /api/permission/saved/:id`
  - `POST /api/session/:sessionID/permission/:requestID/reply`
  - `GET /api/session/:sessionID/permission`, `GET /api/permission/request`
  В исходниках v2.6.7 не найдено UI-страницы Desktop/TUI для просмотра, редактирования или удаления списка сохранённых approvals; управление возможно через HTTP API (или БД/плагин). В рабочем профиле `/api/permission/saved` сейчас возвращает `{"data":[]}`.
- **Pending requests**: только оперативная память процесса OpenCode + события `permission.asked`/`permission.replied`; в SQLite не сохраняются.

### 2.7. Desktop закрыт или открыт; ожидание разрешения

- Рабочий OpenCode backend запущен как отдельный сервис (`serve --service`) и общий для Desktop и Gateway. Закрытие Desktop (его окна/клиента) не останавливает backend и уже запущенные сессии.
- Если во время работы инструмент получает `ask`:
  - сервер создаёт pending и ждёт; задача остаётся в состоянии `waiting_permission` (Gateway видит это через `GET /api/session/{id}/permission` / status);
  - при закрытом Desktop никто не нажимает Allow Once/Always/Reject; запрос **не завершается сам и не имеет таймаута ожидания** (до ответа, отмены, удаления сессии или остановки процесса);
  - после открытия Desktop/подключения UI можно ответить, и выполнение инструмента продолжится; при перезапуске сервера pending теряются (инструмент завершается отменой/ошибкой);
  - Desktop auto-accept — клиентская функция: при полностью закрытом клиенте она не отвечает на запросы; при включённой серверной политике `allow` запросов нет.
- Gateway сейчас **не имеет** инструментов ответа на permissions (только read-only `opencode_list_permissions`/`opencode_list_forms`); подтверждать можно только в UI OpenCode. При закрытом Desktop и политике с `ask` автономная задача остановится на первом же таком действии.

---

## 3. Терминал (`shell`) подробно

### 3.1. Что считается ресурсом и как работает сканер

- `shell` — отдельный permission action (подтверждено исходниками и живым `/api/agent`; `bash` — legacy-имя, преобразуемое только миграцией конфига OpenCode, но не session API Gateway).
- При вызове `shell({command, workdir?, ...})`:
  1. `FileAccess.resolve` разрешает `workdir` (по умолчанию cwd сессии) и создаёт `Target`; если workdir вне проекта/рабочего корня, формируется отдельный запрос `external_directory`.
  2. `ShellPermissions.requests` запускает `ShellParse.scan(command, program, cwd)` для выбранной оболочки.
  3. Сканер возвращает список команд: для каждой — `resource` (исходный текст фрагмента команды с аргументами/редиректами/присваиваниями), `save` (шаблон для Always Allow), а также список каталогов для `external_directory`.
  4. Для каждой команды проверяется `permission.assert({action: "shell", resources: [...], save: [...]})`; для workdir/каталогов — `external_directory`. Несколько ресурсов в одном запросе объединяются как `deny > ask > allow`.

- **Составные команды**: сканер разбирает списки `;`, `&&`, `||`, `|`, `|&`, фоновые `&`, compound (`if`, `for`, `while`, `case`, `{}`, `()`), подстановки `$()`, `` ` ``, heredoc, редиректы, присваивания, вложенные скрипты/блоки; каждый исполняемый сегмент становится отдельным ресурсом. Если какой-либо сегмент запрещён — `deny` побеждает. Если команда не поддаётся разбору, возвращается `opaque`:
  - если в effective policy для `shell` **достижим `deny` хотя бы для части ресурсов** (`hasDeny`, например baseline `deny */*` не перекрыт универсальным allow, либо есть явный shell deny), команда отклоняется с `UnverifiableError` (fail-closed);
  - если deny для `shell` нет (например, `allow */*`), создаются запросы `external_directory: "*"` и `shell` на точный полный текст команды без `save` — то есть запрос без «Always»;
  - причины `opaque`: command substitution/dynamic execution/compound/heredoc/invalid structure/too large и т.п.

- **Правила и wildcard для shell**: ресурс — **текст команды**, а не имя исполняемого файла. Правило `"shell": {"resource": "npm test *", "effect": "allow"}` совпадает с командой, начинающейся с `npm test`; `"sudo *"` — с текстом, начинающимся с `sudo `; правило `"sudo"` без `*` совпадает только с точной строкой `sudo`. На Windows сравнение регистронезависимое; слэши/обратные слэши нормализуются. Поэтому deny-правила вида `sudo *`, `*RunAs*`, `net user *` — это текстовые шаблоны, а не системный контроль доступа.

- **Always Allow для shell**: `save` обычно формируется как префикс из 1–3 слов + ` *` (для известных двух- и трёхсловных программ: `git`, `npm`, `pnpm`, `docker`, `python`, `cargo`, `kubectl`, `aws`, `gh`, `gcloud` и др.; для остальных — первое слово + ` *`). Для перенаправлений/групп `save` может быть основан на предефиксном фрагменте. Это значит, что Always для `npm test` сохраняет `npm test *` и разрешает последующие команды с тем же префиксом уже без вопросов.

- **Делегированное исполнение**: литеральные `bash -c '...'`, `sh -c`, `python -c`, `node -e`, `eval 'literal'`, запуск скриптов/файлов остаются одним ресурсом на границе вызванной команды; содержимое строки/скрипта не анализируется как отдельные shell-команды. Если разрешён `bash *` или `python *`, внутри можно выполнить произвольный код. `eval` с динамически собранной строкой/переменной может дать `opaque` (`dynamic-execution`) и fail-closed только при наличии deny.

- **PowerShell**: для `pwsh`/`powershell` используется отдельный PowerShell-сканер: разбирает `;`, `|`, `&`/`.`, script blocks `{}`, подстановки, here-strings, `--%` stop-parsing, алиасы как обычные имена команд (`%`, `?`, `iex`, `foreach`, `where`), не раскрывая строки, переданные в `Invoke-Expression`/`iex`, `Start-Process`, `cmd /c`, `powershell -EncodedCommand` и т.п. Как и в bash, `--%` останавливает синтаксический разбор остатка строки для текущей команды. Вызовы вроде `Start-Process -Verb RunAs` являются обычной командой `Start-Process ...`, проверяемой только текстовым правилом.

- **CMD**: отдельного CMD-парсера нет. `ShellSelect.name` для `cmd` не bash/zsh/PowerShell, поэтому используется POSIX-режим сканера (`sh`/dash-подобный). Синтаксис `cmd.exe` (`%VAR%`, `^`, отличия операторов, `call`, встроенные команды) полностью не моделируется; полагаться на permission deny-списки для CMD как на надёжную границу нельзя. По умолчанию на Windows выбирается первый доступный из `pwsh`, `powershell`, Git Bash, `cmd` (с учётом конфига `shell`).

- **Что именно проверяется для shell**: `shell` action на сегменты команды и `external_directory` на workdir и каталоги команд смены каталога. Произвольные аргументы-пути внутри команд (`cat /etc/passwd`, `Get-Content C:\...`) **не** порождают отдельный `external_directory`/`read` запрос — они выполняются в рамках `shell`.

### 3.2. Что реально может и чего не может permission `shell`

OpenCode запускает shell-процесс от имени пользователя ОС, в окружении процесса OpenCode, без отдельной песочницы. При разрешённом `shell` агент получает фактически доступ уровня пользователя ОС:

- чтение/запись любых доступных пользователю файлов, включая файлы вне проекта, конфиги, кэши, историю, базу данных OpenCode и файлы других проектов;
- сетевые запросы, установку пакетов, запуск сборок/тестов, Git-операции;
- запуск дочерних процессов, фоновых процессов, изменение пользовательских настроек и т.п.

Permission-правила OpenCode обеспечивают:

- скрытие/блокировку очевидных текстовых форм команд при `deny`;
- запрос подтверждения на `ask` для разобранных сегментов;
- дополнительные проверки `external_directory` для работы с cwd/каталогами;
- fail-closed для неразбираемых команд только если настроен хотя бы один достижимый `shell` deny.

Они **не обеспечивают**:

- OS sandbox/изоляцию от пользовательских файлов и процессов;
- надёжное различение «штатных dev-команд» и опасных операций на уровне смысла: алиасы, функции, обёртки, переменные, скрипты, `bash -c`, `python -c`, `cmd /c`, `powershell -EncodedCommand`, запуск произвольного файла/пакета, `npm exec`, `.ps1`, `eval` и т.п. обходят текстовые deny-шаблоны;
- контроль дочерних процессов после запуска;
- защиту от чтения/записи вне проекта, если shell разрешён;
- защиту от сетевой эксфильтрации данных;
- надёжную защиту повышения привилегий.

**Повышение привилегий**: `sudo`, `runas`, `su`, `doas`, `Start-Process -Verb RunAs`, `-Verb RunAs` и т.п. — операции, которые должны оставаться под контролем владельца. Deny-правила на них полезны как дополнительный барьер/подсказка, но не являются гарантией (переменные, алиасы, скрипты, `cmd /c`, сторонние утилиты и т.п.). Автоматический elevation и обход UAC не предусмотрены; на Windows последний рубеж — UAC/права обычного пользователя, на Ubuntu — sudo/polkit и права ОС. Запускать OpenCode только от обычного пользователя; не выдавать ему постоянные elevated-права.

---

## 4. Сравнение штатного OpenCode и Gateway

### 4.1. Что фактически получают три типа сессий

| Сценарий | Как создаётся policy | Фактические разрешения в текущем рабочем окружении | Управление через Gateway |
|---|---|---|---|
| Обычная сессия Desktop (`build`) | `session.permissions` пустой/не задан; действуют встроенные правила агента + config | `allow */*`; `read *.env` и `*.env.*` → `ask`; `*.env.example` → `allow`; `question allow`; `browser *` и `skill browser` → `deny` (browser plugin) | Read/list/get доступны по scope; для write/control нужен `allowedSessionIds` и точное совпадение `session.permissions` с политикой Gateway — обычно **не совпадает**, поэтому write/model/agent через Gateway блокируются (`SCOPE`) |
| Сессия, созданная Gateway | Gateway передаёт `metadata` + `session.permissions = deny */* + projects[].permissions` | В зависимости от конфига. В текущей рабочей конфигурации: `read *` allow, `read *.env`/`*.env.*` ask, `*.env.example` allow; `edit *` ask; `shell *` ask; deny-список для `sudo`/`runas`/`su`/`doas`/`*RunAs*`/`net user`/…; **все остальные действия, включая `glob`, `grep`, `webfetch`, `websearch`, `skill`, `subagent`, `question`, `execute`, MCP, automation, browser, machines — deny через baseline и потому скрыты**. Старые Gateway-сессии могут иметь в `session.permissions` `bash` вместо `shell` — тогда `shell` вообще попадает под `deny */*` и скрыт; плюс policy mismatch блокирует send/model/agent | Read/list/status/diff/abort работают по scope; send/set_model/set_agent требуют managed/allowed + точного совпадения policy; при изменении конфига старые сессии перестают совпадать |
| Существующая native-сессия, добавленная в `allowedSessionIds` | Политику не меняем; остаётся то, что уже было в `session.permissions`/агенте | Обычно как Desktop-сессия (`[]` или правила агента) либо с мутациями плагинов (например, browser grant). Точного совпадения с Gateway policy нет | Read/list/get по scope; abort для managed/allowed без policy match; send/model/agent требуют точного policy match → на практике нужно либо создать Gateway-сессию, либо явно изменить её permissions (см. ниже) |

Живая сводка существующих сессий (без заголовков/содержимого) подтвердила сосуществование: обычных сессий с пустым списком permissions, сессии с browser+skill allow, Gateway-сессий с устаревшими `bash`-правилами и сессии с одним `deny */*`.

### 4.2. Откуда различия

1. Gateway для своих сессий **явно передаёт** `permissions` в `POST /api/session`; OpenCode не смешивает их с agent permissions, а добавляет **после** них (last-match-wins).
2. Baseline Gateway — `deny */*` первым правилом; поэтому всё, что не перечислено явно, полностью запрещено и скрыто (`isActionDenied`).
3. Текущая конфигурация проекта явно ставит `edit * ask` и `shell * ask`, что и вызывает подтверждения при каждом редактировании/команде.
4. Старые Gateway-сессии сохранили старые правила с `bash`; Gateway не мигрирует `session.permissions`, поэтому `shell` для них не разрешён, а policy match не проходит после изменения конфига.
5. Browser plugin при attach меняет `session.permissions` (добавляет/убирает `browser`/`skill browser`), поэтому точное сравнение массива в Gateway ломается на время/после browser-сессии.
6. Agent permissions и config правило применяются к сессии только если session-правила их не перекрывают; Gateway baseline `deny */*` перекрывает все allow из конфига/агента, а session allow может перекрыть agent deny (например, `plan`).

### 4.3. Обязателен ли собственный policy Gateway; наследование и изменение существующих сессий

- **Нет, Gateway не обязан формировать отдельную политику.** Он может не передавать `permissions` при создании (тогда сессия наследует штатную политику агента/конфига OpenCode) и не требовать policy match. Минус: агент получает и все «служебные» возможности OpenCode (`opencode_session_*`, поиск по другим проектам, automation, machine, browser и т.п.), которые сейчас baseline Gateway скрывает; граница проекта Gateway перестаёт быть границей действий агента (она и сейчас не является OS-границей, но перестаёт ограничивать и набор инструментов).
- **Политика на уровне проекта OpenCode** возможна нативно: `opencode.json`/`.opencode` проекта поддерживает `permissions` (и `agents.<id>.permissions`), правила загружаются для этого Location и добавляются всем агентам; можно задать отдельно для каждого проекта. Но:
  - session-правила, заданные при создании Gateway-сессии (особенно `deny */*`), перекрывают эти проектные allow-правила;
  - изменение проектного конфига влияет на существующие сессии, у которых нет перекрывающего session-правила (agent permissions читаются заново), а сессии с session override сохраняют старый эффект;
  - Gateway тогда зависит от того, как OpenCode вычисляет policy, и не может гарантировать одинаковый результат при наличии плагинов/hooks/managed policies.
- **Изменять разрешения существующей сессии** в v2.6.7 можно: полный OpenAPI/обработчик поддерживает `PATCH /api/session/:sessionID` с полем `permissions` (и `metadata`), `session.setPermissions` обновляет БД и публикует `session.permissions`; это применяется к последующим проверкам прав, в том числе в уже идущей сессии (ожидающий pending-запрос при этом не пересчитывается автоматически). Отдельного UI-редактора session.permissions в исходниках не найдено; browser plugin и plugin API используют этот же механизм.
  - Замечание: в закреплённом R1-подмножестве Gateway этой операции не было, но в полном API v2.6.7 она есть.
- **Что происходит с существующими Gateway-сессиями после изменения `projects[].permissions`:** их `session.permissions` не обновляются автоматически; при следующем write/model/agent Gateway сравнивает сохранённый массив с новой политикой, получает несовпадение и возвращает `SCOPE`; read/list/status/diff и abort (abort без policy match) продолжают работать. Для продолжения нужна явная операторская процедура обновления permissions (сейчас не реализована) или новая сессия.
- **Подмена через MCP-аргументы:** текущие схемы инструментов Gateway не принимают `permissions`; `createSession`/`set_agent`/`set_model` используют только доверенный `project` из конфига и проверяют доступность агента/модели; accessor сравнивает native policy и игнорирует неизвестные поля. Это подтверждено тестами (`tests/stage5/capabilities.test.ts`, включая «prevents MCP arguments from widening policy»). Однако если агенту разрешить shell/Code Mode с `opencode://` API или прямой доступ к файлам/БД, он сам может изменить конфиг/сессию в пределах прав пользователя ОС — это ограничение модели доверия, а не MCP-аргументов.

---

## 5. Варианты архитектуры

### A. Gateway наследует штатную политику OpenCode

- **Автономность:** максимальная, как у Desktop; `build` сразу разрешает edit/shell/прочие tools, кроме env-ask и browser-deny.
- **Безопасность:** ниже, чем у явной политики: агент получает весь набор инструментов OpenCode, включая `opencode_session_*` (поиск/чтение/промпт других сессий и проектов), automation, machine, artifacts, MCP, browser (если прикреплён), shell с полным доступом пользователя ОС. Это не изоляция проекта; доверие равно доверию к локальному coding-агенту.
- **Подтверждений:** почти нет; env ask и artifact_publish (ask по умолчанию) могут остановить задачу при закрытом Desktop.
- **Удобство эксплуатации:** высокое; одна политика OpenCode для Desktop и Gateway, нет дублирования и drift; проектная настройка — в `opencode.json` проекта.
- **Совместимость с существующими сессиями:** лучшая; обычные Desktop-сессии уже наследуют agent/config policy, browser-мутации не ломают проверку.
- **Сложность:** низкая (убрать формирование/сравнение policy в Gateway), но потребуется изменить SPEC/ожидания безопасности и тесты stage 5/4.
- **Закрытый Desktop:** работает, пока действия разрешены политикой; редкие ask (env и т.п.) блокируют задачу без человека.

### B. Gateway явно задаёт политику проекта (текущая модель, но с исправленным содержимым)

- **Автономность:** настраиваемая; если в `projects[].permissions` явно разрешить `read/edit/shell/glob/grep/webfetch/websearch/skill/subagent/...`, агент работает автономно. Текущая конфигурация с `ask` для edit/shell — главная причина остановок; baseline deny-all скрывает остальные инструменты.
- **Безопасность:** выше и предсказуемее для ChatGPT-сценария: можно оставить запрещёнными cross-session/automation/browser/machine/artifact/MCP/image-video и т.д.; но shell всё равно даёт доступ уровня пользователя, deny-списки не sandbox; session allow может перекрыть agent deny (plan/explore).
- **Подтверждений:** определяется политикой; для закрытого Desktop лучше `allow`/`deny` вместо `ask`, потому что `ask` блокирует задачу навсегда (MCP reply не экспонируется). Если нужен ask — нужен проверенный человеком канал ответа или открытый Desktop.
- **Удобство эксплуатации:** среднее: больше настроек и понимания action/resource, нужно синхронизировать имена действий с OpenCode (например, `shell`, не `bash`), следить за drift.
- **Совместимость с существующими сессиями:** плохая при точном сравнении массива: `allowedSessionIds` не работает для обычных Desktop-сессий без явного PATCH permissions; старые Gateway-сессии после изменения политики блокируются; browser-плагин мутирует session.permissions. Нужно либо ослабить/изменить проверку (например, сравнивать эффективную политику и/или явно обновлять сессию оператором), либо принять, что старые сессии требуют новой.
- **Сложность:** средняя/высокая: уже есть валидация/создание/сравнение; потребуется решить вопрос adoption/update существующих сессий, миграции старых `bash`-правил, учета agent permissions и browser-мутаций.
- **Закрытый Desktop:** автономно при `allow`; `ask` блокирует; список pending доступен, ответа через Gateway нет.

### C. Несколько режимов/профилей разрешений

Например, именованные профили в доверенном конфиге Gateway: `autonomous-dev` (редактирование/shell/поиск/сеть/субагенты разрешены; опасные/внешние инструменты запрещены), `review-only` (read/glob/grep, остальное deny), `interactive-ask` (часть действий ask для работы с открытым Desktop), `inherit` (режим A, штатная политика OpenCode). Выбор профиля — только оператором в конфиге проекта/сессии, не MCP-аргументом.

- **Автономность:** максимальная гибкость: autonomous-dev закрывает основную цель, review-only — ревью/чтение, inherit — совместимость с Desktop.
- **Безопасность:** явные границы для каждого сценария; можно держать опасные инструменты запрещёнными по умолчанию; `review-only` всё равно ограничен только permission-правилами (не OS sandbox).
- **Подтверждений:** зависит от профиля; autonomous-dev — почти без подтверждений; interactive-ask — с подтверждениями.
- **Удобство эксплуатации:** выше для повторяющихся сценариев, но появляется новая сущность (профили), нужны понятные названия, документация, валидация, диагностика «какой профиль применён».
- **Совместимость с существующими сессиями:** как в B (проверка/обновление policy), плюс `inherit` решает Desktop-совместимость; смена профиля для старой сессии требует явного PATCH/новой сессии.
- **Сложность:** наибольшая: конфиг-схема, тесты на комбинации, миграция/отображение профиля в capabilities/health, риск рассинхронизации.
- **Закрытый Desktop:** как B; ask-профили зависят от открытого Desktop.

**Вывод для обсуждения:** вариант A проще и совместимее, но даёт агенту больше возможностей обхода границы проекта через служебные инструменты OpenCode. Вариант B (исправленная явная политика) лучше соответствует продукту «ChatGPT управляет разработкой» и позволяет оставить опасные/внешние инструменты под запретом; его главные проблемы — содержимое текущей политики (ask вместо allow для обычной разработки), обработка существующих сессий и хрупкое точное сравнение. Вариант C полезен, если владельцу нужны разные сценарии (автономная разработка, read-only ревью, Desktop-совместимость); начинать разумно с B с рекомендованным профилем `autonomous-dev` и, при необходимости, добавить `inherit`/`review-only` как профили.

---

## 6. Таблица для согласования с владельцем

Ниже — рекомендации, а не автоматически принятые решения. «Текущее поведение» указано для текущей рабочей конфигурации Gateway и штатного Desktop `build`; окончательный выбор — за владельцем.

| Permission action | Назначение | Текущее поведение | Рекомендуемое поведение | Риски и ограничения |
|---|---|---|---|---|
| `read` | Чтение файлов/каталогов | Desktop build: `allow *`, env ask. Gateway: `allow *`, `*.env`/`*.env.*` ask, `*.env.example` allow | `allow *`; для секретов (`*.env`, `*.env.*`, ключи) — `ask` при открытом Desktop или `deny` в полностью закрытом режиме; `*.env.example` allow | `grep`/`shell` могут обойти read-ограничения; read не заменяет DLP |
| `edit` | Создание/изменение/удаление файлов, patch, worktree remove, экспорт браузера | Desktop: allow. Gateway: **ask** | `allow *` для автономной разработки доверенного проекта; при желании — `ask`/`deny` для чувствительных путей или режима ревью | Нет отката на уровне permission; возможна потеря/порча файлов; shell тоже может писать |
| `external_directory` | Доступ к файлам/каталогам вне проекта через file tools, shell workdir/cd, move | Desktop: allow (`*/*`). Gateway: **deny** (baseline) | `deny` для headless-сессий (быстрый отказ вместо зависания) или `ask` для интерактивных; явно разрешать только нужные рабочие каталоги/worktree | Не защищает от shell с абсолютными путями; нужен для работы вне project dir |
| `glob` | Поиск файлов по маске | Desktop: allow. Gateway: **deny** (baseline) | `allow` (нужен для навигации по проекту) | Раскрывает имена/структуру файлов; не ограничивает чтение |
| `grep` | Поиск по содержимому файлов | Desktop: allow. Gateway: **deny** (baseline) | `allow` для обычной разработки; для параноидального режима `deny` или ограничение стратегии | Может вернуть содержимое `.env`/секретов даже при `read` ask/deny; не проверяет `read` на каждый файл |
| `shell` | Терминал: сборка, тесты, Git, установка зависимостей | Desktop: allow. Gateway: **ask**, плюс deny-список для sudo/runas/…; старые сессии с `bash` → скрыт | `allow` для автономной разработки в доверенном проекте (иначе автономность невозможна); либо `ask` с открытым Desktop / отдельный профиль; deny-список оставить только как дополнительный барьер | Не OS sandbox: полный доступ пользователя к файлам/сети/процессам; deny-список обходится обёртками/скриптами; дочерние процессы не контролируются; elevation должен оставаться ручным |
| `webfetch` | HTTP(S)-запросы | Desktop: allow. Gateway: **deny** | `allow` (документация, API, зависимости) или allowlist доверенных сайтов; для строгого режима — `deny` | Эксфильтрация данных/промпт-инъекции; URL с секретами; редиректы проверяются, но контент недоверенный |
| `websearch` | Поиск в интернете | Desktop: allow. Gateway: **deny** | `allow` (нужен для актуальной документации) или `deny` в офлайн-режиме | Утечка запросов/данных провайдеру; недоверенный контент |
| `skill` | Загрузка инструкций skill | Desktop: allow, browser skill deny. Gateway: **deny** | `allow` (skills — штатный способ давать инструкции); `skill browser` оставить deny вне browser attach | Skill может содержать инструкции на опасные действия, но исполнение всё равно проходит через permissions других tools |
| `question` | Вопрос/форма пользователю | Desktop build: allow; general deny. Gateway: **deny** | `allow` только если Desktop открыт/человек доступен; в полностью headless-режиме `deny`, чтобы не зависать на форме | При закрытом Desktop форма ждёт бесконечно; Gateway не отвечает на формы |
| `todowrite` | Обновление todo-списка | Desktop: allow (если flag `todo` включён); Gateway: deny | `allow` (безопасная книга учёта) при включённом flag; иначе не актуально | Регистрируется только opt-in; не влияет на код |
| `subagent` | Запуск/продолжение субагента | Desktop build: allow; Gateway: **deny** | `allow` для параллельной разработки/исследования в рамках того же проекта; ограничить модель/глубину/бюджет | Наследует session permissions родителя; возможны расходы/лишние действия; explore фактически имеет shell |
| `execute` | Code Mode JavaScript | Desktop: allow; Gateway: **deny** (Code Mode выключен, code-mode tools становятся прямыми) | `allow`, если нужен Code Mode/скрипты; иначе `deny` (это отключает `execute`, но не запрещает отдельные tools) | Нет собственного runtime-подтверждения; `ask` для `execute` ничего не спросит; внутри доступны `tools.*`, `fetch`, `Bun` с их permissions; сложнее аудит |
| `generate_image` | Генерация изображений | Desktop: allow; Gateway: **deny** | `ask` или `deny`; `allow` только для явных задач и доверенной модели | Платные вызовы, внешние провайдеры, запись файлов; `ask` при закрытом Desktop зависнет |
| `generate_video` | Генерация видео | Desktop: allow; Gateway: **deny** | `ask` или `deny`; `allow` только при необходимости | То же + более дорогие/долгие задачи |
| `artifact_publish` | Публикация артефакта во внешний сервис | Desktop: ask (wildcard allow не действует, правила нет); Gateway: **deny** | `deny` или `ask` (только осознанное подтверждение); `allow` — только явным exact-правилом, если владелец хочет авто-публикацию | Внешняя публикация данных; wildcard `allow` не помогает; для работы инструмента также нужен allow его tool-id (`opencode_artifact_create/update`) |
| `automation_create/update/list/pause/resume/delete` | Отложенные/повторяющиеся задачи (prompt/shell/code) | Desktop build: allow (подмножество операций); Gateway: **deny** | `deny` по умолчанию; `ask`/`allow` только если владелец сознательно хочет планировщик | Shell-автоматизация после одобрения при создании выполняется без повторной проверки; code получает unattended allow; возможны действия без Desktop; persistent |
| `opencode_session_create/prompt/search/read/rename/move/interrupt` | Управление другими сессиями OpenCode | Desktop build: allow; Gateway: **deny** | `deny` для Gateway-сессий (сохраняет границу проекта и не даёт читать/менять другие треды); `allow` только для осознанного cross-session workflow | Обходит Gateway scope: чтение любых проектов, промпт/создание в других каталогах, прерывание/перемещение; нет runtime assert |
| `opencode_worktree_create/list/remove` | Git worktree | Desktop: allow; Gateway: **deny** (remove идёт как `edit`) | `allow`, если используется workflow worktree; `remove` контролируется через `edit`; иначе `deny` | Создание/удаление файлов; local environment только |
| `opencode_models` | Каталог моделей/цен | Desktop: allow; Gateway: **deny** | `allow` (read-only, полезно для выбора модели) либо наследовать выбор через Gateway `opencode_capabilities` | Раскрывает каталог провайдеров; не меняет состояние |
| `opencode_list_mcp_events/list_mcp_resources/read_mcp_resource` + `opencode_watch_mcp_event` | Доступ к MCP-ресурсам/событиям | Desktop: allow (если MCP есть); Gateway: **deny** | `deny` по умолчанию; точечно `allow` для доверенных MCP-серверов/ресурсов (resource учитывает server/uri) | Внешние данные/побочные эффекты; `read_mcp_resource` может передать конфиденциальные данные в контекст; watch может будить сессию |
| `browser` (+ `skill browser`) | Управление браузером Desktop | Desktop: **deny** всем агентам; attach добавляет session allow (мутирует session.permissions). Gateway: **deny** | Оставить `deny` по умолчанию; разрешать только осознанным attach в Desktop; не добавлять browser allow в Gateway policy без необходимости | Сильные побочные эффекты (клики, ввод, evaluate, загрузка/выгрузка файлов); мутирует session.permissions и ломает точное сравнение policy Gateway; браузер может работать с залогиненными сайтами |
| `machine_forward` + `machine_*` | Работа с paired-машинами, проброс портов, копирование | Desktop: allow (при flag `machines`); Gateway: deny | `deny`, если paired-машины не используются; иначе точечно `allow` для нужных машин/портов | Передача файлов/порт-форвардинг между машинами; только при flag `machines` |
| `cd` | Смена cwd сессии | Desktop: allow (flag `machines`); Gateway: deny | `allow` внутри проекта при использовании `cd` (внешний каталог всё равно требует `external_directory`) или `deny`, если не нужно | Меняет поведение последующих tools; нет runtime assert |
| `cancel` | Отмена фоновых задач Code Mode | Desktop: allow (при full Code Mode); Gateway: deny | `allow`, если используется full Code Mode/фоновые задачи; иначе `deny` | Нет runtime assert; `ask` не спросит; отменяет только свою работу |
| `classify` | Классификация текста моделью | Desktop: allow при наличии decision-модели; Gateway: deny | `deny` или `allow` только при явной потребности | Платный вызов модели; нет runtime assert; `ask` не сработает |
| `structured_output` | Внутренний результат Code Mode `agent()` | Добавляется allow дочерним сессиям | Не настраивать вручную; оставить штатное поведение | Служебный action; вне Code Mode-агента инструмент скрыт |
| `<server>_<tool>` (MCP) | Динамические инструменты MCP-серверов | Desktop build: allow `*/*`; Gateway: **deny** (baseline; MCP сейчас не настроен) | `deny` по умолчанию; явный `allow`/`ask` для конкретной пары server/tool после проверки сервера | Ресурс всегда `*`, аргументы не ограничиваются правилами; внешние побочные эффекты/утечки; действие не равно имени сервера с точкой |
| Действия сторонних плагинов | Инструменты/проверки, добавляемые плагинами | Непредсказуемы; текущий superpowers tools не добавляет; Gateway baseline скрывает всё, что не разрешено | `deny` по умолчанию; `allow` только после аудита плагина и его permission-хуков | Плагин — доверенный код; может добавлять tools, hooks и менять agent permissions; action-имена могут быть динамическими |
| `console_watch_*` | Watches OpenCode Console | В текущем профиле не активны; Gateway deny | `deny`, если Console watches не используются; иначе точечно `allow` для доверенного Console | Внешние события могут будить сессию; регистрируются только при Console-соединении и flag |

Примечание к таблице: для действий без runtime `permission.assert` (`cancel`, `cd`, `classify`, `opencode_session_*`, `automation_list/pause/resume/delete`, `machine_list/unforward`, `opencode_artifact_read/delete`, `console_watch_*`) значение `ask` не приведёт к вопросу — инструмент либо доступен (`allow` или `ask` проходят фильтр), либо скрыт (`deny`). Для них рекомендуется выбирать `allow`/`deny` осознанно.

---

## 7. Диагностика текущего подключения (read-only)

Проверено без перезапуска процессов и без изменения конфигурации/инфраструктуры.

| Проверка | Результат |
|---|---|
| Рабочий Gateway | Процесс запущен, слушает loopback; `GET /health` → `200 {"ok":true}`; старт после последнего перезапуска, конфигурация загружена (OAuth2, один проект) |
| Локальный OAuth metadata Gateway | `GET /.well-known/oauth-protected-resource` и `/.../mcp` → `200`, JSON соответствует настроенному resource/issuer/scopes/`bearer_methods_supported:["header"]` |
| Локальный MCP без Authorization | `POST /mcp` → `401`, корректный `WWW-Authenticate: Bearer resource_metadata="<настроенный внешний metadata URL>"` |
| Локальный MCP с заведомо неверным токеном | `401`, challenge с `error="invalid_token"` (не 500/-32603) |
| Штатный OpenCode backend (общий с Desktop) | `GET /api/info` → `200`, версия `2.6.7`, `persistentPty: true`; `/api/agent` → `200`; `/api/model` → `200`; `/api/config` → `200`; `/api/permission/saved` → `200 {"data":[]}` |
| Auth0/issuer | OIDC metadata и JWKS URL отвечают `200`; сеть до авторизационного сервера есть |
| Внешний HTTPS endpoint | DNS резолвится; HTTPS-запросы к `/.well-known/oauth-protected-resource` и `POST /mcp` возвращают **HTTP 503 Service Unavailable** с HTML-страницей Apache 2.4.58 (Ubuntu). Запросы до Gateway не доходят |
| SSH/туннель | PID туннеля, записанный в `working-info.json`/`temporary stage7 tunnel.pid`, сейчас отсутствует. Активные SSH-процессы являются дочерними процессами Desktop и обслуживают другие подключения, не Gateway. Процессов cloudflared/tailscale/nginx/иного туннеля для Gateway не найдено |
| Логи | У OpenCode есть лог (`opencode.log`), но в нём нет свежих запросов Gateway/MCP; Gateway пишет только в stdout (`console.log`), постоянного файла лога Gateway нет |

**Вывод:**

1. Локальная цепочка **Gateway → OpenCode backend** здорова: Gateway отвечает на health, metadata и auth-challenge; backend 2.6.7 доступен и отдаёт нужные API; OAuth-провайдер доступен.
2. Текущая недоступность для ChatGPT находится **до Gateway**: внешний Apache отдаёт 503, а процесс туннеля, который ранее обеспечивал доступ к локальному Gateway, отсутствует. Пока туннель/маршрут не восстановлен, ChatGPT не может получить metadata/token flow или выполнить `initialize`/`tools/call`; это объясняет ошибку подключения/`-32603` на стороне клиента.
3. Сам Gateway возвращает `-32603` только в аварийных ветках транспорта (`http.ts`: исключение в `transport.handleRequest`/Express, либо общий 500). Обычные ошибки инструментов, включая недоступность backend в `bridge_health`, перехватываются `safeTool` и возвращаются как структурированный `isError: true`, а не `-32603`. Воспроизвести `-32603` на живом аутентифицированном вызове без действующего внешнего маршрута и без использования реального OAuth-токена нельзя; после восстановления туннеля стоит проверить `initialize` → `tools/list` → `tools/call bridge_health` и при сохранении ошибки посмотреть stdout процесса Gateway.

Ничего не перезапускалось, туннель не поднимался, конфигурация и сессии не менялись.

---

## 8. Оставшиеся неопределённости и что проверить перед реализацией

1. **Аутентифицированный MCP-вызов** локально не проверялся валидным OAuth-токеном (только metadata, 401 без/с неверным токеном и исходники). После восстановления внешнего маршрута нужно подтвердить реальный `initialize`/`tools/list`/`tools/call bridge_health` и, если `-32603` повторится, зафиксировать stdout/окружение Gateway.
2. **Причина смерти туннеля** и точная схема Apache → tunnel → Gateway на стороне VPS не проверялись (нет доступа/не меняем инфраструктуру); известен только факт 503 и отсутствие записанного tunnel PID. Нужно решение владельца о восстановлении маршрута.
3. **PATCH session.permissions** подтверждён по исходникам/OpenAPI v2.6.7, но живьём не применялся (запрещено менять native permissions). Перед реализацией adoption/обновления существующих сессий проверить на изолированной сессии: событие `session.permissions`, поведение активной/ожидающей сессии, формат ответа и взаимодействие с browser plugin.
4. **Точное поведение `ask` при закрытом Desktop** (ожидание без таймаута, восстановление после открытия Desktop, потеря pending после рестарта) выведено из исходников; отдельный live-сценарий с полностью закрытым Desktop и pending ask не выполнялся.
5. **Windows `cmd.exe`**: отдельного CMD-сканера нет, используется POSIX-режим; степень ложных allow/deny для CMD-синтаксиса не проверялась. Если владелец планирует использовать CMD как shell, нужны отдельные тесты/решение.
6. **Непрозрачные shell-конструкции и обходы deny-списков** (алиасы, обёртки, скрипты, `cmd /c`, `Invoke-Expression`, переменные, запуск сторонних интерпретаторов) в основном подтверждены исходниками/тестами OpenCode, но не исчерпывающим пентестом. Не считать deny-список гарантией безопасности.
7. **UI управления сохранёнными approvals**: в исходниках v2.6.7 не найдено страницы/команды для просмотра/редактирования `permission.saved`; подтверждён только HTTP API. Возможно, в собранном Desktop есть иной UI-плагин/скрытая страница — нужно проверить вручную в конкретной сборке, если это важно для эксплуатации.
8. **Флаги доступности инструментов** (`todo`, `artifacts`, `machines`, `sqlite_fts`, `console_watches`, `full_codemode`, `codemode_agents`): `/api/experimental/flag` отдаёт только UI-флаги; часть значений выведена из исходников/defaults. Перед фиксацией политики стоит проверить фактический набор инструментов в конкретной сессии/сборке (например, через временную тестовую сессию/контролируемый запрос) без платных LLM-вызовов, если это возможно.
9. **Взаимодействие session permissions с agent permissions**: перекрытие `plan`/`explore` агентских deny через session allow подтверждено кодом, но не проверялось живым вызовом; это надо учитывать при выборе policy и, возможно, покрыть тестом перед реализацией.
10. **Секреты и `grep`**: вывод о том, что `grep` может вернуть содержимое `.env` при `read` ask/deny, следует из того, что инструмент проверяет только action `grep` и `external_directory`, не вызывая `read` на найденные файлы; живой тест на реальных секретах не проводился и не нужен — достаточно считать это ограничением политики.
