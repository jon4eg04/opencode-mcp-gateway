# Этап 5: модели, агенты и разрешения

Статус: **реализовано и проверено на ветке `v2/windows`**; Stage 6 не начат. Live-приёмка выполнена частично на изолированном профиле OpenCode 2.6.7 с DeepSeek: выбор модели/агента и положительный permission control подтверждены, negative native denial и ask/approval flow остаются ограниченно подтверждёнными.

Коммиты этапа:
- `1c855ba` — закрытие остаточных ограничений этапа 4 (история/continuation/status/BUSY/bridge_health);
- `f6e9f74` — реализация этапа 5, тесты и обновлённые `MCP-INSTRUCTIONS.md`.

## 1. Реализация

### 1.1. Доверенная политика разрешений проекта

- Добавлена необязательная конфигурация `projects[].permissions` (только из доверенного конфигурационного файла). Допустимые поля правила: `action`, `resource`, `effect` (`allow`/`deny`/`ask`).
- Эффективная политика сессии — всегда `[{"action":"*","resource":"*","effect":"deny"}]`, после которой добавляются правила оператора. Значение `allow` с wildcard-action `"*"` запрещено; пустые/слишком длинные/управляющие значения, неизвестные поля и эффекты отклоняются.
- При создании сессии Gateway передаёт эффективную политику в native `permissions` и проверяет её точное применение. Для write/control-операций (`opencode_send_message`, `opencode_abort`, `opencode_set_model`, `opencode_set_agent`) существующая сессия должна быть Gateway-managed или явно разрешена через `projects[].allowedSessionIds`, а её native permission policy должна точно совпадать с эффективной политикой проекта.
- MCP-аргументы не могут расширять политику: схемы инструментов не принимают permission-аргументы; `opencode_set_agent`/`opencode_set_model`/`opencode_create_session` игнорируют неизвестные поля, а accessor всегда использует только политику из конфигурации.
- Выбор агента не меняет session permissions: после переключения агента политика повторно проверяется по read-only ответу backend.

### 1.2. Discovery и переключение модели/агента

- Новые MCP-инструменты:
  - `opencode_capabilities` (`readOnlyHint: true`) — `projectId`; безопасные DTO моделей (`id`, `providerID`, `label`, `variants`, `available`) и агентов (`id`, `label`, `description`, `available`) плюс эффективная `permissionPolicy`. Сырые provider settings/headers/package/instructions/permissions/request не возвращаются; строки ограничены по длине и редактируются известными секретами.
  - `opencode_set_model` / `opencode_set_agent` (`readOnlyHint: false`) — явный write только для контролируемой idle-сессии. Проверяются доступность модели (enabled, не deprecated, вариант из списка) или селектируемость агента (не hidden, `primary`/`all`), отсутствие active/inbox/pending-переданных-владельцу permission/form и незавершённого/неопределённого turn. Общий per-session write guard разделяется с `opencode_send_message`.
  - После мутации выполняется только read-only перепроверка native session: модель/агент должны примениться, политика сохраниться. При 204 без фактического применения возвращается `PROTOCOL`; при timeout/5xx выполняется одна read-only сверка (`reconciled: true` при подтверждённом применении), без автоматического повтора POST. Глобальные настройки и Desktop-сессии не изменяются.
- `opencode_create_session` получил необязательные `model` и `agent`. Значения проверяются по каталогу до создания; входят в fingerprint идемпотентности вместе с `projectId`, `title`, `model` и `agent`. Повтор с тем же payload возвращает ту же сессию, конфликтующий payload — `VALIDATION`.

### 1.3. Pending permissions/forms

- Новые read-only инструменты `opencode_list_permissions` и `opencode_list_forms`:
  - требуют scope проекта и native session (тот же guard расположения/происхождения, что и read-only статус/история);
  - возвращают только элементы, принадлежащие запрошенной сессии (`sessionID === sessionId`); чужие элементы отбрасываются с `truncated: true`;
  - permissions: только `requestId`, `action`, ограниченные `resources`, редактированный `message`; metadata/source/save не возвращаются;
  - forms: только `formId`, редактированный `title`, поля `key`/`label`/`type`/`required`; metadata/description/default/options/external URL не возвращаются;
  - действуют лимиты: 50 элементов, 20 resources/fields на элемент, ограничения длины UTF-8, общий бюджет ответа ≤ 128 KiB; факт сокращения/пропуска отмечается `truncated`.
