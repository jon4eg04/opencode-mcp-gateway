# Этап 1: дизайн конфигурации, доступа, MCP-транспорта и Server Instructions

Статус: **черновик на ревью**. Продуктовый код (`src/`) на этапе подготовки не изменялся. Документ описывает предлагаемые контракты и границы этапа 1 по актуальным `SPEC.md` и `IMPLEMENTATION-PLAN.md`; после согласования по нему пишется минимальный GREEN.

## 1. Границы этапа 1

В этап входят:

- единый JSON-конфиг Gateway, приоритеты CLI/env/config/defaults и безопасный `init`;
- обязательная Bearer-аутентификация MCP, безопасный HTTP lifecycle, лимиты и минимальный liveness;
- явный реестр проектов и единый scope-слой для проектных путей;
- stateless Streamable HTTP с JSON-ответами и `Server Instructions`;
- удаление из активного CLI/runtime legacy tunnel/service/auto-spawn и state-dependent инструментов;
- типизированные ошибки MCP с `isError: true`.

Вне этапа 1: v2 HTTP-клиент и операции сессий (этап 2–3), prompt/status/messages/diff (этап 4–6), модели/агенты/разрешения (этап 5), автозапуск (R1.1). До готовности backend-операций MCP экспонирует только безопасные локальные read-only инструменты этапа 1.

## 2. Конфигурация

### 2.1. Формат

Основной источник — явно выбранный JSON-файл (`--config <path>` или `OPENCODE_GATEWAY_CONFIG`). `.env` больше не загружается как побочный эффект импорта; переменные окружения задаёт оператор/ОС.

```json
{
  "server": {
    "host": "127.0.0.1",
    "port": 8787,
    "allowedHosts": ["127.0.0.1", "localhost"],
    "instructionsFile": "optional/trusted/instructions.md"
  },
  "opencode": {
    "baseUrl": "http://127.0.0.1:4096"
  },
  "auth": {
    "token": "optional; OPENCODE_GATEWAY_TOKEN overrides"
  },
  "projects": [
    {
      "id": "example-project",
      "name": "Example Project",
      "directory": "/absolute/path/to/project"
    }
  ]
}
```

Правила:

- JSON-схема строгая (Zod), неизвестные ключи и старые v1-ключи отклоняются с понятным сообщением о миграции.
- `server.host` по умолчанию `127.0.0.1`, `server.port` — `8787`, `allowedHosts` — только loopback. Публичные хосты автоматически не добавляются.
- Никакого автоматического fallback порта: занятый порт — диагностируемая ошибка запуска.
- `opencode.baseUrl` в R1 — только `http://` на loopback (`127.0.0.0/8`, `::1` или `localhost`), без credentials в URL и без path/query, вводящих в заблуждение.
- `auth.token` — секрет MCP; переменная `OPENCODE_GATEWAY_TOKEN` имеет приоритет над файлом. Токен обязателен для `start`/`doctor` и должен иметь длину не меньше 32 байт (в `init` — 32 случайных байта CSPRNG в hex, 64 символа).
- `OPENCODE_SERVER_USERNAME` (default `opencode`) и `OPENCODE_SERVER_PASSWORD` — отдельные настройки Basic Auth к OpenCode; пароль не принимается из CLI и не возвращается в выводе/ошибках. Пароль обязателен для запуска R1.
- Приоритет несекретных настроек: явный CLI (`--host`, `--port`, повторяемый `--allowed-host`, `--instructions-file`, `--opencode-url`) > env (`OPENCODE_GATEWAY_HOST`, `OPENCODE_GATEWAY_PORT`, `OPENCODE_GATEWAY_ALLOWED_HOSTS`, `OPENCODE_GATEWAY_INSTRUCTIONS_FILE`, `OPENCODE_BASE_URL`) > JSON-конфиг > документированные defaults.
- Секреты не принимаются обычными CLI-аргументами (`--token`, `--opencode-password`); попытка отклоняется.
- Старые `OPENCODE_BRIDGE_*`, `--allowed-roots`, `--token`, `--tunnel`, `--auto-port`, `--opencode-bin` и `.env`-конфигурация не интерпретируются молча: выводится инструкция миграции и ненулевой exit code.
- `loadConfig()` остаётся синхронной точкой входа для runtime-конфига; она валидирует все входы и загружает инструкции. Ошибки не содержат значений секретов, stack trace или полного содержимого файла.

