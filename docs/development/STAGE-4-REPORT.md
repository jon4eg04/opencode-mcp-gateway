# Этап 4: асинхронные задачи, состояние и история

Статус: **реализовано в рамках этапа 4** на ветке `v2/windows` (mock/контрактные проверки и live-проверки без LLM пройдены). Этап 5 не начат. Остаточные замечания этапа 3 закрыты отдельным коммитом `939fa9c`; реализация этапа 4 — следующим коммитом.

## 1. Остаточные замечания этапа 3

- **Обязательная проверка совместимости backend:** `SessionAccessor` перед каждой операцией с сессиями (list/get/create/send/status/messages/abort) выполняет свежий `GET /api/info` через `OpencodeClient.getInfo()` с текущим operation deadline. Кеш успешной проверки между операциями отсутствует; после недоступности/восстановления совместимость проверяется заново. При неподдерживаемой версии backend операции с сессиями не выполняются; мутации не отправляются.
- **Provenance унаследованных сессий:** сессии с `parentID` или `fork` консервативно отклоняются с `SCOPE` и фильтруются из списка. История наследования/форков через неподтверждённые возможности v2 не раскрывается; поддержка форков вне R1 не добавлялась.
- **Общий бюджет операции:** у составной операции один абсолютный deadline (по умолчанию 15 с) и bounded request budget (по умолчанию 96 backend-запросов). Каждый backend-вызов получает оставшееся время до deadline, а budget расходуется на info, сессии, provenance, inbox/history/status и т.п. При исчерпании deadline/budget операция завершается `TIMEOUT_OR_UNKNOWN`; частичные/unverified данные не возвращаются как успешный результат.
- Regression tests: `tests/stage4/residual.test.ts`.

## 2. Дизайн и контракт инструментов

Добавлены MCP-инструменты:

| Инструмент | Вход | Результат |
|---|---|---|
| `opencode_send_message` | `projectId`, `sessionId`, `text`, обязательный `requestId` | Подтверждение принятия: `messageId`, `accepted: true`, `delivery: "queue"`, `resume: true`, `reconciled`; не финальный ответ |
| `opencode_get_session_status` | `projectId`, `sessionId`, опционально `messageId`, `waitMs` (0–5000) | `state`, `source`, безопасный `evidence`, `polling { waitedMs, attempts, timedOut }` |
| `opencode_get_messages` | `projectId`, `sessionId`, `limit` (1–50), `filter` (`all/user/assistant`), `cursor` | Видимые сообщения user/assistant, `nextCursor`/`previousCursor`, `hasMore`, `truncated` |
| `opencode_abort` | `projectId`, `sessionId` | `interrupted`, `outcome: interrupted/not_running`, `scopeWarning` |

Новые операции клиента: `sendPrompt`, `listInbox`, `listMessages`, `getMessage`, `getActiveSessionIds`, `listPermissionIds`, `listFormIds`, `interruptSession`. Все ответы валидируются runtime-схемами по OpenAPI v2.6.7; наружу отдаются только allowlisted безопасные DTO.

## 3. Отправка сообщений и идемпотентность

- `requestId` обязателен (1–128 символов `[A-Za-z0-9._:-]`) и детерминированно отображается в native `msg_...` ID (`msg_` + SHA-256 от `projectId` и `requestId`).
- В `POST /api/session/{id}/prompt` всегда явно передаются `delivery: "queue"` и `resume: true`; `steer` не используется.
- Автоматических повторов POST нет. Перед новой отправкой выполняется read-only проверка native ID в истории и inbox: повтор того же `requestId` с тем же текстом возвращает ту же принятую задачу без новой мутации; другой текст/тип/сессия отклоняются `VALIDATION`.
- При timeout/network error/5xx выполняется read-only reconciliation по native ID (GET message + inbox). Если сообщение найдено и payload совпадает — возвращается принятие с `reconciled: true`; если нет — `TIMEOUT_OR_UNKNOWN` с указанием повторить тот же `requestId`; POST не повторяется.
- Возвращается только факт принятия; финальный ответ модели в ответе send отсутствует.

## 4. Конкурентность и interrupt