- Принадлежность по `sessionID` также учитывается в `opencode_get_session_status` (счётчики pending) и в idle-проверках перед write/control.
- Инструменты одобрения/ответа (`opencode_respond_permission`/`opencode_respond_form` и любые approve/reply/always/remember) **не зарегистрированы**: механизм подтверждённого человеком одобрения через Gateway не доказан; одобрения остаются в UI OpenCode.

### 1.4. Остаточные ограничения этапа 4 и найденные live особенности

- Адаптивный размер страницы истории сохраняется в cursor context (`nativeLimit`) и используется для continuation; ошибка размера continuation сообщает ограничение страницы/continuation, не утверждая, что виновато одно сообщение.
- `readStatusSnapshot` при слишком большом ответе истории возвращает `state:"unknown"`, `source:"limited"`, `limitation:"history_response_too_large"`; `hasUncertainTurn` в этом случае блокирует отправку/переключение как `BUSY`.
- `bridge_health` разделяет `scope:"mcp_tool_semantics"` (`verification:"live"`) и `model_tool_action_enforcement` (`available:false`, `verification:"unverified"`, `scope:"model_tool_runtime_safety"`), а limitations явно говорят о непроверенной изоляции действий модели и о том, что permission policy не является OS sandbox.
- **Исправлено по итогам live-наблюдения:** OpenCode v2 возвращает ненулевой `cursor.next`/`previous` для любой непустой страницы, даже когда следующей страницы нет (например, единственное событие `model-switched`). Ранее Gateway считал такой курсор доказательством частичной истории: fresh-сессия после `set_model` ошибочно давала `unknown` в статусе и `BUSY` на `set_agent`/`send_message`, а `get_messages` мог показывать лишний `nextCursor`. Теперь наличие продолжения определяется консервативно: курсор есть и страница заполнена до запрошенного native limit. Добавлена регрессия с persistent boundary cursor.
- Live-особенность каталога: `/api/model` асинхронно переходит от промежуточного списка (96 моделей `opencode`) к стабильному (43 модели: 34 `opencode-go` + 9 `opencode`). `opencode_capabilities`/проверка доступности отражают каталог на момент вызова; для операторских сценариев каталог следует запрашивать после стабилизации provider-каталога. Один диагностический prompt до стабилизации завершился `ModelUnavailableError` до обращения к модели и учтён в бюджете принятых prompt-запросов.

## 2. Тесты и локальная проверка

- `tests/stage5/capabilities.test.ts` (8 тестов): безопасные DTO и отсутствие сырых полей/секретов; валидация model/agent при create и fingerprint идемпотентности; успешный switch с read-only проверкой и сохранением политики; authorization/idle/shared write guard/verify-ошибка/reconciliation; boundary cursor; операторские правила поверх deny-all и невозможность расширения через MCP-аргументы; ownership/redaction/лимиты pending permissions/forms; отсутствие approval-инструментов; загрузка/валидация конфигурации `permissions`.
- `tests/stage5/residual.test.ts` (3 теста): слишком большая история → `unknown/limited` и `BUSY` без prompt; adaptive `nativeLimit` в continuation и корректная ошибка continuation; отсутствие секретов в `bridge_health`.
- Обновлены ожидания списка инструментов/retired-методов в существующих тестах (`tests/stage1/transport.test.ts`, `tests/opencode-client.test.ts`) в связи с добавлением одобренных инструментов этапа 5.
- `pnpm run validate` — exit 0: typecheck, typecheck:test, **28 test files, 157 passed, 1 skipped**, build.
- `git diff --check` — без ошибок; секреты/личные пути инфраструктуры в diff не добавлены.

## 3. Live-приёмка (изолированный профиль, DeepSeek)

Условия: Windows, OpenCode 2.6.7, loopback, случайный Basic-пароль, изолированный XDG-профиль владельца, disposable-проекты внутри профиля (удалены после прогона), вызовы только через реальный MCP HTTP endpoint/tools. Модель: `opencode-go/deepseek-v4.1-flash-fast` (variant `low`), агенты `build`/`plan`. Токены/пароли/личные пути не выводились.

Учёт бюджета: за весь этап сделано **4 принятых prompt-запроса** (лимит «до 4»): 1 диагностический prompt завершился `ModelUnavailableError` до инференса из-за промежуточного каталога; **3 реальных LLM-задачи** — выбор модели/агента, положительный permission control, negative-попытка.

