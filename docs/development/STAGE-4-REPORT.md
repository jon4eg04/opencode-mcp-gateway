# Этап 4: асинхронные задачи, состояние и история

Статус: **реализовано в рамках этапа 4** на ветке `v2/windows`, включая исправления независимого ревью и ограниченную live-приёмку с DeepSeek через изолированный профиль OpenCode. Этап 5 не начат.

Коммиты этапа:
- `939fa9c` — остаточные замечания этапа 3;
- `a7f674e` — первоначальная реализация этапа 4;
- `ce5a2e2` — исправления по ревью, уточнение capabilities/инструкций; live-отчёт — следующим docs-коммитом.

## 1. Исправления по независимому ревью (коммит `ce5a2e2`)

### 1.1. Авторизация interrupt

- Введён единый `assertControlledSession(project, session)` для управляющих операций (`opencode_send_message` и `opencode_abort`): требуется Gateway-managed metadata marker **или** явный `projects[].allowedSessionIds`, а также точная restrictive policy `[{action:"*",resource:"*",effect:"deny"}]`.
- `opencode_abort` больше не доступен для read-only/неразрешённых сессий; при этом interrupt остаётся отдельной control-операцией вне per-session write lock/guard и доступен для остановки собственной ранее разрешённой активной задачи.
- Регрессии: read-only сессия и allowlisted-сессия с несовместимой policy отклоняются `SCOPE` без native interrupt; managed/allowlisted с deny policy разрешены; abort во время удерживаемого write guard не блокируется.

### 1.2. Корреляция статусов

- `readStatusSnapshot` использует native порядок массива сообщений (ответ `order:"desc"` разворачивается без сортировки по timestamps), поэтому одинаковые timestamps и порядок событий сохраняются.
- Turn-specific состояние (`succeeded`/`failed`/`interrupted`/`running`/`waiting_permission`/`needs_input`) привязывается только к сообщениям внутри turn конкретного user message до следующего user message. Если у более старого message уже есть более новый turn, session-wide active/permission/form не приписываются старому turn — возвращается `unknown`.
- Partial history: отсутствие user в ограниченной странице при наличии `cursor.next` не трактуется как `idle`; возвращается `unknown`. Если target не найден в ограниченной истории — также `unknown`.
- Снимок состояния формируется так, что active/inbox/permission/form запрашиваются до финального чтения истории; тест с изменением состояния между запросами подтверждает, что появившийся новый user turn не позволяет приписать его состояние старому messageId.
- Сценарии покрыты: последовательные user messages, незавершённый старый turn + новая активная задача, pending permission/form другого turn, одинаковые timestamps, частичная история, изменение состояния между backend-запросами.

### 1.3. Определение занятости

- `hasUncertainTurn` больше не делает вывод по last-20 без проверки полноты: отсутствие user на неполной странице (`cursor.next != null`) считается неопределённым состоянием (`BUSY`). Бесконечный обход истории не выполняется — одна ограниченная страница.
- Перед отправкой дополнительно проверяются pending permissions и forms; при любом pending запросе или неопределённом/незавершённом turn новая задача не отправляется (`BUSY`).
- Регрессии: старая незавершённая история за пределами последних 20 сообщений, pending permission, pending form — все дают `BUSY` без prompt POST.

### 1.4. Idempotency и reconciliation

- `lookupNativeMessage` проверяет native ID, sessionID inbox-item (ошибка несовпадения — `PROTOCOL`), тип сообщения и delivery; steered inbox item (`delivery:"steer"`) не принимается за подтверждённый `queue`-запрос (`VALIDATION`).
- Конфликтующая payload (текст/тип/delivery/другая сессия) не превращается в успешное восстановление.
- При timeout/5xx/исчерпании operation deadline или request budget во время reconciliation возвращается `TIMEOUT_OR_UNKNOWN` с сообщением «Message delivery is unknown; retry with the same requestId»; автоматических повторов POST нет.
- Регрессии: steered inbox, mismatched inbox sessionID, mismatched prompt response session, исчерпание deadline во время reconciliation.

### 1.5. Длинная история

