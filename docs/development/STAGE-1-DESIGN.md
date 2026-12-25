# Этап 1: дизайн конфигурации, доступа, MCP-транспорта и Server Instructions

Статус: **реализовано в рамках этапа 1** на ветке `v2/windows` по согласованным SPEC/PLAN и поправкам руководителя (owner identity allowlist, проверяемые Windows ACL, OAuth 2.1 Resource Server, Bearer для интеграционных тестов, `jose` 6.3.1). Документ фиксирует контракты этапа 1; этап 2 описан в [STAGE-2-REPORT.md](STAGE-2-REPORT.md).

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

Поддерживаются два режима `auth`:

```json
{ "auth": { "mode": "bearer", "token": "optional; OPENCODE_GATEWAY_TOKEN overrides" } }
```

```json
{
  "auth": {
    "mode": "oauth2",
    "resource": "https://gateway.example/mcp",
    "authorizationServers": ["https://authorization-server.example"],
    "audience": "https://gateway.example/mcp",
    "requiredScopes": ["gateway.use"],
    "allowedSubjects": [
      { "issuer": "https://authorization-server.example", "subject": "owner-subject-id" }
    ],
    "jwksUri": "https://authorization-server.example/.well-known/jwks.json"
  }
}
```

Правила:

- JSON-схема строгая (Zod), неизвестные ключи и старые v1-ключи отклоняются с понятным сообщением о миграции.
- `server.host` по умолчанию `127.0.0.1`, `server.port` — `8787`, `allowedHosts` — только loopback. Публичные хосты автоматически не добавляются.
- Никакого автоматического fallback порта: занятый порт — диагностируемая ошибка запуска.
- `opencode.baseUrl` в R1 — только `http://` на loopback (`127.0.0.0/8`, `::1` или `localhost`), без credentials в URL и без path/query, вводящих в заблуждение.
- `auth.mode` по умолчанию `bearer` при наличии `token`; режимы `bearer` и `oauth2` взаимоисключающие. В `bearer`-режиме токен обязателен для `start`/`doctor` и должен иметь длину не меньше 32 байт (в `init` — 32 случайных байта CSPRNG в hex, 64 символа). `OPENCODE_GATEWAY_TOKEN` имеет приоритет над `auth.token` из JSON-конфига и не смешивается с OAuth-режимом.
- `auth.token` разрешён в JSON-конфиге при условии защищённого создания/хранения файла; env `OPENCODE_GATEWAY_TOKEN` всегда перекрывает значение из файла. Токен не является ID MCP-сессии и не выводится в логах/ошибках/health.
- В `oauth2`-режиме обязательны `resource`, ровно один `authorizationServers` (R1 ограничен одним AS), непустой `allowedSubjects` (явный allowlist пар `issuer + subject` владельца); `audience` по умолчанию равен `resource`; `requiredScopes` опционален; `jwksUri` опционален (иначе discovery из метаданных AS с проверкой `issuer` и RFC 8414 URL). `resource` и `audience` должны быть HTTPS, кроме loopback HTTP для локальных интеграционных тестов; Authorization Server URL должны быть HTTPS. Статический Bearer-токен в этом режиме не используется.
- `OPENCODE_SERVER_USERNAME` (default `opencode`) и `OPENCODE_SERVER_PASSWORD` — отдельные настройки Basic Auth к OpenCode; пароль не принимается из CLI и не возвращается в выводе/ошибках. Пароль обязателен для запуска R1.
- Приоритет несекретных настроек: явный CLI (`--host`, `--port`, повторяемый `--allowed-host`, `--instructions-file`, `--opencode-url`) > env (`OPENCODE_GATEWAY_HOST`, `OPENCODE_GATEWAY_PORT`, `OPENCODE_GATEWAY_ALLOWED_HOSTS`, `OPENCODE_GATEWAY_INSTRUCTIONS_FILE`, `OPENCODE_BASE_URL`) > JSON-конфиг > документированные defaults.
- Секреты не принимаются обычными CLI-аргументами (`--token`, `--opencode-password`); попытка отклоняется.
- Старые `OPENCODE_BRIDGE_*`, `--allowed-roots`, `--token`, `--tunnel`, `--auto-port`, `--opencode-bin` и `.env`-конфигурация не интерпретируются молча: выводится инструкция миграции и ненулевой exit code.
- `loadConfig()` остаётся синхронной точкой входа для runtime-конфига; она валидирует все входы и загружает инструкции. Ошибки не содержат значений секретов, stack trace или полного содержимого файла.

### 2.2. `init` и `doctor`

