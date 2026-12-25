# Этап 3: проекты и штатные сессии OpenCode

Статус: **реализовано в рамках этапа 3** на ветке `v2/windows`. Этап 4 (история сообщений/diff/асинхронные задачи) описан в [STAGE-4-REPORT.md](STAGE-4-REPORT.md); остаточные замечания этапа 3 закрыты отдельным коммитом.

## 1. Закрытие замечаний транспортного слоя

- `validatePath` проверяет каждый сегмент `/api/...` с повторным percent-decoding, отклоняет `.`/`..`, закодированные `/`, `\`, control-символы, неоднозначное кодирование и любые изменения пути после WHATWG URL-нормализации до выполнения fetch.
- Операция, задающая защищённый `location`, не позволяет переопределить его query-параметрами `location`/`location[...]` (включая регистр); такие запросы отклоняются до fetch.
- Транспорт не повторяет write-запросы автоматически после timeout, network error или 5xx. Regression tests фиксируют ровно один POST-вызов для каждого из этих случаев.
- Отдельный коммит: `fix: harden OpenCode client request boundaries`.

## 2. Типизированные операции OpenCode v2

В `src/opencode/client.ts` добавлены операции по закреплённому OpenAPI `v2.6.7`:

| Операция | Маршрут | Ответ |
|---|---|---|
| `listSessions` | `GET /api/session` с `directory`, `limit`, `search`, `cursor` | `{ data: Session.Info[], cursor: { previous, next } }` |
| `createSession` | `POST /api/session` с `id`, `title`, `location.directory` | `{ data: Session.Info }` |
| `getSession` | `GET /api/session/{sessionID}` | `{ data: Session.Info }` |
| `listLocationSwitchedEvents` | `GET /api/session/{sessionID}/message?type=location-switched&limit=50` | `{ data: Session.Message.LocationSwitched[], cursor }` |

`Session.Info`, `SessionsResponse`, `Session.Message.LocationSwitched` и вложенные поля валидируются строго в runtime, дополнительные поля запрещены. Наружу отдаются только безопасные DTO: `sessionId`, `projectId` (Gateway), `title`, `agent`, `model {id, providerID, variant}`, `archived`, `time {created, updated, archived}`. `metadata`, `permissions`, `tokens`, `cost`, `projectID` OpenCode, `parentID`, `fork`, `revert`, сырой location path и upstream payload не возвращаются.

## 3. MCP-инструменты этапа 3

| Инструмент | Вход | Выход |
|---|---|---|
| `opencode_list_sessions` | `projectId`, `limit?` (1–50, default 20), `search?`, `cursor?` | `projectId`, `sessions`, `limit`, `returned`, `hasMore`, `nextCursor`, `previousCursor` |
| `opencode_get_session` | `projectId`, `sessionId` | `projectId`, `session` |
| `opencode_create_session` | `projectId`, `title`, обязательный `requestId` | `projectId`, `requestId`, `session` |

- `opencode_list_sessions` и `opencode_get_session` — read-only; `opencode_create_session` помечен как non-read-only, non-destructive, idempotent.
- Native ID OpenCode (`ses...`) является единственным ID сессии в Gateway. Собственное хранилище сессий отсутствует: `src/state/store.ts`, `sessions.json` и тип `BridgeSession` удалены из кода; существующие пользовательские файлы `sessions.json` не затрагиваются.

## 4. Scope, provenance и пагинация

- `ProjectRegistry.getVerified(projectId)` при каждой операции повторно проверяет существование каталога и совпадение `realpath` с сохранённым canonical-путём проекта.
- `SessionAccessor` — единый guarded accessor для list/get/create. Каждая сессия проверяется по native ID и фактической `location.directory`: канонический путь должен совпадать с выбранным разрешённым проектом. Чужие, устаревшие и неизвестные сессии отклоняются/фильтруются.
- `opencode_list_sessions` фильтрует каждую запись отдельно, даже если backend вернул постороннюю сессию вперемешку со страницей.
- Перемещённые сессии: перед выдачей проверяется история `location-switched` событий (с ограниченным числом страниц). Если предыдущая или текущая location события вне выбранного проекта, предыдущая неизвестна (`null`) или история не помещается в лимит проверки — доступ закрывается (`SCOPE`), запись в списке фильтруется. Текущая location сама по себе не считается доказательством безопасности истории.
- Continuation: OpenCode native cursor никогда не покидает Gateway. `SessionCursorStore` выдаёт случайные opaque handles (24 base64url-символа), TTL 10 минут, максимум 512 записей, с вытеснением старейших. Handle привязан к `projectId`, `limit` и `search` (нормализованному).
- Поддельный/просроченный cursor — `VALIDATION`, cursor другого проекта — `SCOPE`, cursor с изменёнными `limit`/`search` — `VALIDATION`; backend при этом не вызывается.
- Фактическое наблюдение OpenCode `2.6.7`: `cursor.next` может вести на завершающую пустую страницу (`data: []`, `next: null`). Gateway корректно возвращает такую страницу и снимает continuation на следующем шаге; `hasMore` означает наличие выданного backend продолжения.

## 5. Идемпотентность создания

- `requestId` обязателен; допустимый формат: 1–128 символов `[A-Za-z0-9._:-]`.
- Native ID детерминированно вычисляется из `projectId` и `requestId` (`ses_` + SHA-256 digest) и передаётся в документированном поле `POST /api/session { id }`. Повтор того же запроса возвращает ту же native-сессию без создания второй.
- Совместимость payload проверяется по native-ответу: ID должен совпасть с вычисленным, `title` — с запрошенным, location — с проектом; иначе повтор с тем же `requestId` отклоняется (`VALIDATION`) без возврата старых данных и без создания новой сессии.
- При неоднозначном результате создания (timeout/network error/5xx) POST не повторяется. Gateway выполняет read-only сверку `GET /api/session/{nativeId}`: если сессия уже создана и совместима по scope/payload — возвращается она; если не найдена или сверка недоступна — возвращается безопасная ошибка, а клиент может повторить тот же `requestId` позже.
- `parentID`, `fork`, `delete`, `move` и model/agent mutation в этапе 3 не экспонируются и в body создания не передаются.

## 6. Проверки

- `tests/opencode-client.test.ts`: маршруты/параметры/schemas list/create/get/location-switched, отказы transport boundary, отсутствие auto-retry write.
- `tests/stage3/session-tools.test.ts`: обнаружение Desktop-подобной native-сессии, создание через Gateway и видимость в native API, два разрешённых проекта + запрещённый, отказ чужого project/session, canonical revalidation, фильтрация записей и перемещённых сессий, пагинация/поддельные/cross-project/changed-filter cursor, идемпотентность и конфликт payload, рестарт Gateway, сверка неоднозначного создания, безопасные ошибки.
- `tests/stage3/cursors.test.ts`: opaque handles, TTL, bound max entries.
- `tests/stage1/transport.test.ts`: актуальный список MCP-инструментов и аннотации.
- Полный `pnpm run validate` и CI 4/4 — см. итоговый отчёт выполнения.

## 7. Изолированная живая проверка OpenCode 2.6.7

Прогон на Windows с установленным OpenCode `2.6.7`:

- отдельный процесс `opencode.exe serve` на loopback с временными изолированными XDG-каталогами и случайным паролем;
- два временных тестовых проекта (`project-a`, `project-b`) и отдельный запрещённый каталог; prompts не отправлялись, LLM-вызовы отсутствуют, пользовательские сессии/процессы не затрагивались; после прогона процесс остановлен, временные каталоги удалены.

Обезличенные результаты:

| Проверка | Результат |
|---|---|
| Версия backend | `2.6.7` |
| Native IDs созданных сессий | начинаются с `ses` |
| Повтор того же `requestId` | та же native-сессия, вторая не создаётся |
| Тот же `requestId` с другим `title` | `VALIDATION`, счётчик сессий не изменился |
| Сессии, созданные Gateway | видны через прямой native `GET /api/session?directory=...` того же процесса |
| Сессия, созданная прямым native `POST /api/session` (эмуляция Desktop-клиента) | видна и доступна через Gateway в своём проекте |
| Чужой projectId/sessionId | `SCOPE` |
| Неизвестный/запрещённый projectId | `SCOPE` |
| Поддельный cursor | `VALIDATION` |
| Cursor другого проекта | `SCOPE` |
| Пагинация `limit=1` | opaque handles, без утечки native cursor; наблюдается завершающая пустая страница OpenCode |
| `sessions.json` | не создаётся |

Фактический GUI OpenCode Desktop в этом изолированном профиле не запускался: его роль в проверке видимости выполнял второй клиент того же native OpenCode API (прямой `POST /api/session` для Desktop-сессии и прямой `GET /api/session` для сессий Gateway). Это подтверждает работу через один процесс и native хранилище OpenCode, но не заменяет UI-проверку реального Desktop-треда; для неё при необходимости потребуется отдельное действие владельца на его профиле.

## 8. Ограничения этапа 3

- Проверка location сессии строгая: канонический `location.directory` должен совпадать с корнем явно настроенного проекта; вложенные каталоги и другие разрешённые проекты не принимаются.
- Provenance перемещённых сессий опирается на `location-switched` сообщения OpenAPI v2.6.7; при отсутствии событий история считается native, при неполной/непроверяемой — доступ закрывается.
- Cursor handles живут в памяти процесса Gateway (TTL/лимит); после рестарта Gateway старый cursor отклоняется, нужно начать листинг заново. Native сессии и идемпотентность создания сохраняются.
- Title при создании ограничен 200 символами; model/agent в создании не принимаются до этапа 5, где появится проверка доступных model/agent.
- Реальная Desktop UI-проверка не выполнялась; см. раздел 7.