- `OpencodeClient` отдельно распознаёт превышение bounded response limit; `getMessages` выполняет адаптивное получение первой страницы: при слишком большом ответе уменьшает backend `limit` (20→10→5→1) без изменения пользовательского контракта и без повторов мутаций.
- Если даже одно сообщение (включая большие reasoning/tool payloads) не помещается в безопасный backend-лимит, возвращается явная ошибка `UNSUPPORTED` («History message exceeds the safe response limit…»), а не обрезанный/скрытый результат.
- Общий видимый текст страницы ограничен 32 KiB (в пределах SPEC 128 KiB) с адаптивным per-message лимитом; в тестах проверен суммарный сериализованный MCP-результат ≤128 KiB, включая страницу из 50 сообщений.
- Усечение выполняется по code points UTF-8 без разрыва многобайтовых символов; проверена валидность строки без `U+FFFD` на emoji.
- В visible text редактируются известные секреты Gateway/backend (bearer token и Basic password, сортировка по длине) заменой на `[REDACTED]`; reasoning/tool payloads/metadata/credentialID по-прежнему не выдаются.
- Cursor handles остаются opaque и привязанными к project/session/limit/filter; при превышении лимита на continuation возвращается явная ошибка ограничения.

## 2. Capability и документация

- `bridge_health` теперь возвращает `capabilities` как список объектов `{ id, available, verification: "live" }` для фактически доступных возможностей (`project_registry`, `opencode_v2_info`, `session_list_get_create`, `session_send_message_async`, `session_status`, `session_messages`, `session_abort`) и отдельный `limitations` с ограничениями по policy/allowlist, interrupt только своего процесса, отсутствию MCP-approval permissions/forms и незавершённой GUI Desktop приёмке.
- Описания `opencode_*` инструментов и `MCP-INSTRUCTIONS.md` уточняют ограничения: read-only не даёт write/control, acceptance ≠ completion, BUSY/partial/unknown правила, abort не блокируется write guard, approvals только в OpenCode UI, bounded/redacted history.

## 3. Live-приёмка реального OpenCode 2.6.7 с DeepSeek

Изолированный Windows-профиль OpenCode с авторизацией владельца (credentials не копировались и не выводились), отдельный disposable-проект, loopback, случайный Basic-пароль. Модель: `opencode-go/deepseek-v4.1-flash`. Прогон через реальный MCP HTTP endpoint/tools (`startHttpServer` + MCP SDK client), не через прямой accessor.

**Реально выполнено LLM-задач: 3** из разрешённых 4 (Test 1, Test 3, Test 4). Test 2 и Test 5 дополнительных платных вызовов не делали.

| Тест | Результат |
|---|---|
| **1. Успешная задача** | `opencode_create_session` создал native `ses_...`; `opencode_send_message` вернул `accepted:true, delivery:"queue", resume:true, messageId:"msg_..."`; `opencode_get_session_status` дал `succeeded/idle_marker`, `outcome:"succeeded"`; `assistantMessageId` совпал с assistant-сообщением `LIVE_OK_1`, target messageId совпал; `get_messages` вернул фактический ответ `LIVE_OK_1`. |
| **2. Повтор и восстановление** | Повтор того же `requestId`/text вернул тот же native messageId (`reconciled:true`), новых сообщений/LLM-вызова нет. После перезапуска только Gateway состояние `succeeded` и история сохранились; повтор `requestId` снова вернул тот же messageId без дубля. |
| **3. Restrictive permission policy** | Сессия имела native permissions `deny */*`; модель попыталась выполнить запись (в visible text присутствовала попытка вызова `write` с `permission_probe.txt`), но файл в disposable-проекте не создан (`fileExistsAfter:false`), pending permissions `0`, native tool parts/execution events отсутствуют; terminal state `succeeded` (turn модели). Это подтверждает, что запрещённая запись не выполнена и инструмент не был исполнен, но не является native `permission_denied` событием: под deny-all политикой инструмент вообще не дошёл до исполнения. |
| **4. Interrupt активной задачи** | До abort наблюдалось `running/active`; `opencode_abort` вернул `interrupted:true, outcome:"interrupted"`; последующий статус — `interrupted/idle_marker`, `evidence.targetMessageId` совпал с отправленным messageId. |
| **5. Failed outcome** | Без платного вызова: в изолированном профиле создана native session с managed marker, deny policy и несуществующей моделью `opencode-go/definitely-missing-model…`; Gateway `send_message` принял сообщение, статус дал `failed/idle_marker`, `outcome:"failed"`, target messageId совпал, idle marker присутствует. |