### 2.2. `init` и `doctor`

- `init [--config <path>] [--force]` создаёт JSON-конфиг с loopback-настройками, случайным токеном, нейтральным placeholder-проектом (`REPLACE_WITH_ABSOLUTE_PROJECT_PATH`) и без tunnel/service. Текущий рабочий каталог проектом не назначается. Без `--force` существующий файл не перезаписывается и команда завершается ошибкой.
- На POSIX файл создаётся с режимом `0600` с момента создания (без окна с обычными правами). На Windows используется приватное создание/эффективные ACL для текущего пользователя; `chmod` не считается доказательством защиты.
- `doctor` только читает конфиг и проверяет факты: валидность схемы, auth mode, наличие/уникальность проектов, canonical-пути, доступность и версию backend через bounded `GET /api/info`, источник инструкций. В отчёте он показывает проверенные projectId/name и версию backend, но не токены, пароли, полный конфиг или stack trace; не заявляет `opencode: installed` без необходимости CLI. Он не запускает OpenCode, не слушает порт, не публикует endpoint и не изменяет файлы. Неизвестная команда и legacy-команды (`install-service`, `uninstall-service`, `service-status`) завершаются ошибкой с инструкцией, а не запускают сервер.
- `start` поднимает только Gateway и подключается к уже работающему backend; процессы OpenCode не запускаются.

## 3. Реестр проектов и scope

### 3.1. Реестр

- Проект задаётся только явной записью `{id, name, directory}`; `projectId` — стабильный уникальный идентификатор, не выводится из basename и не является доказательством доступа.
- `projects` не может быть пустым для `start`/`doctor` (placeholder `init` намеренно невалиден до редактирования).
- `id` уникален (регистрочувствительно, безопасный набор символов, без пробелов/слэшей), `name` непустой; одинаковые displayName не выбираются по имени — все операции принимают `projectId`.
- `directory` обязан быть абсолютным путём и существующим каталогом; принимаются drive-qualified (`C:\...`), UNC и POSIX-пути, отклоняются drive-relative (`C:foo`), относительные пути, NUL и неоднозначные формы. Двоеточие не используется как разделитель списков.
- Каталог канонизируется через `realpath`; дубликаты ID и дубликаты канонических каталогов отклоняются. Worktree (`.git`-файл) и проект без Git допустимы; вложенность сама по себе не даёт прав на другой проект.

### 3.2. Scope service (единая точка допуска)

- `resolveProject(projectId)` возвращает только проект из актуального реестра; `projectId` проверяется на каждой операции.
- Для существующей сессии будущий слой операций получает `GET /api/session/{id}` и сверяет `location.directory` с каноническим каталогом выбранного проекта; чужая/перемещённая/устаревшая сессия отклоняется до чтения сообщений, diff, prompt и permissions.
- Для файловых операций принимается только project-relative путь: отклоняются absolute, drive-qualified, UNC/device, `..`-сегменты, NUL и неоднозначное кодирование; имена вроде `..cache` допустимы. Проверка вхождения выполняется по сегментам после нормализации и `realpath`/проверки symlink/junction; выход в другой разрешённый проект запрещён. Для удалённых файлов проверяется ближайший существующий родитель.
- Проверка выполняется при каждом использовании, не кэшируется на время жизни процесса и не заменяется проверкой одного лишь `allowedRoots`/ID.