- Общий для процесса Gateway `SessionAccessor` содержит `Set` активных write-операций по ключу `projectId + sessionId`. Stateless MCP-транспорт создаёт новый MCP server на HTTP-запрос, но использует тот же экземпляр `SessionAccessor` из runtime, поэтому блокировка не обходится.
- Перед отправкой отклоняются `BUSY`: параллельный write в ту же сессию, активная сессия в `/api/session/active`, непустой inbox, незавершённый/неопределённый последний turn без idle marker.
- Guard удерживается только на время MCP-вызова приёма, а не на всё время выполнения задачи; фоновая очередь/агенты Gateway не создаются.
- `opencode_abort` — отдельная управляющая операция вне write guard: вызывает `POST /api/session/{id}/interrupt?resume=false`, не блокируется на write lock и всегда возвращает `scopeWarning`, что interrupt относится только к процессу этого OpenCode; работа в другом процессе/Desktop не затрагивается.

## 5. Статусы, корреляция и polling

Состояния: `queued`, `running`, `waiting_permission`, `needs_input`, `succeeded`, `failed`, `interrupted`, `idle`, `unknown`.

- `queued` — target message в inbox; `waiting_permission`/`needs_input` — pending permission/form; `running` — сессия активна в текущем процессе; `idle` — нет активной работы/сообщений; `unknown` — недостаточно доказательств.
- Финальный результат подтверждается только idle marker, следующим за конкретным user message ID (в пределах turn до следующего user message). Предыдущий `outcome=succeeded`/старый idle не считается доказательством новой задачи.
- `evidence` содержит только безопасные поля: target/assistant/idle message IDs, outcome, counts inbox/permissions/forms, activeInProcess; reasoning/tool payloads/metadata не возвращаются.
- `waitMs` ограничен 5000 мс, число poll-попыток — не более 8; интервал адаптивный, timeout poll явно сообщается (`polling.timedOut`), вызов не удерживается до завершения всей задачи.

## 6. История сообщений

- Возвращаются только видимые user/assistant сообщения: для assistant берутся только части `type:"text"`; reasoning, tool states/payloads, system/synthetic/idle/model-switched metadata, credentialID и raw metadata не выдаются.
- Cursor — случайные opaque handles в bounded in-memory store (TTL 10 мин, максимум 512), привязанные к `projectId`, `sessionId`, `limit`, `filter`. Поддельный/просроченный или несовпадающий cursor — `VALIDATION`, другой проект — `SCOPE`; backend при отклонении не вызывается.
- Лимит страницы 50; общий видимый текст ограничен 128 KiB на вызов. Текст каждого сообщения дополнительно ограничивается так, чтобы весь набор сообщений страницы уложился в лимит; усечение явно отражается в `truncated` сообщения и страницы.

## 7. Permission policy и явный допуск

- Gateway-сессии создаются с native permissions `[{ "action":"*", "resource":"*", "effect":"deny" }]` и маркером в `metadata` (`opencode-mcp-gateway.managed=true/version=1`). При создании проверяется, что backend вернул этот маркер и точную политику; иначе — `PROTOCOL`.
- `opencode_send_message` разрешён только для сессии с точно совпадающей restrictive policy, если сессия помечена как созданная Gateway **или** её native ID явно указан владельцем в конфигурации проекта:
  ```json
  {
    "projects": [
      { "id": "project-a", "name": "Project A", "directory": "/abs/project-a",
        "allowedSessionIds": ["ses_existing_native_id"] }
    ]
  }
  ```
- Для существующих Desktop-сессий настройки/permissions не изменяются; несовместимая политика или отсутствие явного допуска — `SCOPE` до отправки. Инструменты самостоятельного одобрения permission/form не экспонируются.

## 8. Проверки

- `tests/stage4/residual.test.ts`: compatibility до операций, parentID/fork `SCOPE`, общий deadline и request budget.
- `tests/stage4/delivery.test.ts`: асинхронное принятие, native message ID, idempotency/конфликт payload, queue/resume, busy/parallel guard через два stateless MCP-соединения, все статусы и stale outcome, bounded polling, видимая история/пагинация/truncation/redaction, abort, permission policy/allowlist, ambiguous reconciliation, рестарт Gateway, scope.
- Полный `pnpm run validate` и CI 4/4 — см. итоговый отчёт.