### Наблюдения/расхождения с mock/контрактом

- Реальный `GET /api/session/{id}/message?order=desc` возвращает историю newest-first (assistant раньше user); это согласуется с OpenAPI order и учтено в status-корреляции, которая разворачивает native порядок без сортировки по timestamp.
- В Test 3 модель сгенерировала попытку tool-call как текст (`<tool_call>…`), а не native tool part; OpenCode не выполнил запись и не создал permission request. Это показывает эффект deny-all на уровне недоступности/неисполнения инструмента, но не даёт native permission-dened event; ограничение зафиксировано.
- Остальные проверенные формы ответов/коды (`/api/info`, `/api/session`, `/prompt`, `/inbox`, `/message`, `/active`, `/permission`, `/form`, `/interrupt`) совпали с закреплённым OpenAPI v2.6.7; Gateway-схемы приняли реальные ответы без ослабления.

## 4. Проверки

- `pnpm run validate` — exit 0: **26 test files, 146 passed, 1 skipped**; production/test typecheck и build успешны.
- `tests/stage4/review-fixes.test.ts`: RED→GREEN регрессии по всем пунктам ревью (abort auth/guard, корреляция/порядок/partial/race, busy partial+permission/form, steered/mismatch/deadline reconciliation, длинная история/oversize/redaction/UTF-8/размер MCP-результата, bridge_health capabilities/limits).
- CI Windows/Ubuntu × Node 20/26 — см. итоговый отчёт.
- Проверка кода/diff на секреты и персональные данные — совпадений нет.

### Что подтверждено реальным backend, а что только mock

- **Real OpenCode 2.6.7 + DeepSeek:** успешный async prompt → terminal `succeeded` с корреляцией по native messageId и фактическим ответом; повтор requestId и восстановление после рестарта Gateway без LLM; abort активной задачи (`running→interrupted`) с корреляцией; failed outcome по controlled invalid model без платного вызова; запрещённая файловая запись не выполнена под deny policy.
- **Только mock-контракт:** pending permissions/forms и approval flow (опасные reply-инструменты не экспонируются), длинная история/адаптивное уменьшение страницы/oversized single message/utf8/redaction, ambiguous reconciliation timeout/5xx и budget/deadline, параллельные write-запросы и BUSY-гонки, inherited/parent/fork provenance.

## 5. Ограничения и статус критериев

- Persistent queue/собственное хранилище истории отсутствуют; cursor handles в памяти процесса Gateway сбрасываются при рестарте, native sessions/messages и idempotency остаются в OpenCode.
- Защита от параллельных write другого Desktop-процесса native API не гарантирует; Gateway блокирует свои операции и предупреждает об этом.
- Redaction покрывает известные секреты Gateway/backend длиной ≥4 символов в видимом тексте; не является универсальной DLP-очисткой произвольного контента.
- **A2:** подтверждены compatibility check, bounded HTTP/response, typed errors, graceful unavailable/recovery, live OpenCode info/session endpoints.
- **A5:** подтверждены live async acceptance/native messageId/idempotency/status correlation/success/interrupted/failed/restart; mock-подтверждены pending/ambiguous/busy races. Статус — подтверждён с оставшимися ограничениями (внешний Desktop-процесс не детектируется).
- **A7:** restrictive deny-all policy создаётся и подтверждается native ответом; попытка записи в disposable-проекте не привела к созданию файла/native tool execution/pending permission. Полноценный native permission_denied event и approval/form flow live не подтверждены; инструменты одобрения не экспонируются. Статус — частично подтверждён.
- **A8:** работа через один native процесс OpenCode подтверждена live; GUI Desktop-приёмка в этот этап не входила и остаётся задачей этапа 7. Статус — частично подтверждён.