## 4. Аутентификация и MCP-транспорт

- Все MCP-запросы (`initialize`, `tools/list`, `tools/call`, GET, DELETE) требуют `Authorization: Bearer <token>`; без валидного токена — `401`. Сравнение constant-time (`timingSafeEqual`/эквивалент), токен не используется как ID MCP-сессии.
- В штатном режиме query `?token=` и path `/mcp/:token` не принимаются и не печатаются. Временный URL-token smoke-режим по умолчанию выключен; включать его в R1 только отдельным согласованным флагом для изолированного теста, не как релизную auth.
- Transport: stateless Streamable HTTP с JSON-ответами (`sessionIdGenerator: undefined`, `enableJsonResponse: true`), без `mcp-session-id`; каждый POST создаёт/закрывает transport и сервер. GET/DELETE с валидной auth возвращают `405` с `Allow: POST`; без auth — `401`. Маршрут `/mcp/:token` отсутствует.
- Проверка `Host` по явному `allowedHosts` остаётся включённой; заголовок вне списка — `403`. Лимит JSON-тела — 256 KiB; превышение — `413`. Глобальный предел одновременных операций — 16 (консервативный, конфигурируемый в разумных пределах); write-guard на сессию появится вместе с write-операциями.
- Публичный `GET /health` возвращает только минимальный `{ "ok": true }` без конфигурации, путей, процессов и превью токена. `bridge_health` доступен только после auth и возвращает безопасный DTO готовности/возможностей без токена, credentials, `ChildProcess`, полного конфига и произвольных адресов.
- MCP-ошибки инструментов: `isError: true`, `structuredContent: { ok: false, error: { code, message, retryable } }`, стабильные коды (`VALIDATION`, `AUTH`, `SCOPE`, `NOT_FOUND`, `BUSY`, `UPSTREAM_UNAVAILABLE`, `TIMEOUT_OR_UNKNOWN`, `PROTOCOL`, `UNSUPPORTED`), без stack trace и сырых ответов backend.

## 5. Server Instructions

- Поставляемый по умолчанию файл `MCP-INSTRUCTIONS.md` лежит в корне пакета; первые ~512 символов содержат критичные правила: определить окружение/проект/сессию, продолжать указанную сессию вместо необоснованного создания новой, не дублировать и не вмешиваться в занятую сессию, использовать асинхронный workflow, проверять фактический результат/diff перед заявлением об успехе.
- Операторский override задаётся только доверенным путём в конфиге (`server.instructionsFile`, при необходимости CLI/env), относительно каталога конфига или абсолютно; он не читается из проекта, MCP-аргументов или истории OpenCode.
- Загрузка выполняется при старте/`doctor`: отсутствующий override, not-readable файл, пустой текст, невалидный UTF-8 или превышение лимита (16 KiB) — понятная ошибка запуска; отсутствие override использует штатный текст. Отсутствие штатного файла — ошибка пакета.
- Уже открытое MCP-соединение не обновляется автоматически после правки файла: документируется restart Gateway и reconnect/новый `initialize`. Инструкции не являются средством авторизации; scope/permissions/idempotency проверяются кодом.

## 6. MCP-инструменты этапа 1

На этапе 1 в `tools/list` остаются только безопасные локальные read-only инструменты:

- `bridge_health` — безопасная готовность/возможности без секретов и внутренних деталей;
- `list_projects` — проекты из явного реестра с `id`, `name`, `available`.

`opencode_start`, `opencode_stop`, `opencode_send_message`, `opencode_create_session`, `opencode_respond_permission`, `opencode_read_file`, `opencode_find_files`, `opencode_get_*`, `opencode_vcs_status`, `opencode_capabilities` и остальные backend/state-dependent инструменты на этапе 1 не экспонируются. Они возвращаются в следующих этапах по мере появления типизированного v2-клиента, scope service и проверенных разрешений. Обход `_registeredTools` для удаления experimental `execution` либо удаляется, либо остаётся минимальным изолированным shim с контрактным тестом.