## 9. Изолированная проверка реального OpenCode 2.6.7

Выполнен изолированный Windows-прогон `opencode.exe serve` на loopback с временными XDG-каталогами, случайным паролем и отдельным тестовым проектом; пользовательские сессии/конфигурация/процессы не затрагивались, LLM-вызовы не выполнялись, после прогона процесс остановлен и временные файлы удалены.

Подтверждено на реальном backend:

| Проверка | Результат |
|---|---|
| Создание сессии через GatewayAccessor с metadata marker и permissions | успешно; backend вернул marker и `permissions: deny */*` без искажений |
| `GET /api/session/active` | `{data:{}}`, 0 активных |
| `GET /api/session/{id}/permission` и `/form` | 0 записей, схемы приняты клиентом |
| `GET /api/session/{id}/message` | 0 сообщений |
| `POST /api/session/{id}/prompt` с `resume:false`, `delivery:"queue"`, native `msg_...` | `200`, вернулся тот же native ID и `delivery:"queue"` |
| Повтор того же prompt с тем же native ID/text | `200`, тот же ID/text, дубль не создан |
| Тот же native message ID в другой сессии | `409` conflict (native semantics подтверждена) |
| Inbox после queue-only prompt | 1 элемент с тем же native ID |
| `GET /api/session/{id}/message/{nativeId}` до доставки | `404` (inbox не входит в history) |
| `opencode_get_session_status` для queued message | `state:"queued"`, `source:"inbox"`, correlation по native ID |
| `opencode_get_messages` | 0 видимых сообщений, безопасный DTO |
| `opencode_abort` при idle | `interrupted:false`, `outcome:"not_running"` |

### Что подтверждено реальным backend, а что только mock

- **Реальный OpenCode 2.6.7:** создание сессии с restrictive policy/metadata marker, native `msg_` ID, явный queue/resume:false, идемпотентный повтор prompt, конфликт ID в другой сессии (409), inbox, active/permission/form/message пустые ответы, статус queued, пустая история, interrupt idle (`false`).
- **Только mock-контракт:** полный цикл выполнения с моделью (queued→running→succeeded/failed/interrupted), события/ассоциация assistant+idle marker, реальный interrupt активной задачи (`true`), фактическое блокирующее действие deny-политики на инструменты модели, а также сценарии reconciliation timeout/5xx.
- Реальный платный LLM-вызов не выполнялся: в изолированном профиле нет провайдера/модели, а перед первым платным вызовом требуется согласование владельцем тестовой модели и объёма. Поэтому фактическая безопасность выполнения prompt с моделью и эффект deny-правил остаются неподтверждёнными в live; это ограничение зафиксировано, `opencode_send_message` ограничен managed/allowlisted сессиями с exact deny-all policy. До отдельного live-подтверждения эту часть нельзя считать полностью закрытой для production.

## 10. Ограничения и статус критериев

- Persistent queue/собственное хранилище истории не создавались; cursor handles живут в памяти процесса и сбрасываются при рестарте Gateway. Native session/message IDs и история остаются в OpenCode; повтор `requestId` после рестарта Gateway проверяется через native историю/inbox.
- Защита от параллельного write из внешнего Desktop-процесса не гарантируется native API; Gateway блокирует только собственные операции и явно предупреждает об этом. A8 остаётся частично подтверждённым: работа через один процесс проверена live, реальный GUI Desktop и двусторонняя работа в Desktop не проверялись.
- **A2:** подтверждены compatibility check, bounded HTTP/response, typed errors, graceful unavailable/recovery в тестах и live-проверках без LLM.
- **A5:** реализованы async acceptance, native IDs, idempotency, busy guard, статусы/история/abort; mock-цикл полный, live non-LLM семантика подтверждена, но live выполнение с моделью/outcome/длительной задачей/реальным interrupt ожидает согласованного платного теста.
- **A7:** restrictive deny-all policy создаётся и проверяется по ответу native backend; pending permissions/forms распознаются; реальный эффект запрета и approval-flow не подтверждены live; опасные reply-инструменты не экспонируются.
- **A8:** native сессии видны через один процесс OpenCode (live Stage 3/4), GUI Desktop-проверка остаётся за владельцем.