- `init [--config <path>] [--force]` создаёт JSON-конфиг с loopback-настройками, случайным токеном, нейтральным placeholder-проектом (`REPLACE_WITH_ABSOLUTE_PROJECT_PATH`) и без tunnel/service. Текущий рабочий каталог проектом не назначается. Без `--force` существующий файл не перезаписывается и команда завершается ошибкой.
- На POSIX файл создаётся с режимом `0600` с момента создания (exclusive `open` с `mode`, без окна с обычными правами). На Windows применяются проверяемые эффективные ACL по алгоритму ниже; `chmod` не считается доказательством защиты. Секрет не записывается ни в один файл, пока его эффективные права не проверены.
- `doctor` только читает конфиг и проверяет факты: валидность схемы, auth mode, наличие/уникальность проектов, canonical-пути, доступность и версию backend через bounded `GET /api/info`, источник инструкций. В отчёте он показывает проверенные projectId/name и версию backend, но не токены, пароли, полный конфиг или stack trace; не заявляет `opencode: installed` без необходимости CLI. Он не запускает OpenCode, не слушает порт, не публикует endpoint и не изменяет файлы. Неизвестная команда и legacy-команды (`install-service`, `uninstall-service`, `service-status`) завершаются ошибкой с инструкцией, а не запускают сервер.
- `start` поднимает только Gateway и подключается к уже работающему backend; процессы OpenCode не запускаются.

### 2.3. Защищённое создание файла и проверяемые Windows ACL

- **POSIX:** целевой файл создаётся монопольно (`O_CREAT|O_EXCL`, `0600`) без секрета; затем в него записывается JSON, выполняется flush/close. При ошибке частично созданный файл удаляется. Для `--force` используется защищённый временный файл в том же каталоге с `0600` и атомарная замена; незащищённая запись секрета не допускается.
- **Windows:** никакого `chmod`-эквивалента и никакого elevation. Используются только штатные средства Windows:
  1. Получить SID текущего пользователя через `whoami.exe /user /fo csv /nh` или `powershell.exe`/`WindowsIdentity` (SID, а не локализованное имя).
  2. Создать пустой целевой файл монопольно (`wx`), ещё без секрета.
  3. Создать новую пустую временную директорию одной нативной операцией (`CreateDirectoryW` с `SECURITY_ATTRIBUTES`), атомарно задав protected DACL только для текущего SID; существующие родительские каталоги не изменяются.
  4. Проверить эффективную DACL встроенным PowerShell/.NET `GetAccessControl` (или эквивалентным API): `AreAccessRulesProtected = true`, owner SID = SID текущего пользователя, ровно один Allow-ACE для текущего SID с `FullControl`, `IsInherited = false`, отсутствие других Allow/Deny ACE.
  5. Только после успешной проверки записать JSON с токеном в уже защищённый файл и выполнить flush/close. При любой ошибке создания/ACL/проверки/записи файл закрывается и удаляется; запуск завершается ошибкой (fail closed). Fallback на незащищённый файл или `chmod` запрещён.
- Для `--force` существующий файл сначала проверяется на приватность; если он не защищён, `init` отказывается перезаписывать его и требует исправить права/удалить файл вручную. Замена выполняется только через новый защищённый временный файл в том же каталоге и атомарную замену; при ошибке временный файл удаляется.
- Проверка в тестах: Windows-тест читает эффективную DACL через `Get-Acl` и проверяет protected/owner/SID/FullControl/`IsInherited=false`; отдельно проверяется, что в рабочем каталоге после `init` нет `.env` или других файлов с токеном.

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

## 4. Аутентификация, OAuth 2.1 Resource Server и MCP-транспорт

### 4.1. Bearer для интеграционных тестов

- Все MCP-запросы (`initialize`, `tools/list`, `tools/call`, GET, DELETE) требуют аутентификацию; без неё — `401`. В bearer-режиме это `Authorization: Bearer <token>`; сравнение constant-time (`timingSafeEqual`/эквивалент), токен не используется как ID MCP-сессии.
- В штатном режиме query `?token=` и path `/mcp/:token` не принимаются и не печатаются. Временный URL-token smoke-режим по умолчанию выключен и не является релизной аутентификацией.
- Bearer-режим сохраняется для изолированных интеграционных тестов и single-operator сценариев с явно подтверждённым заголовком; для штатного подключения ChatGPT используется OAuth 2.1 Resource Server.

### 4.2. OAuth 2.1 Resource Server для штатного ChatGPT