## 7. Предлагаемая структура модулей

- `src/config/env.ts` — совместимый фасад `loadConfig`; внутренние модули схемы/загрузки JSON и env/CLI.
- `src/config/bootstrap.ts` — безопасный `init` JSON-конфига.
- `src/security/projects.ts` — реестр и валидация проектов; `src/security/paths.ts` — канонизация и project-relative scope.
- `src/server/http.ts` — auth, Host/body limits, stateless MCP lifecycle, минимальный health.
- `src/mcp/instructions.ts` — загрузка/валидация встроенного и операторского текста; `src/mcp/tools.ts` — только безопасные инструменты этапа 1; `src/mcp/results.ts` — типизированные ошибки.
- `src/cli.ts` — только `init`, `doctor`, `start`, `help`; legacy-команды возвращают unsupported/migration.

## 8. RED-тесты этапа 1

До изменения `src/` добавляются поведенческие тесты через существующие точки входа (`loadConfig`, CLI subprocess, `startHttpServer`, MCP SDK-клиент), без импорта ещё не существующих модулей, чтобы RED был ошибкой ожидаемого поведения, а не сборки/окружения:

- конфиг: загрузка JSON, приоритеты CLI/env/config/defaults, отсутствие/невалидность конфига, секреты без утечки, legacy migration, пустой/дублирующийся/относительный/несуществующий проект, невалидный backend URL, отсутствие пароля backend;
- CLI: `init` создаёт нейтральный конфиг без cwd-проекта/tunnel/.env, не перезаписывает без `--force`, POSIX-права; `doctor` отклоняет невалидный конфиг, проверяет backend и redaction; неизвестные и legacy-команды не запускают сервер;
- MCP/HTTP: отказ старта без токена, обязательный Bearer на всех методах, отказ query/path-token, минимальный `/health`, redaction `bridge_health`, stateless JSON без session id, `405` на GET/DELETE, Host allowlist, лимит тела 256 KiB, отказ при занятом порте, только `bridge_health`/`list_projects` в `tools/list`;
- Server Instructions: наличие и передача дефолтного файла, override из конфига, новый текст после перезапуска, ошибки отсутствующего/чрезмерного override, критические правила в первых ~512 символах;
- scope/пути: сохранение realpath-проверки, отказ symlink-побега, исправление `..`-имён; более детальные project-relative file-scope тесты добавляются вместе с появлением соответствующего API в рамках этапа 1.

## 9. Неопределённости для ревью и блокеры

1. **Auth method в реальном ChatGPT.** Безопасный поддерживаемый способ (Bearer-заголовок в custom connector или OAuth 2.1 с проверенным AS) нельзя подтвердить без реального UI/аккаунта. В коде этапа 1 выбираем Bearer-only по умолчанию и не включаем URL-token; OAuth не имитируем. Это остаётся блокером релизного A3/A9 до проверки в целевом ChatGPT.
2. **Windows ACL для `init`.** Нужно согласовать практическую реализацию приватного создания (например, ACL через штатные средства Windows без elevation) и способ проверки в тестах; POSIX `0600` проверяется напрямую, Windows `mode` не используется как доказательство.
3. **Секрет в JSON-конфиге vs только env.** Предлагается разрешить `auth.token` в конфиге с приоритетом env и защищёнными правами файла; альтернатива — требовать токен только из env и не хранить его в JSON. Это влияет на `init` и переносимость.
4. **Формат project-relative scope API и тесты файловых путей.** Точные имена функций не фиксируются SPEC; после согласования дизайна первый RED-цикл реализации scope добавит тесты на traversal/symlink/junction/удалённые файлы до кода.
5. **Лимит инструкций и политика reload.** Предлагается 16 KiB и только restart+reconnect; автоматический hot reload не обещается.
