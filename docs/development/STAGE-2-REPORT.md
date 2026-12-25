# Этап 2: типизированный OpenCode API v2

Статус: **реализовано в рамках этапа 2** на ветке `v2/windows`. Этап 3 не начат: MCP-инструменты сессий и новых write-возможностей не добавлено.

## 1. Контракт клиента

`src/opencode/client.ts` содержит `OpencodeClient` для закреплённого OpenCode `v2.6.7`:

- `getInfo()` выполняет `GET /api/info` с Basic Auth, без redirect/query/body, с проверкой `Content-Type: application/json`.
- Полный ответ `ServerInfo` валидируется строгой runtime-схемой (обязательные `version`, `pid`, `urls`, `paths.tmp`; допустимые `hostname`, `capabilities.persistentPty`; дополнительные поля запрещены).
- Наружу возвращается только безопасный DTO `{ version, capabilities: { persistentPty } | null }`; `hostname`, `urls`, `paths`, `pid`, заголовки и сырые ответы не возвращаются.
- Поддерживается ровно версия `2.6.7`; `1.x`, другие `2.x` и будущие major версии отклоняются как `UNSUPPORTED` без закрепления непроверенной совместимости.
- `request<T>()` — общая транспортная основа для последующих этапов: точный `/api/...` путь, метод, JSON body, query, deepObject `location[directory]`, expected status, decoder ответа и envelope `{ data }`/`{ location, data }` через decoder операции.
- Транспорт переиспользует `fetchWithTimeout` этапа 1: единый deadline до полного чтения тела, потоковый лимит размера (по умолчанию 128 KiB для клиента), `redirect: "manual"`, Basic Auth только к настроенному backend, `AbortController`.

### Ошибки и границы

`OpencodeClientError` содержит стабильные `code`, `retryable` и при наличии `httpStatus`; сообщения не включают тело upstream, заголовки, пароль или URL с credentials.

| Ситуация | Код |
|---|---|
| 400/422 | `VALIDATION` |
| 401/403 | `AUTH` |
| 404 | `NOT_FOUND` |
| 409 | `BUSY` |
| 429/502/503/504/5xx | `UPSTREAM_UNAVAILABLE` (retryable) |
| 3xx redirect | `PROTOCOL` |
| non-JSON Content-Type при ожидаемом JSON | `PROTOCOL` |
| пустой 200, неожиданный 204, malformed JSON, несоответствие схеме | `PROTOCOL` |
| timeout до полного чтения, network error | `TIMEOUT_OR_UNKNOWN` / `UPSTREAM_UNAVAILABLE` |
| версия не `2.6.7` | `UNSUPPORTED` |

Устаревшие v1-методы и маршруты (`/global/health`, `/session`, `/session/status`, `/prompt_async`, `/file/content`, `/find/file`, `/provider/auth`, `/config/providers` и т.п.) удалены из `src/opencode/client.ts`; v1-типы OpenCode удалены из `src/types.ts`. `src/opencode/process.ts` обновлён на `getInfo()`, но остаётся вне активного runtime.

## 2. Интеграция с CLI и MCP

- `doctor` использует `OpencodeClient.getInfo()`: недоступный backend и неподдерживаемая версия завершают команду с ненулевым кодом и безопасным сообщением без секретов.
- `bridge_health` выполняет read-only проверку через тот же клиент и возвращает `backend: { available, compatible, version?, errorCode? }`. Недоступность или неподдерживаемая версия не роняют Gateway и не раскрывают upstream-тело, URL или credentials; после восстановления backend следующий вызов снова показывает `available: true, compatible: true`.
- Проверка выполняется на каждый вызов без липкого состояния ошибки; `start` не запускает OpenCode и не падает при недоступном backend.

## 3. Проверки

- `tests/opencode-client.test.ts`: точные route/method/query/location, Basic Auth, JSON body, envelopes, 204, 200 empty, HTTP error mapping, redirect, HTML, malformed JSON, strict runtime validation, неподдерживаемые версии, timeout полного чтения, streaming size limit, redaction и восстановление после недоступности.
- `tests/stage2/backend-health.test.ts`: `doctor` на неподдерживаемой версии, `bridge_health` unavailable/unsupported/recovery без утечек.
- Закреплённые fixtures `tests/fixtures/opencode-v2.6.7/` остаются источником контрактных примеров; digest/provenance проверяется существующим тестом.
- Полный `pnpm run validate` — см. итоговый отчёт выполнения этапа.

## 4. Read-only интеграция с реальным изолированным OpenCode 2.6.7

Прогон выполнен на Windows с установленным `@opencode/cli` `2.6.7`:

- отдельный процесс `opencode.exe serve --hostname 127.0.0.1 --port <ephemeral>`;
- временные изолированные `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME`;
- пустой временный project directory, случайный пароль, только loopback;
- только read-only `GET /api/info` и контрольный `GET /global/health`; LLM-вызовов и изменений пользовательских сессий/конфигурации нет; после прогона процесс остановлен, временные каталоги удалены.

Обезличенные фактические наблюдения:

| Проверка | Результат |
|---|---|
| `GET /api/info` с Basic Auth | `200`, `content-type: application/json` |
| Ключи ответа `ServerInfo` | `capabilities, hostname, paths, pid, urls, version` |
| `version` | `2.6.7` |
| `capabilities` | `{ persistentPty: true }` (в синтетическом fixture — `false`; схема допускает boolean/null) |
| `OpencodeClient.getInfo()` | `{ version: "2.6.7", capabilities: { persistentPty: true } }` |
| `GET /global/health` с Basic Auth (v1-контроль) | `200`, `text/html` — v1-маршрут не является JSON API v2 |

Расхождений фактического ответа `GET /api/info` с закреплённой OpenAPI `v2.6.7` не обнаружено; поведение v1-маршрута совпадает с ранее зафиксированным в `AUDIT.md`. Сырые пути, hostname, URL, пароль и PID в отчёт не включены.

## 5. Ограничения этапа 2

- Клиент покрывает контракт `GET /api/info` и общую транспортную основу; типизированные операции сессий, сообщений, diff, permissions, files и VCS добавляются на этапах 3–6.
- Проверка совместимости намеренно ограничена точной версией `2.6.7`.
- `bridge_health` выполняет bounded-запрос к backend на каждый вызов; отдельный кэш состояния не вводится, чтобы не маскировать недоступность/восстановление.
- OAuth/Server Instructions/лимиты этапа 1 сохранены без изменения публичного контракта.