- Gateway выступает только **Resource Server (RS)** для MCP. Gateway не является Authorization Server (AS), не выпускает токены, не регистрирует OAuth-клиентов, не реализует собственный IdP и не проксирует authorization endpoint. Внешний AS и его метаданные выбирает и эксплуатирует оператор; конкретный AS не является зависимостью проекта.
- Конфигурация `auth.mode = "oauth2"` содержит `resource`, ровно один `authorizationServers` (R1), явный `allowedSubjects` (пары `issuer + subject`), опциональные `audience` (default = `resource`), `requiredScopes` и `jwksUri`. OAuth-режим и статический bearer-токен взаимоисключающие. Подпись и JWKS привязаны к issuer; discovery metadata обязана вернуть тот же `issuer`, URL строится по RFC 8414 с учётом path.
- Gateway публикует OAuth Protected Resource Metadata (RFC 9728) по `/.well-known/oauth-protected-resource` (и path-aware alias, если resource имеет path): `resource`, `authorization_servers`, `bearer_methods_supported: ["header"]`, `scopes_supported`. Метаданные Authorization Server (`/.well-known/oauth-authorization-server` / OIDC discovery) Gateway не подменяет и не эмулирует (такой маршрут должен быть `404`).
- Клиентский flow: MCP-клиент/ChatGPT получает `401` с `WWW-Authenticate: Bearer resource_metadata="<URL>"`, обнаруживает AS через Protected Resource Metadata, проходит authorization code + PKCE у AS (с resource indicator по RFC 8707), получает access token для этого resource и повторяет MCP-запрос с `Authorization: Bearer <JWT>`.
- Проверка access token на Gateway (fail closed): JWT-подпись по ключам AS (JWKS, полученным по HTTPS/loopback из trusted `jwksUri` или метаданных AS), allowlist алгоритмов (без `none`/симметричных неожиданных alg), `iss` из доверенного AS, `aud`/resource соответствует настроенному `resource`/`audience`, `exp`/`nbf`/`iat` с ограниченным clock skew, обязательные `requiredScopes`, корректные типы claims, а также **обязательное совпадение `iss` и `sub` с явно разрешённой парой `allowedSubjects`**. Валидный токен чужой личности, невалидный, просроченный, чужой audience, unsigned или неподдерживаемый токен — `401` с `WWW-Authenticate` (без утечки токена/деталей ключей в тело); нехватка scope — `403` с `insufficient_scope`.
- JWKS кэшируется с TTL и ограниченным размером; принудительное обновление по неизвестному `kid`/ошибке проверки ограничено cooldown (включая неизменившийся набор ключей и ошибку запроса) и coalesced single-flight, исключающим параллельные refresh-запросы; fetch имеет timeout/abort и не следует редиректам; ошибки AS/JWKS не превращаются в успешную авторизацию. Opaque-токены в первом варианте не принимаются (introspection требует отдельного согласования и credentials), только проверяемые JWT.
- Добавлена согласованная зависимость `jose` 6.3.1 (ESM, совместимость с Node 20/26 проверяется CI); собственный JWT/JWKS-код не пишется. Новые инфраструктурные зависимости и внешние сервисы не добавляются без согласования.
- OAuth-тесты: конфиг-валидация режима и `allowedSubjects`, Protected Resource Metadata, `WWW-Authenticate`/`401` без токена, успешная авторизация разрешённой личности, отказ чужой личности, неверной подписи/issuer/audience, истёкшего токена, нехватки scope и malformed/`alg:none`/unsigned токенов, отсутствие AS-эндпоинтов. Используется локальный mock JWKS с реальной подписью `jose`, без внешних зависимостей.

### 4.3. MCP-транспорт и ограничения

- Transport: stateless Streamable HTTP с JSON-ответами (`sessionIdGenerator: undefined`, `enableJsonResponse: true`), без `mcp-session-id`; каждый POST создаёт/закрывает transport и сервер. GET/DELETE с валидной auth возвращают `405` с `Allow: POST`; без auth — `401`. Маршрут `/mcp/:token` отсутствует.
- Проверка `Host` по явному `allowedHosts` остаётся включённой; заголовок вне списка — `403`. Лимит JSON-тела — 256 KiB; превышение — `413`. Глобальный предел одновременных операций — 16 (консервативный, конфигурируемый в разумных пределах); write-guard на сессию появится вместе с write-операциями.
- Аутентифицированные `POST`/`GET`/`DELETE` на `/mcp` дополнительно ограничиваются частотой: token bucket по умолчанию 60 запросов/мин с burst 20 на экземпляр Gateway; превышение возвращает `429` с `Retry-After` и безопасным JSON-RPC телом. Неавторизованные запросы отклоняются раньше и бюджет не расходуют.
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
- `src/server/http.ts` — auth (Bearer + OAuth Resource Server), Host/body limits, stateless MCP lifecycle, минимальный health; `src/auth/*` — проверка Bearer/OAuth JWT, Protected Resource Metadata, JWKS-кэш.
- `src/security/windows-acl.ts` (или эквивалент) — безопасное создание файла, установка и проверка эффективной Windows DACL без elevation; `src/config/bootstrap.ts` использует его для `init`.
- `src/mcp/instructions.ts` — загрузка/валидация встроенного и операторского текста; `src/mcp/tools.ts` — только безопасные инструменты этапа 1; `src/mcp/results.ts` — типизированные ошибки.
- `src/cli.ts` — только `init`, `doctor`, `start`, `help`; legacy-команды возвращают unsupported/migration.