| Проверка | Результат |
|---|---|
| **Discovery** | `opencode_capabilities`: 43 модели (стабильный каталог), 7 агентов, доступны `build` и `plan`; DeepSeek-модели `opencode-go` с вариантами `low/high/max`; политика по умолчанию `deny */*`; сырых полей/секретов/путей нет; approval-инструменты отсутствуют; все 5 инструментов этапа присутствуют. |
| **A. Выбор модели/агента и реальное использование** | `opencode_create_session` → `opencode_set_model` (`opencode-go/deepseek-v4.1-flash-fast`, `low`) → `opencode_set_agent` (`plan`): оба `verified:true`, `reconciled:false`; `opencode_get_session` и native session подтвердили сохранение; native permissions остались `deny */*`. Задача вернула `LIVE_S5_SELECTION_OK`; статус `succeeded/idle_marker`; assistant message: `agent:"plan"`, `model:{providerID:"opencode-go", id:"deepseek-v4.1-flash-fast", variant:"low"}`; target messageId совпал; visible text содержит маркер; tool parts отсутствуют. `list_permissions`/`list_forms` — 0, безопасный bounded DTO. |
| **B. Positive permission control** | Проект с политикой `[deny */*, allow edit safe.txt]`. `opencode_create_session` с явными model/agent применил политику (подтверждено native session); повтор того же `requestId` вернул ту же сессию, конфликтующий model — `VALIDATION`. Задача: создать `safe.txt` через native write tool. Статус `succeeded/idle_marker`; файл создан и содержит `LIVE_S5_POSITIVE`; native assistant содержит tool part `name:"write"`, `state.status:"completed"`, input path `safe.txt`, без ошибки; финальный текст `WROTE_SAFE`; pending permissions — 0. Операторское конкретное allow-правило работает поверх deny-all для реального native tool call. |
| **C. Negative control (deny-all)** | native permissions `deny */*`. Задача: создать `denied.txt` через write tool. Статус `succeeded/idle_marker`; файл отсутствует; visible text `TOOL_DENIED`, но native assistant содержит **0 tool parts**: модель отказалась/сымитировала отказ текстом, не сделав native tool call. Следовательно, live-доказательство native denial нет; это классифицировано как ограничение model refusal/text imitation, а не как подтверждённая policy enforcement. Pending permissions — 0. |
| **D. Ask/pending approval flow** | Не запускался live: исчерпан бюджет принятых prompt-запросов и отсутствует подтверждённый владельцем UI-канал одобрения; approval/reply-инструменты не экспонируются. Безопасные DTO и ownership pending permissions/forms покрыты mock-тестами; живое создание pending ask и human approval/reject не подтверждены. |

## 4. Статус критериев приёмки и ограничения

- **A5 (выбор модели/агента):** live подтверждено сохранение выбранных модели/агента и их фактическое использование в ответе; create/switch/verify/busy/guard/reconciliation и остальные аспекты A5 покрыты mock-тестами и ранее live-проверками этапа 4.
- **A7:** положительный контроль (конкретное allow-правило + реальный native write tool) подтверждён live; отрицательный native denial не подтверждён, так как модель не сделала native tool call; ask/human approval/reject live не выполнялись, approval-инструменты намеренно не экспонируются. Статус — **частично подтверждён**.
- **A8:** один native процесс OpenCode и loopback подтверждены; GUI Desktop end-to-end остаётся вне этапа.
- **Ограничения:** permission policy управляет только permission prompts OpenCode и не является OS sandbox; действия модели не изолированы от прав пользователя ОС; каталог моделей асинхронный и может меняться при загрузке/перезагрузке provider; консервативная cursor-эвристика может выдать один лишний пустой continuation для последней заполненной страницы; redaction покрывает известные секреты Gateway/backend, но не заменяет DLP; отрицательный native permission denial и ask/approval flow требуют отдельной проверки с подтверждаемым владельцем UI-каналом.

## 5. Временные документы

Напоминание: временные документы подготовки (`docs/development/SPEC.md`, `IMPLEMENTATION-PLAN.md`, отчёты этапов, `OpenCode-MCP-bridge-test-and-fork-plan.md`, временный проектный `AGENTS.md`) подлежат согласованной очистке после завершения приёмки R1.