## 8. RED-тесты этапа 1

До изменения `src/` добавляются поведенческие тесты через существующие точки входа (`loadConfig`, CLI subprocess, `startHttpServer`, MCP SDK-клиент), без импорта ещё не существующих модулей, чтобы RED был ошибкой ожидаемого поведения, а не сборки/окружения:

- конфиг: загрузка JSON, приоритеты CLI/env/config/defaults, приоритет `OPENCODE_GATEWAY_TOKEN` над `auth.token`, OAuth-режим и его валидация (resource/authorizationServers/audience/scopes), отсутствие/невалидность конфига, секреты без утечки, legacy migration, пустой/дублирующийся/относительный/несуществующий проект, невалидный backend URL, отсутствие пароля backend;
- CLI: `init` создаёт нейтральный конфиг без cwd-проекта/tunnel/.env, не перезаписывает без `--force`, POSIX-права; на Windows отдельный RED-тест проверяет эффективную DACL (protected, owner SID, один Allow ACE текущего SID с FullControl, не inherited), отсутствие других файлов с токеном/`.env`; `doctor` отклоняет невалидный конфиг, проверяет backend и redaction; неизвестные и legacy-команды не запускают сервер;
- MCP/HTTP: отказ старта без настроенной auth, обязательный Bearer на всех методах, отказ query/path-token, минимальный `/health`, redaction `bridge_health`, stateless JSON без session id, `405` на GET/DELETE, Host allowlist, лимит тела 256 KiB, отказ при занятом порте, только `bridge_health`/`list_projects` в `tools/list`; OAuth: Protected Resource Metadata, `WWW-Authenticate: Bearer resource_metadata=...` на `401`, отказ malformed и unsigned (`alg:none`) токенов, отсутствие Authorization Server metadata/эндпоинтов на Gateway;
- Server Instructions: наличие и передача дефолтного файла, override из конфига, новый текст после перезапуска, ошибки отсутствующего/чрезмерного override, критические правила в первых ~512 символах;
- scope/пути: сохранение realpath-проверки, отказ symlink-побега, исправление `..`-имён; более детальные project-relative file-scope тесты добавляются вместе с появлением соответствующего API в рамках этапа 1.

## 9. Согласованные решения и оставшиеся неопределённости

Согласовано руководителем: `auth.token` разрешён в защищённом JSON-конфиге с приоритетом `OPENCODE_GATEWAY_TOKEN`; Windows использует проверяемые эффективные ACL без elevation и не пишет секрет в незащищённый файл; Bearer остаётся для интеграционных тестов; для штатного ChatGPT проектируется OAuth 2.1 Resource Server без собственного Authorization Server; новые инфраструктурные зависимости пока не добавляются. Остальные решения этапа 1 (JSON-конфиг, project registry/scope, stateless транспорт, лимиты, Server Instructions, состав инструментов, typed errors) согласованы.

Оставшиеся неопределённости:

1. **Реальная совместимость OAuth-потока с целевым ChatGPT и выбор внешнего AS.** Gateway проектируется независимым от AS (RFC 9728/8707, JWT/JWKS); конкретный AS и поведение custom connector проверяются на реальном UI/аккаунте позже. Это остаётся релизным блокером A3/A9; собственный Authorization Server не реализуется.
2. **Проверенная библиотека для JWT/JWKS.** Согласован `jose` 6.3.1; совместимость с Node 20/26 подтверждается CI-матрицей. Самодельная криптография не используется.
3. **Формат project-relative scope API и тесты файловых путей.** Точные имена функций не фиксируются SPEC; после согласования дизайна первый RED-цикл реализации scope добавит тесты на traversal/symlink/junction/удалённые файлы до кода.
4. **Детали проверки Windows ACL в CI.** Алгоритм фиксирован (SID, защищённая временная директория, .NET `FileSecurity`/`DirectorySecurity`, проверка через `GetAccessControl`, fail closed); конкретная реализация подтверждается Windows CI без elevation и без локализационно-зависимого парсинга имён.
