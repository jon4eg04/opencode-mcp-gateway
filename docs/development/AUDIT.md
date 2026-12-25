# Технический аудит `opencode-mcp-gateway`

Дата: 25.12.2026.

Статус: аудит выполнен без изменения исходников и существующих тестов; единственный добавленный файл — этот отчёт. Реализация не начиналась.

Обозначения:

- **Факт** — подтверждено кодом, схемой, выводом команды или локальным зондированием.
- **Гипотеза** — вероятное следствие, для которого не было отдельного живого эксперимента.
- **Рекомендация** — предлагаемое направление работ, а не утверждение о текущем поведении.

## 1. Базовая линия

### 1.1. Репозиторий и окружение

- Git HEAD: `c401e615c67715eed8dc273d3b41911a2e9c009b`
- Ветка: `main`, отслеживает `origin/main`; на момент начала аудита рабочее дерево чистое.
- ОС: Windows, `win32 x64`, `Microsoft Windows NT 10.0.26300.0`.
- Node.js: `v26.15.1`
- npm: `11.21.3`
- pnpm: `10.34.10`
- Git: `2.55.0.windows.3`
- OpenCode CLI: `2.6.7` (`@opencode/cli`, реальный бинарник `bin/opencode.exe`; в PATH также есть npm-обёртки `.cmd` и `.ps1`).
- cloudflared: `2026.12.2`
- Tailscale CLI: не найден в PATH.
- PowerShell: `.ps1`-обёртки npm/pnpm/opencode блокируются текущей ExecutionPolicy; для проверок использовался вызов через `cmd.exe`/прямой Node.js.

`node_modules` в рабочей копии изначально отсутствовал. Для получения базовой линии зависимости установлены строго по lockfile:

```text
pnpm install --frozen-lockfile  -> exit 0
```

Установлены версии из lockfile: `@modelcontextprotocol/sdk 1.29.0`, `dotenv 17.4.2`, `express 5.2.1`, `zod 4.4.3`, `typescript 6.0.3`, `vitest 4.1.9`, `tsx 4.22.4`, `@types/node 25.9.3`. pnpm предупредил, что build script `esbuild` не одобрен; на выполненные проверки это не повлияло.

### 1.2. Исходные проверки

Команды запускались по отдельности:

| Команда | Результат | Доказательство |
|---|---|---|
| `pnpm run typecheck` | **exit 0** | `tsc --noEmit` без ошибок |
| `pnpm run build` | **exit 0** | `tsc` собрал `dist` |
| `pnpm test` | **exit 1** | 6 файлов: 3 failed, 3 passed; тесты: 3 failed, 8 passed |

Причины трёх падений:

1. `tests/bootstrap.test.ts:20` — `initEnv` создаёт `.env`, тест ожидает POSIX-режим `0600` (384), на Windows получено `438` (`0666`). Это платформенное ожидание теста; одновременно оно показывает, что `chmod(..., 0o600)` в `src/config/bootstrap.ts:43` на Windows не обеспечивает защиту файла.
2. `tests/cli.test.ts:10` — тест запускает `execFile("pnpm", ...)`, на Windows получено `spawn pnpm ENOENT`. Это дефект теста/выбора исполняемого файла, не дефект CLI как такого.
3. `tests/config.test.ts:20` — для входа `/tmp:/var/tmp` на Windows получено `["E:\\tmp", "E:\\var\\tmp"]` вместо `/tmp`. Само ожидание теста POSIX-специфично, но код `parseAllowedRoots` действительно делит строку по `:` (`src/config/env.ts:65-68`), что ломает Windows drive letters и UNC-сценарии.

### 1.3. Проверка контракта OpenCode v2

Использован закреплённый OpenAPI-документ тега `v2.6.7`:

- источник: `https://raw.githubusercontent.com/anomalyco/opencode/v2.6.7/packages/protocol/openapi.json`;
- OpenAPI `3.1.0`, 174 пути, размер 1 126 406 байт;
- SHA-256: `F0D02AB75D577579AF5A3311CA7770DF27B24939174509D291845501AF306856`.

Официальная документация на момент аудита уже показывает другую, более новую версию (`214 operations`, `628 schemas`), поэтому для контракта использовалась именно закреплённая схема v2.6.7, а не текущая документация.

Дополнительно выполнен изолированный локальный запуск установленного OpenCode 2.6.7:

- временные `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME`;
- временный пустой каталог проекта, случайный пароль, только loopback;
- без отправки промптов, без обращения к моделям и без изменения пользовательской конфигурации;
- после проверки процесс остановлен, тестовая сессия удалена.

Подтверждено локально:

| Запрос | Результат |
|---|---|
| `GET /api/info` без авторизации | `401 application/json` |
| `GET /api/info` с Basic Auth | `200 application/json`, поля `version, pid, hostname, urls, paths, capabilities` |
| `GET /global/health` с авторизацией | `200 text/html` (SPA-заглушка, не API) |
| `GET /session` с авторизацией | `200 text/html` (SPA-заглушка, не API) |
| `GET /api/session/status` | `400 application/json` (маршрут отсутствует, срабатывает `/api/session/{sessionID}`) |
| `GET /provider/auth` | `200 text/html` (маршрут v1 отсутствует) |
| `GET /api/session?directory=...&limit=50` | `200 { data: [], cursor: { previous, next } }` |
| `POST /api/session` с `title`, `location.directory`, `permissions` | `200 { data: { id, projectID, cost, tokens, time, title, permissions, location } }` |
| `GET /api/session/{id}` | `200 { data: Session.Info }` |
| `GET /api/session/active` | `200 { data: {} }` |
| `GET /api/session/{id}/message?...` | `200 { data: [], cursor: ... }` |
| `GET /api/session/{id}/diff` | `200 { data: [] }` |
| `GET /api/session/{id}/permission` | `200 { data: [] }` |
| `GET /api/model?...`, `/api/agent?...`, `/api/provider?...` | `200 { location, data: [...] }` |
| `GET /api/vcs?...`, `/api/vcs/status?...` | `200 { location, data: ... }` |
| `DELETE /api/session/{id}` | `204` |

## 2. Архитектура

### 2.1. Структура и назначение модулей

| Файл | Назначение | Основные зависимости |
|---|---|---|
| `src/cli.ts` | Точка входа CLI и диспетчер команд | config, server, setup, tunnels, service |
| `src/config/env.ts` | Загрузка `.env`, разбор CLI-аргументов, сборка `BridgeConfig` | `dotenv`, `types.ts` |
| `src/config/bootstrap.ts` | Генерация `.env` командой `init` | fs, crypto |
| `src/types.ts` | Общие типы конфигурации, сессии, ответов OpenCode | — |
| `src/server/http.ts` | Express-приложение, MCP Streamable HTTP, auth, `/health`, shutdown | MCP SDK, process manager, state, tools |
| `src/mcp/tools.ts` | Регистрация 16 MCP-инструментов и связывание операций | paths, process manager, state |
| `src/mcp/results.ts` | Обёртки успешного/ошибочного результата инструмента | types |
| `src/opencode/client.ts` | HTTP-клиент OpenCode API (фактически v1) | types |
| `src/opencode/process.ts` | Запуск/остановка `opencode serve` на репозиторий, health-check | client, net, child_process |
| `src/opencode/setup.ts` | Диагностика установленного OpenCode CLI | child_process |
| `src/security/paths.ts` | Проверка разрешённых корней, realpath, поиск Git-проектов | fs, path |
| `src/state/store.ts` | Хранение соответствия bridge-сессии и OpenCode-сессии в JSON | fs, crypto |
| `src/service/launchd.ts` | macOS LaunchAgent и Tailscale Funnel для фонового режима | launchctl, tailscale |
| `src/tunnel/cloudflare.ts` | Запуск quick tunnel cloudflared и извлечение URL | child_process |
| `src/tunnel/tailscale.ts` | Запуск Tailscale Funnel и получение публичного URL | child_process |
| `src/setupGuide.ts` | Текстовая инструкция для пользователя | config, setup |

### 2.2. Зависимости и взаимодействие

```text
cli.ts
 ├─ config/env.ts ── types.ts
 ├─ config/bootstrap.ts
 ├─ setupGuide.ts ── config/env.ts, opencode/setup.ts
 ├─ service/launchd.ts ── tunnel/tailscale.ts
 ├─ tunnel/cloudflare.ts, tunnel/tailscale.ts
 └─ server/http.ts
      ├─ security/paths.ts
      ├─ state/store.ts
      ├─ opencode/process.ts ── opencode/client.ts ── types.ts
      └─ mcp/tools.ts
           ├─ security/paths.ts
           ├─ state/store.ts
           ├─ opencode/process.ts
           └─ mcp/results.ts
```

Нет отдельного слоя типизированного OpenCode API-адаптера, DTO-преобразования и доменных сервисов. Инструменты напрямую смешивают проверку сессии, управление процессом, вызов OpenCode и сериализацию ответа. Это удобно для прототипа, но затрудняет замену v1 на v2 и централизованную проверку безопасности.

### 2.3. Жизненный цикл запуска

1. `main()` в `src/cli.ts:72` определяет команду по `process.argv[2]`.
2. Для `start`/`doctor` вызывается `loadConfig` (`src/config/env.ts:71`), которая импортирует `dotenv` и читает `.env` из текущего рабочего каталога.
3. Для `start` и `doctor` вызывается `checkOpencodeCli` (`src/opencode/setup.ts:14`), но результат не блокирует запуск.
4. Для `start` создаётся runtime: `StateStore` и `OpencodeProcessManager` (`src/server/http.ts:20-26`).
5. `startHttpServer` (`src/server/http.ts:77`) создаёт Express-приложение, регистрирует `/health`, `/`, `/mcp`, `/mcp/:token`, затем слушает порт с fallback до 50 попыток.
6. Устанавливаются обработчики `SIGINT`/`SIGTERM`, которые останавливают managed OpenCode-процессы, закрывают MCP-транспорты и вызывают `httpServer.close()`.
7. После старта HTTP при необходимости запускается tunnel (`cloudflare` или `tailscale`), ожидается его URL, затем печатается setup guide.
8. Managed OpenCode-процессы создаются лениво, при первом вызове инструмента, требующего репозиторий.

Особенности:

- `doctor` не запускает HTTP-сервер и tunnel, но печатает setup guide и выполняет проверку CLI.
- Неизвестная команда (не `init`, не сервисная, не `doctor`, не `help`) не отклоняется: `loadConfig` получает аргументы, а затем запускается сервер.
- В режиме `OPENCODE_BASE_URL` процесс OpenCode не запускается; используется указанный внешний сервер. При этом `repoPath` не передаётся в OpenCode как location.

### 2.4. Поток выполнения MCP-запроса

```text
MCP-клиент
  -> POST /mcp (или /mcp/:token)
  -> authMiddleware (src/server/http.ts:28)
  -> разбор mcp-session-id / initialize
  -> StreamableHTTPServerTransport
  -> createBridgeMcpServer(runtime) (src/mcp/tools.ts:19)
  -> инструмент
       -> StateStore.getSession (для операций с bridgeSessionId)
       -> validateRepoPath (явно или косвенно через state)
       -> OpencodeProcessManager.ensure(repoPath)
            -> существующий процесс + health
            -> или spawn opencode serve + ожидание health
       -> OpencodeClient.<метод>
            -> fetch к OpenCode API
       -> JSON-сериализация результата
  -> MCP response
```

Для `opencode_start` и `opencode_create_session` путь репозитория проверяется через `validateRepoPath`. Для остальных операций с `bridgeSessionId` берётся `repoPath` из `sessions.json` и повторно не проверяется по текущему allowlist. Это важная граница безопасности (см. раздел 5).

## 3. Функциональность

### 3.1. Инвентаризация MCP-инструментов

Всего зарегистрировано **16** инструментов (подтверждено `tools/list`, локальное зондирование: `16`, поле `execution` отсутствует у всех).

| Инструмент | Вход | Назначение и фактическая реализация |
|---|---|---|
| `bridge_health` | `{}` | Возвращает конфигурацию, список managed-процессов и `tokenAuthEnabled`. Не проверяет доступность OpenCode; всегда `ok: true`. |
| `list_projects` | `depth` 0..5, default 2 | Ищет каталоги с `.git` под allowed roots через `listProjects`. |
| `opencode_start` | `repoPath` | Валидирует путь, запускает/переиспользует OpenCode, возвращает `health()` по v1 `/global/health`. |
| `opencode_stop` | `repoPath?` | Останавливает один или все managed-процессы. Внешний `OPENCODE_BASE_URL` не останавливает. |
| `opencode_create_session` | `repoPath`, `title?`, `parentID?` | Валидирует `repoPath`, создаёт сессию OpenCode и запись bridge-сессии. |
| `opencode_list_sessions` | `{}` | Возвращает только записи из `sessions.json`, не сессии OpenCode, созданные вне bridge. |
| `opencode_get_session_status` | `bridgeSessionId` | Берёт `repoPath` из state, вызывает v1 `/session/status`, возвращает статус своей сессии и все статусы сервера. |
| `opencode_send_message` | `bridgeSessionId`, `text`, `async` default true, `providerID?`, `modelID?`, `agent?`, `system?`, `noReply?` | Отправляет сообщение через v1 `/prompt_async` или `/message`; не поддерживает идемпотентность и блокировки. |
| `opencode_get_messages` | `bridgeSessionId`, `limit?` 1..200 | Возвращает сырой ответ v1 сообщений без фильтрации reasoning/tool/вложений и без пагинации. |
| `opencode_get_diff` | `bridgeSessionId`, `messageID?` | Возвращает v1 diff с фильтром `messageID`. |
| `opencode_abort` | `bridgeSessionId` | Вызывает v1 `/abort`; ожидает boolean. |
| `opencode_respond_permission` | `bridgeSessionId`, `permissionId`, `response` (`allow`,`deny`,`once`,`always`), `remember` | Вызывает v1 endpoint permissions; не показывает список ожидающих разрешений. |
| `opencode_read_file` | `bridgeSessionId`, `path` | Читает файл через OpenCode; путь не проверяется на принадлежность репозиторию/allowlist. |
| `opencode_find_files` | `bridgeSessionId`, `query`, `limit`, `directory?` | Ищет файлы через OpenCode; `directory` не проверяется. |
| `opencode_vcs_status` | `bridgeSessionId` | Возвращает v1 `/vcs` и `/file/status`. |
| `opencode_capabilities` | `bridgeSessionId` | Пять параллельных v1-запросов: agents, commands, providers, provider auth, config providers. При отсутствии любого endpoint падает весь вызов. |

Отсутствующие, но ожидаемые по README/плану возможности: список существующих сессий OpenCode, удаление/переименование/архивирование сессии, явный выбор модели/агента, список ожидающих permission/form, ответ на form, ожидание завершения, идемпотентная отправка, пагинация истории и списка сессий, выполнение slash-команд (метод `runCommand` есть в клиенте, но не зарегистрирован как инструмент).

### 3.2. Проекты, сессии и процессы

**Проекты.**

- `listProjects` (`src/security/paths.ts:54`) обходит каталоги до заданной глубины, пропускает скрытые имена и `node_modules`, останавливается на каталоге с `.git`.
- `isGitRepo` (`src/security/paths.ts:48-52`) считает Git-репозиторием только каталог `.git`. Git worktree/submodule, где `.git` — файл, не будут найдены.
- `validateRepoPath` (`src/security/paths.ts:28`) проверяет существование через `realpath` и вхождение в realpath разрешённых корней. Это хорошая база против symlink-побега, но проверяется любой каталог, а не только Git-репозиторий.
- `listProjects` не имеет множества посещённых каталогов и не ограничивает параллелизм; для большого дерева возможна высокая нагрузка. Поведение Windows junction через `Dirent.isDirectory()` отдельно не проверялось.

**Сессии.**

- Bridge создаёт собственную запись в `sessions.json` (`src/state/store.ts:21`), включая `bridgeSessionId`, `opencodeSessionId`, `repoPath`, `baseUrl`.
- `opencode_list_sessions` показывает только bridge-записи. Сессии, созданные через Desktop или другим клиентом OpenCode, bridge не видит.
- Инструмента удаления/обновления bridge-сессии нет; при удалении сессии в OpenCode запись остаётся stale.
- `createSession` сохраняет переданный клиентом `title` и `parentID`, но не проверяет фактическое местоположение созданной сессии. В v2 `parentID` создаёт ребёнка в location родителя, игнорируя `location`; значит, переданный `parentID` может вывести сессию за разрешённый проект (см. раздел 5).

**Процессы.**

- В managed-режиме один процесс `opencode serve` на каждый нормализованный `repoPath` (`src/opencode/process.ts:23`).
- `ensure` проверяет существующий процесс через `isHealthy`; при отсутствии или нездоровом процессе ищет порт, генерирует пароль, запускает `opencode serve`, сохраняет процесс и ждёт health до 20 секунд.
- `stop` посылает `SIGTERM` и сразу удаляет запись из Map; ожидания завершения, проверки кода выхода и escalation до `SIGKILL` нет.
- Нет обработчика `child.on("error")`. При отсутствии исполняемого файла Node выбрасывает необработанное событие `error` и завершает процесс Gateway (подтверждено отдельным Node-экспериментом: `spawn` несуществующего бинарника завершает процесс с `Unhandled 'error' event`).
- При таймауте `waitForHealth` дочерний процесс и запись в Map не удаляются; повторный вызов может породить второй процесс.
- Нет ожидания in-flight `ensure`: два параллельных запроса могут одновременно найти один порт, запустить два процесса и перезаписать запись в Map.
- В режиме `OPENCODE_BASE_URL` `ensure` каждый раз возвращает новый объект без проверки health и без привязки к `repoPath`; `stop` для такого режима ничего не делает.

### 3.3. Хранение состояния

`StateStore` (`src/state/store.ts`) хранит `sessions: BridgeSession[]` в `~/.opencode-chatgpt-bridge/sessions.json` (или `OPENCODE_BRIDGE_STATE_DIR`).

Факты:

- Чтение и запись неатомарны: `createSession` и `updateSession` делают read-modify-write без блокировки и без temp-file + rename.
- Два параллельных запроса могут потерять обновление или повредить JSON.
- Каталог создаётся `mkdir(..., { recursive: true })` с обычными правами; `writeFile` не задаёт `mode` и не вызывает `chmod`.
- Валидации схемы записей нет: проверяется только `Array.isArray(parsed.sessions)`. Повреждённый или подменённый `sessions.json` может содержать произвольные `repoPath`, которые потом используются без повторной проверки.
- Нет версии формата, миграций, очистки старых записей и лимита размера.

### 3.4. Конфигурация и CLI

Команды: `init`, `start`, `doctor`, `install-service`, `uninstall-service`, `service-status`, `help`.

Конфигурация (`src/config/env.ts`):

- приоритет: CLI-аргумент → переменная окружения → fallback;
- `.env` читается через `dotenv.config({ quiet: true })` при импорте модуля;
- `parseArgs` поддерживает `--key value` и `--key=value`; неизвестные аргументы игнорируются;
- `pickNumber` принимает `parseInt` без проверки верхней границы порта и без строгого формата (`8787abc` даст 8787);
- `tunnel` при неизвестном значении молча становится `none`;
- `bridgeToken` не проверяется на длину/энтропию и может отсутствовать;
- `allowedRoots` по умолчанию — текущий каталог; список делится по `:`, что несовместимо с Windows drive letters и UNC;
- `allowedHosts` по умолчанию содержит захардкоженный личный Tailscale-хост; `tailscaleBin` по умолчанию указывает на macOS-путь приложения; `bootstrap.ts` записывает те же значения в новый `.env`.

CLI:

- `init --allowed-roots` делит по `:` (`src/cli.ts:81`) и не проверяет существование каталогов.
- `getArgValue` может принять следующий флаг за значение (например, `--allowed-roots --force`).
- `init` записывает `.env`, затем вызывает `chmod(0o600)`. На Windows это не даёт ожидаемых POSIX-прав; между `writeFile` и `chmod` на POSIX есть окно с обычными правами создания. `--force` перезаписывает файл без резервной копии.
- Неизвестная команда не отклоняется, а приводит к запуску сервера.

### 3.5. Авторизация

- Аутентификация MCP реализована только собственным токеном (`src/server/http.ts:28-44`).
- Если `OPENCODE_BRIDGE_TOKEN` не задан, `authMiddleware` вызывает `next()` и MCP endpoint полностью открыт. В README это описано как рекомендация, а не обязательное требование.
- Токен принимается в `Authorization: Bearer`, query-параметре `?token=` и сегменте пути `/mcp/:token`. Сравнение выполняется обычным `===`, не constant-time.
- `setupGuide.ts` печатает полный токен в path-token и query-token URL; `service-status` (`install-service`) также добавляет токен в `connectorUrl`.
- `/health` и `/` не требуют токена. `/health` возвращает `allowedRoots`, `tokenAuthEnabled`, превью токена и список managed-процессов.
- Basic Auth к OpenCode формируется в `OpencodeClient.headers` только при наличии пароля. В managed-режиме пароль генерируется случайно, если не задан; передаётся дочернему процессу через переменные окружения, а не через аргументы командной строки.
- Внешний OpenCode-сервер в режиме `OPENCODE_BASE_URL` не проверяется Gateway на доступность/версию/принадлежность проекту.

### 3.6. Туннели и фоновые службы

**Cloudflare (`src/tunnel/cloudflare.ts`).**

- Запускает `cloudflared tunnel --url <localUrl>`, ищет URL регулярным выражением в каждом chunk отдельно.
- Если URL разорван между chunk-ами, поиск может не сработать.
- По таймауту/ошибке процесс не убивается; обработчик `exit` на успешный код 0 не завершает promise, и ожидание идёт до таймаута.
- В `cli.ts` обработчик `process.once("exit", ...)` регистрируется только после успешного получения URL, поэтому при ошибке запуска tunnel дочерний процесс может остаться.

**Tailscale (`src/tunnel/tailscale.ts`).**

- Файл целиком в одну строку, что затрудняет сопровождение.
- `resolveTailscalePublicUrl` вызывает `tailscale status --json` с таймаутом 5 секунд.
- `startTailscaleFunnel` опрашивает статус каждые 500 мс без защиты от наложения запросов; при таймауте/ошибке дочерний процесс не убивается; после разрешения URL слушатели и таймеры не снимаются.
- URL ищется в каждом chunk отдельно, а не в накопленном `output`.

**LaunchAgent (`src/service/launchd.ts`).**

- Реализован только для macOS; на Windows/Linux вызов `launchctl` завершится ошибкой без платформенной проверки.
- `installService` всегда вызывает `configureTailscaleFunnel` (`src/service/launchd.ts:59`), даже если токен не задан и пользователь не хочет публичный доступ. Если токена нет, Funnel может опубликовать незащищённый Gateway.
- Сервис запускается с `--tunnel none`, а Funnel настраивается отдельно на порт 8790.
- `uninstallService` только делает `bootout`; файл `.plist` не удаляется. На следующем входе LaunchAgent с `RunAtLoad` может загрузиться снова. Funnel при этом также не снимается.
- `buildPlist` использует `repoDir = resolve(options.repoDir)`, а CLI передаёт `process.cwd()`. При запуске установленной команды не из корня репозитория путь к `dist/cli.js` будет неверным.
- В `getServiceStatus` формируется `connectorUrl` с токеном в query; `service-status` печатает его в консоль.

### 3.7. Обработка ошибок

- `safeTool` (`src/mcp/results.ts:14`) ловит любые ошибки и возвращает `{ ok: false, error }`, но не выставляет MCP-флаг `isError: true`. Локальное зондирование подтвердило: при ошибке `opencode_read_file` вернулся обычный результат без `isError`.
- `OpencodeClient.request` включает тело ответа OpenCode в текст ошибки без ограничения размера; это может раскрывать внутренние данные и раздувать ответ.
- Нет таймаутов и `AbortSignal` у запросов `OpencodeClient`; зависший OpenCode может навсегда удержать MCP-вызов.
- `fetch` по умолчанию следует редиректам; проверки `content-type` и JSON-схемы ответа нет.
- `health` ожидает JSON `{healthy: boolean}`, но v1 `/global/health` на v2 возвращает HTML; запрос упадёт на `JSON.parse`.
- Ошибки туннелей/сервисов частично проглатываются (`.catch(() => undefined)`), что скрывает причину сбоя.
- Нет структурированного логирования и корреляции запросов; `getLogs` из process manager нигде не используется.

## 4. Совместимость с OpenCode v2

### 4.1. Все места использования v1 API

V1-пути находятся в `src/opencode/client.ts` и в health-check процесса `src/opencode/process.ts:111-119`:

- `/global/health`
- `/session` (GET, POST)
- `/session/{id}` (GET)
- `/session/status`
- `/session/{id}/abort`
- `/session/{id}/todo`
- `/session/{id}/message` (GET, POST)
- `/session/{id}/prompt_async`
- `/session/{id}/command`
- `/session/{id}/diff`
- `/session/{id}/permissions/{permissionId}`
- `/file/content`, `/find/file`, `/file/status`
- `/vcs`
- `/agent`, `/command`, `/provider`, `/provider/auth`, `/config/providers`

В v2 все рабочие маршруты находятся под `/api/...`; многие старые корневые пути не просто переименованы, а отсутствуют и возвращают SPA HTML. Локальный зонд подтвердил это для `/global/health`, `/session`, `/provider/auth`.

### 4.2. Сопоставление операций

| Метод текущего клиента | Текущий v1-контракт | Фактический v2-контракт | Необходимое изменение |
|---|---|---|---|
| `health()` + `process.isHealthy` | `GET /global/health` → `{healthy, version?}` | `GET /api/info` → `ServerInfo` (`version, pid, hostname, urls, paths, capabilities`) | Проверять успешный JSON и наличие `version`; не ожидать `healthy`. |
| `listSessions()` | `GET /session` → массив | `GET /api/session?limit=&order=&search=&directory=&cursor=...` → `{data, cursor}` | Распаковка `data`, курсорная пагинация, location-фильтр; сейчас метод не используется инструментами. |
| `createSession(title,parentID)` | `POST /session {title,parentID}` → сессия | `POST /api/session {title,parentID,model,location:{directory},permissions,...}` → `{data: Session.Info}` | Передавать `location.directory`; распаковывать `data`; проверять location ответа; политика `parentID` и `permissions`. |
| `getSession(id)` | `GET /session/{id}` → сессия | `GET /api/session/{id}` → `{data: Session.Info}` | Распаковка `data`, проверка location; сейчас метод не используется. |
| `getSessionStatus()` | `GET /session/status` → map | `GET /api/session/active` → `{data: {sesID: {type:"running"}}}`; активность только в текущем процессе | Заменить endpoint и семантику; различать idle/unknown/outcome; не отдавать статусы чужих сессий. |
| `abortSession(id)` | `POST /session/{id}/abort` → boolean | `POST /api/session/{id}/interrupt` → `{interrupted: boolean}` | Другой путь и форма ответа; параметр `resume` при необходимости. |
| `getTodo(id)` | `GET /session/{id}/todo` | В закреплённой OpenAPI операции нет | Не переносить вслепую; проверить необходимость или искать эквивалент в context/messages. |
| `getMessages(id,limit)` | `GET /session/{id}/message?limit=` → `{info,parts}[]` | `GET /api/session/{id}/message?limit=&order=&cursor=&type=` → `{data: Session.Message.Info[], cursor}`; плоские типизированные сообщения | Распаковка, курсор, `type`, преобразование `user.text` / `assistant.content[]`, фильтрация и ограничение размера. |
| `sendMessage(input)` | `POST /session/{id}/prompt_async` (async) или `/message` (sync); v1 body с `parts`, `model.modelID`, `agent`, `noReply`, `system`, `tools` | `POST /api/session/{id}/prompt {id?, text, files?, agents?, skills?, metadata?, delivery?, resume?}` → `{data: Session.Inbox.User}`; только постановка в очередь | Убрать sync/async-развилку; `resume`, `delivery`, `id` для идемпотентности; model/agent менять отдельными endpoint; ждать завершения через события/поллинг. |
| `runCommand(...)` | `POST /session/{id}/command {command, arguments, agent, model}` → сообщение | `POST /api/session/{id}/command {name, text, files?, agents?, skills?, delivery?}` → `204` | Другие поля и семантика; сейчас метод не зарегистрирован как инструмент. |
| `getDiff(id,messageID)` | `GET /session/{id}/diff?messageID=` → массив | `GET /api/session/{id}/diff?from=&to=&context=` → `{data: FileDiff.Info[]}`; поля `file,patch,additions,deletions,status` | Заменить фильтр на `from/to`, распаковать `data`, обновить типы и клиентские поля. |
| `respondPermission(...)` | `POST /session/{id}/permissions/{permissionId}` с `{response: allow|deny|once|always, remember}` → boolean | Список: `GET /api/session/{id}/permission`; ответ: `POST /api/session/{id}/permission/{requestID}/reply {decision: once|always|reject, message?}` → `204` | Сменить путь, параметры, enum и способ получения списка ожидающих запросов. |
| `readFile(path)` | `GET /file/content?path=` → JSON | `GET /api/fs/read/*` с `location[directory]` → бинарный поток/`application/octet-stream` | Новый путь, локальная привязка к проекту, обработка бинарных данных, лимиты, проверка пути. |
| `findFiles(query,limit,directory)` | `GET /find/file?...` → `string[]` | `GET /api/fs/find?query=&type=&limit=&location[directory]` → `{location, data: FileSystem.Entry[]}` | Новый endpoint, deepObject-параметр, распаковка `data`, ограничение location. |
| `fileStatus()` | `GET /file/status` → массив | `GET /api/vcs/status?location[directory]` → `{location, data: Vcs.FileStatus[]}` | Заменить путь/ответ. |
| `vcs()` | `GET /vcs` → объект | `GET /api/vcs?location[directory]` → `{location, data: Vcs.Info}` | Заменить путь/ответ. |
| `listAgents()` | `GET /agent` → массив | `GET /api/agent?location[directory]` → `{location, data: Agent.Info[]}` | Заменить путь/ответ, location. |
| `listCommands()` | `GET /command` → массив | `GET /api/command?location[directory]` → `{location, data: Command.Info[]}` | Заменить путь/ответ, location. |
| `listProviders()` | `GET /provider` → объект | `GET /api/provider?location[directory]` → `{location, data: Provider.Info[]}` | Заменить путь/ответ; не отдавать чувствительные поля без redaction. |
| `getProviderAuthMethods()` | `GET /provider/auth` | В закреплённой OpenAPI операции нет; есть `/api/credential`, `/api/integration` | Убрать/перепроектировать; не переносить v1-путь. |
| `getConfigProviders()` | `GET /config/providers` | В закреплённой OpenAPI операции нет; `/api/config` возвращает документы конфигурации | Убрать из capabilities или заменить безопасным allowlist-ответом. |

### 4.3. Ключевые различия контрактов v2

Подтверждено OpenAPI v2.6.7 и локальным зондом:

1. **Обёртка ответа.** Большинство операций возвращают `{ data: ... }`; операции удаления/ответа — `204`; список сессий и сообщений добавляет `cursor`.
2. **Location.** Для location-scoped операций (`/api/agent`, `/api/command`, `/api/model`, `/api/fs/*`, `/api/vcs*`) параметр передаётся как deepObject `location[directory]=...`. В `POST /api/session` location задаётся в теле.
3. **Модель.** В v2 `Model.Ref` — `{ providerID, id, variant? }`, а не `{ providerID, modelID }`. Модель задаётся при создании сессии или через `POST /api/session/{id}/model`.
4. **Агент.** Переключается через `POST /api/session/{id}/agent`; в prompt-запросе поля `agent` нет.
5. **Prompt.** `POST /api/session/{id}/prompt` принимает `text`, `id?` (идемпотентность), `files?`, `agents?`, `skills?`, `metadata?`, `delivery? ("steer"|"queue")`, `resume?`. Возвращает элемент inbox, а не финальный ответ ассистента. `resume:false` только кладёт в inbox. Нет `system`, `noReply`, `tools`, `parts`, `model` в этом запросе.
6. **Ожидание.** Официальный путь получения результата — `POST /api/experimental/session/{sessionID}/wait` (помечен experimental) либо события `/api/event` (`session.execution.*`, `session.text.*`), либо поллинг `/api/session/active` и `/api/session/{id}/message`. `/api/session/active` отражает выполнение только в конкретном процессе OpenCode.
7. **Сообщения.** Элементы `Session.Message.Info` — размеченное объединение `user/assistant/...`; у assistant контент `content[]` содержит `text`, `reasoning`, `tool`. Для отображения пользователю нужно явно фильтровать видимый текст и ограничивать длину.
8. **Diff.** `FileDiff.Info` содержит `file`, `patch`, `additions`, `deletions`, `status`; выборка задаётся `from`/`to` (ID сообщений) и `context`, а не `messageID`.
9. **Permissions.** В v2 ожидающие запросы перечисляются через `GET /api/session/{id}/permission`; ответ — `decision: "once"|"always"|"reject"` и опциональный `message`. Значения `allow`/`deny` и `remember` из текущего инструмента не соответствуют v2.
10. **Filesystem.** `/api/fs/read/*` отдаёт бинарные данные; `/api/fs/list` явно допускает абсолютные пути и родителей/соседей за пределами location. Это требует особенно строгой проверки пути на стороне Gateway.
11. **Provider/Config.** В v2 нет `/provider/auth` и `/config/providers`. `Provider.Info` содержит поля `headers`, `body`, `settings`; отдавать его сырой наружу рискованно.
12. **Идемпотентность.** В `POST /api/session` поле `id` делает повтор безопасным; в prompt поле `id` при повторе возвращает исходный элемент, а при конфликте в другой сессии/типе даёт `409`. Текущий Gateway это не использует.

### 4.4. Оценка экспериментального адаптера `opencode-mcp-v2-test.mjs`

Адаптер расположен вне репозитория и в аудит включён как референс, не как готовый код Gateway.

Что в нём сделано полезно и подтверждается схемой/кодом:

- строгий один корень: `realpath` и сравнение нормализованных путей с lower-case на Windows (`allowed`, `checked`);
- проверка location для каждой операции с существующим `sessionId`;
- `timingSafeEqual` для Bearer/path token;
- проверка `OPENCODE_SERVER_PASSWORD`, Basic Auth, таймаут 15 секунд, `redirect: "error"`, проверка `content-type` JSON;
- stateless Streamable HTTP с JSON-ответом;
- фиксированный `send_probe` вместо произвольного промпта; запрос permission `deny` для всех действий при создании сессии;
- фильтрация сообщений до видимого user/assistant text и ограничение длины;
- аккуратные ошибки без включения тела ответа OpenCode.

Ограничения адаптера:

- жёстко зашиты порт `8787`, базовый URL OpenCode и Windows-путь проекта по умолчанию; это проверочный стенд, а не конфигурируемый Gateway;
- OpenCode должен быть уже запущен; процессами, сервисом, allowlist нескольких проектов и аутентификацией к запуску он не управляет;
- поддерживается ровно один корень, без подкаталогов и нескольких окружений;
- списки ограничены первой страницей (`limit=50`/`15`), курсоры только отражаются как `hasMore`, но не продолжаются;
- нет идемпотентности prompt, блокировок на сессию, ожидания завершения и работы с `resume:false`/`delivery`;
- нет инструментов для команд, model/agent switch, diff, permissions reply, form reply, inbox, удаления/обновления сессии;
- `send_probe` проверяет только фиксированный сценарий; реальный произвольный prompt, длительная задача, восстановление после перезапуска и одновременная работа с Desktop не проверены;
- `sessionId` regex `^ses_[A-Za-z0-9_-]+$` строже схемы `^ses`; для нестандартных/будущих ID возможна несовместимость;
- нет rate limiting и ограничения размера входящего тела средствами самого адаптера (кроме встроенного ограничения Express JSON);
- реальный эффект `permissions: [{ action:"*", resource:"*", effect:"deny" }]` не подтверждён; это лишь запрошенное правило.

### 4.5. Что не удалось подтвердить

Следующее не проверялось живым вызовом в рамках этого аудита и должно считаться гипотезой/зоной обязательной проверки:

- выполнение реального prompt и получение финального ответа через v2, включая `resume`, `delivery`, `id`-идемпотентность и `409`;
- фактическое поведение `POST /api/session/{id}/interrupt` и `POST /api/session/{id}/permission/{id}/reply` на реальной сессии;
- фактическое ограничение инструментов OpenCode правилом `permissions deny`;
- работа `/api/experimental/session/{id}/wait` и SSE `/api/event` при длительной задаче;
- одновременная работа с одной сессией из двух процессов/Desktop и поведение `/api/session/active` между процессами;
- точное поведение `/api/fs/read/*` и `/api/fs/find` при абсолютных путях, `..`, symlink и junction;
- реальные непустые ответы `/api/model`, `/api/provider`, `/api/agent` на настроенном пользовательском профиле (в изолированном профиле они пусты);
- поведение v2 при неверных/просроченных credentials, лимитах и ошибках провайдера;
- Windows-specific поведение `realpath` для junction и `Dirent.isDirectory()` для junction в `listProjects`;
- поведение OpenCode при `OPENCODE_BASE_URL` с несколькими проектами и при смене location сессии.

## 5. Кроссплатформенность

### 5.1. Windows

Подтверждённые проблемы:

- **Разделитель путей.** `parseAllowedRoots` (`src/config/env.ts:67`) и `init` (`src/cli.ts:81`) используют `split(":")`. На Windows `C:\repo` режется на `C` и `\repo`; несколько дисков/UNC ломаются. Нужен JSON-массив, повторяемый аргумент или `path.delimiter` с явной обработкой drive letters.
- **Запуск OpenCode.** В текущем окружении `spawn("opencode", ...)` и `execFile("opencode", ...)` из Node дают `ENOENT`; `spawn("opencode.cmd", ...)` без shell даёт `EINVAL`. При этом `opencode.cmd`/`.ps1` — npm-обёртки, а реальный бинарник находится в `@opencode/cli/bin/opencode.exe`. Нужен поиск реального `.exe`/`.cmd` с учётом `PATHEXT` и безопасный запуск без `shell: true`/инъекций; для `.cmd` — осознанный wrapper через `cmd.exe /d /s /c` с корректным экранированием либо отказ с понятной ошибкой.
- **Проверка CLI.** `checkOpencodeCli` (`src/opencode/setup.ts:16-22`) использует `Promise.allSettled` и `execFile("which", ...)`. На Windows `which` отсутствует, `opencode` через `execFile` не найден, но функция возвращает `installed: true`, потому что оба rejected-результата не попадают в `catch`. Локальный `doctor` подтвердил вывод `opencode: installed` без версии и пути.
- **Права файлов.** `chmod(0o600)` в `bootstrap.ts` не даёт POSIX-защиту на Windows (тест получил `0666`); для `.env` и `sessions.json` нужна отдельная Windows-политика ACL или явное предупреждение/защищённое хранилище.
- **Сигналы и процессы.** `child.kill("SIGTERM")` на Windows не является graceful shutdown и не гарантирует завершение дерева процессов, особенно если запуск идёт через `.cmd`-обёртку. Нужны job object/`taskkill /T` или эквивалент, ожидание выхода и escalation.
- **Фоновая служба.** `launchd.ts` — macOS-only; для Windows нет службы/Task Scheduler, для Linux нет systemd. README описывает только macOS-вариант.
- **Tailscale.** Значение по умолчанию `/Applications/Tailscale.app/...` не существует на Windows/Linux; `tailscale` не найден в PATH текущей машины.
- **PowerShell-обёртки.** В этом окружении `.ps1` shims блокируются ExecutionPolicy; тесты и документация должны использовать прямой Node/`cmd`/бинарник, а не полагаться на `.ps1`.

### 5.2. Linux и macOS

- Разделение `:` для allowed roots на POSIX работает, но конфликтует с Windows; единая реализация должна быть платформенно-нейтральной.
- `chmod(0o600)` корректен на POSIX (при условии устранения race окна), но на Windows создаёт ложное чувство защиты.
- `which` есть на POSIX, но отсутствует на Windows; `execFile` с именем без пути зависит от PATH и обёрток.
- `launchd` корректен только для macOS; Linux-служба не реализована.
- `startTailscaleFunnel` и `resolveTailscalePublicUrl` используют внешний бинарник Tailscale; путь/команда должны задаваться конфигурацией и проверяться до запуска.
- `STATE_DIR` по умолчанию `~/.opencode-chatgpt-bridge`; на Windows и POSIX это разные пути, но оба зависят от `homedir()` и текущего пользователя.

### 5.3. Symlink, junction, Unicode и регистр

- `validateRepoPath` использует `realpath`, что в целом корректно защищает от symlink-побега за разрешённый корень.
- Проверка `isInside` в `src/security/paths.ts:23-26` не нормализует регистр; на Windows `realpath` обычно возвращает канонический регистр, но это не стоит считать гарантией для всех ФС/сетевых дисков. `path.win32.relative` сам по себе регистронезависим; отдельный тест на смешанный регистр нужен.
- `isInside` ошибочно отвергает дочерний путь, имя которого начинается с `..` (например, `..cache`), из-за `rel.startsWith("..")`.
- `listProjects` не отслеживает посещённые realpath-каталоги; при junction/символических циклах возможны повторные обходы (поведение конкретной ФС не проверено).
- После `validateRepoPath` путь используется позже; при замене каталога/символической ссылки между проверкой и spawn/вызовом API остаётся TOCTOU-окно (гипотеза для локального атакующего с правом записи в разрешённый корень).
- `isGitRepo` не распознаёт `.git`-файл (worktree/submodule).
- Пути с пробелами, Unicode и UNC требуют отдельных тестов; текущий `split(":")` и ручная сборка `.env` не покрывают эти случаи.

## 6. Безопасность

### 6.1. Подтверждённые риски

| Риск | Где | Последствие |
|---|---|---|
| MCP открыт без токена, если токен не задан | `src/server/http.ts:30-33` | Любой, кто может достучаться до endpoint, получает инструменты и доступ к разрешённым проектам. |
| `/health` без аутентификации | `src/server/http.ts:81-91`, проверено зондом | Раскрываются allowed roots, превью токена и managed-процессы; при публичном tunnel `cloudflare`/`tailscale` доступен весь локальный HTTP. |
| Полный токен печатается в stdout и URL | `src/setupGuide.ts:18-32,64,66`, `src/service/launchd.ts:95` | Утечка в логи сервиса, историю терминала, буфер обмена, access-логи reverse proxy; path/query token легче утекает, чем заголовок. |
| Токен сравнивается через `===` | `src/server/http.ts:38` | Теоретическая timing-атака; менее критично, чем утечка, но легко исправить constant-time сравнением. |
| `opencode_read_file` не ограничивает путь | `src/mcp/tools.ts:267-276`, `src/opencode/client.ts:135-137` | MCP-клиент может попытаться прочитать файл вне репозитория (абсолютный путь или `..`), если OpenCode это допускает. В v2 `/api/fs/list` прямо описывает доступ к родителям/соседям за пределами location. |
| `opencode_find_files` не ограничивает `directory` | `src/mcp/tools.ts:284-297`, `src/opencode/client.ts:139-143` | Поиск/раскрытие структуры файлов вне разрешённого проекта. |
| `parentID` может создать сессию вне разрешённого проекта | `src/mcp/tools.ts:94-108`; OpenAPI v2 `session.create`: location игнорируется при `parentID` | Bridge сохранит `repoPath` разрешённого проекта, но фактическая сессия будет в location родителя. В v2 это подтверждено схемой. |
| Доверие к `repoPath` из `sessions.json` | `src/mcp/tools.ts:141,172,200,217,234,256,273,295,311,329` | После изменения конфигурации или подмены state bridge продолжит запускать/использовать каталоги вне текущего allowlist. |
| Режим `OPENCODE_BASE_URL` игнорирует проект | `src/opencode/process.ts:29-37`, `src/mcp/tools.ts:104-108` | В v2 создание сессии без `location`/с location сервера по умолчанию может работать не в том каталоге; граница проекта не обеспечивается. |
| Нет обязательной политики разрешений | `src/mcp/tools.ts:90-116,240-259` | Сессия создаётся без явного restrictive ruleset; `opencode_respond_permission` позволяет `allow`/`always` без дополнительного подтверждения. Это доступ к агенту, который может менять файлы и выполнять команды в рамках прав OpenCode. |
| `opencode_capabilities` отдаёт сырые provider/config данные | `src/mcp/tools.ts:331-344` | Возможна утечка заголовков/настроек провайдеров, локальных конфигурационных данных и внутренних метаданных. |
| `opencode_get_messages` отдаёт сырой ответ | `src/mcp/tools.ts:202`, `src/opencode/client.ts:99-102` | Reasoning, tool contents, вложения и большой объём данных попадают клиенту; prompt injection из ответов модели/инструментов не фильтруется. |
| Ошибки содержат тело ответа OpenCode | `src/opencode/client.ts:57-60`, `src/mcp/results.ts:17-20` | Утечка внутренних сообщений/путей и потенциально чувствительных данных в MCP-ответ и логи. |
| Нет обработчика `error` у дочернего процесса | `src/opencode/process.ts:46-81` | При отсутствии/недоступности OpenCode один вызов может уронить весь Gateway. |
| Гонки `ensure` и портов | `src/opencode/process.ts:40-80,122-135` | Дубли процессов, orphan-процессы, конфликт портов, утечка ресурсов. |
| Неатомарное состояние | `src/state/store.ts:21-58,74-77` | Потеря обновлений/повреждение `sessions.json` при параллельных запросах. |
| Нет идемпотентности и блокировки на сессию | `src/mcp/tools.ts:170-186` | Повтор после таймаута/сбоя может отправить дубликат промпта; одновременные вызовы создают гонку в одной сессии. |
| Публичный Funnel при отсутствии токена | `src/service/launchd.ts:43-65` | Установка сервиса может опубликовать незащищённый Gateway. |
| `uninstall-service` не удаляет plist/Funnel | `src/service/launchd.ts:72-83` | Служба/публичный маршрут могут остаться после «удаления». |
| Захардкоженный личный хост и macOS-пути | `src/config/env.ts:81,93`, `src/config/bootstrap.ts:25,27,32`, `.env.example` | Нарушение публичной гигиены репозитория и переносимости; приватные значения не должны быть дефолтами. |
| Секреты/состояние с обычными правами | `src/state/store.ts:61-77`, `src/config/bootstrap.ts:42-43` | На POSIX возможен доступ других пользователей при umask; на Windows ожидаемый `0600` не работает. |

### 6.2. Границы доступа и опасные действия

- Gateway не предоставляет отдельный инструмент «выполнить произвольную команду», но `opencode_send_message` позволяет агенту OpenCode выполнять доступные ему инструменты, включая редактирование и команды, если это разрешено OpenCode. Allowlist каталогов ограничивает только выбор `repoPath`, но не внутреннее поведение OpenCode и не абсолютные пути, передаваемые в file/find.
- `opencode_respond_permission` позволяет клиенту одобрять запросы, включая `always`/`remember`, без отдельного human-in-the-loop механизма. В v2 значения и endpoint изменятся; это нужно проектировать вместе с политикой разрешений, а не просто переименовывать.
- `opencode_get_diff` и `opencode_get_messages` могут раскрывать содержимое изменений/переписки, включая секреты в файлах и результатах инструментов. Нужны лимиты, redaction и явное предупреждение в описании инструментов.
- Изоляция сессий отсутствует на уровне клиента: все MCP-клиенты с одним токеном видят общий `sessions.json` и могут обращаться к любому `bridgeSessionId`. При нескольких пользователях/окружениях нужна привязка сессии к владельцу/окружению.
- MCP-сессии не привязаны к токену/клиенту при повторном использовании `mcp-session-id`; при ротации токена старые транспорты остаются в памяти до закрытия. Нет TTL/лимита количества транспортов; `transports` — обычный объект, а не `Map`/`Object.create(null)`, поэтому возможны коллизии с `__proto__`/`constructor` (обрабатываются как ошибки, но это лишняя поверхность).
- Нет rate limiting, ограничения размера очередей/сессий и защиты от массового создания MCP-сессий/сессий OpenCode.
- Внешний `OPENCODE_BASE_URL` — доверенная конфигурация оператора; при этом Gateway не проверяет, что сервер действительно принадлежит нужному окружению/проекту, и не аутентифицирует его по TLS (для локального HTTP это ожидаемо, для удалённого — риск).

### 6.3. Рекомендации по безопасности

1. Сделать токен обязательным для любого не-loopback режима и, желательно, всегда; не запускать сервер/Funnel/сервис без явного токена или иного механизма аутентификации. Добавить проверку длины/энтропии.
2. Убрать токен из stdout, setup guide, `service-status`, query/path по умолчанию; оставить Bearer/OAuth-совместимый механизм, маскировать всё в логах. Constant-time сравнение, ротация, отзыв, rate limiting.
3. Закрыть `/health` или возвращать только минимальный статус без путей/токена/процессов; для диагностики — отдельный защищённый endpoint/лог.
4. Ввести единый `ProjectScope`/`LocationGuard`: проверять `repoPath` при каждом использовании state, проверять `location.directory` созданной/полученной сессии, запретить/валидировать `parentID` и `move`; ограничивать file/find реальным project root с учётом symlink/junction и `..`.
5. В v2-клиенте использовать явный `location[directory]` для всех location-scoped запросов, включая существующий server mode; не полагаться на cwd процесса.
6. Ввести явную политику разрешений OpenCode: restrictive default, allowlist инструментов/команд, отдельный human approval для опасных действий; не давать `always`/`remember` без подтверждения; не выдавать сырые provider/config данные.
7. Ввести идемпотентные ключи для prompt/create session, блокировку на `bridgeSessionId`/OpenCode session ID (или очередь), таймауты и повторяемую семантику ошибок (не повторять неидемпотентные действия автоматически).
8. Перевести state на атомарную запись (temp + rename), блокировку на процесс/файл, строгую схему, миграцию версии и безопасные права/ACL.
9. Для managed-процессов: обработчик `error`, единый in-flight `ensure`, освобождение порта после spawn, timeout cleanup, ожидание exit, kill process tree, ограничение логов и redaction; для Windows — Job Object/`taskkill /T`.
10. Проверить/переработать tunnel и service lifecycle: при ошибке убивать дочерний процесс, не публиковать Funnel без токена, удалять plist/Funnel при uninstall, не печатать токен в URL.

## 7. Качество кодовой базы

### 7.1. Сильные стороны

- Небольшой объём и понятное разделение по каталогам.
- Строгий TypeScript (`strict`, `noUncheckedIndexedAccess`), сборка и typecheck проходят.
- Есть базовая проверка путей через `realpath`.
- Managed OpenCode-процесс изолирован на loopback по умолчанию, пароль генерируется случайно и не передаётся аргументом CLI.
- MCP SDK используется по назначению; есть явные аннотации read-only/write и базовая обработка ошибок инструментов.
- Экспериментальный адаптер содержит полезные паттерны безопасности (constant-time compare, content-type/timeout/redirect, фильтрация сообщений), которые стоит переиспользовать осознанно.

### 7.2. Проблемы и долг

- **Устаревшая модель типов.** `src/types.ts` описывает v1-сообщения (`info/parts`), v1-diff и неполный набор v2-сущностей. Типы не отражают реальные ответы v2 и не валидируются в runtime.
- **Мёртвый/неиспользуемый код.** `OpencodeClient.listSessions`, `getSession`, `getTodo`, `runCommand`, `url`; `extractTextParts` в `results.ts`; `getLogs` в process manager; `OpencodeStatus`/`OpencodeDiff`/`OpencodeSession` фактически не используются инструментами. Мёртвый код создаёт ложное ощущение поддержки возможностей.
- **Дублирование в инструментах.** Почти каждый инструмент повторяет шаблон `getSession -> ensure -> clientFor -> json(...)` (10+ раз). Нет общего слоя «получить проверенную сессию и клиент», поэтому проверки легко забыть (и сейчас забыты для `repoPath`/path).
- **Хрупкий обход MCP SDK.** `src/mcp/tools.ts:348-357` мутирует приватное `_registeredTools` и удаляет `execution`. Это зависит от внутренней реализации SDK 1.29; при обновлении SDK поведение может сломаться без ошибки типов. Нужно либо закрепить точную версию и покрыть тестом `tools/list`, либо формировать список инструментов через публичный API/собственный обработчик.
- **Смешение ответственности.** Process manager одновременно управляет процессами, health-check, портами и логами; tools одновременно валидируют вход, ходят в state, управляют процессами и преобразуют ответы. Нет единого адаптера OpenCode API и DTO-слоя.
- **Непоследовательная обработка ошибок.** `safeTool` не ставит `isError`; часть ошибок возвращается как обычный успешный MCP-результат. Ошибки сети/парсинга/схемы не классифицированы. Нет таймаутов, ретраев с учётом идемпотентности и логирования.
- **Нет runtime-валидации конфигурации и ответов.** `loadConfig` не проверяет порт, URL, токен, существование roots и бинарников; ответы OpenCode приводятся `as T` без проверки. Ошибка сервера может проявиться далеко от места причины.
- **Побочный эффект импорта.** `dotenv.config()` выполняется при импорте `config/env.ts`, что усложняет тестирование и делает поведение зависимым от cwd.
- **Проблемные/хрупкие зависимости.** `@modelcontextprotocol/sdk` с caret-диапазоном и использованием приватного API; `typescript 6`, `@types/node 25` при фактическом Node 26; `esbuild` build script не одобрен pnpm (в текущем прогоне не помешал, но CI должен явно решить этот вопрос).
- **Стиль/сопровождаемость.** `tailscale.ts` в одну строку; в `types.ts`/`env.ts` сбито выравнивание; комментарии в целом полезны, но часть README обещает возможности, которых нет (например, slash commands как инструмент, «безопасный» allowlist без ограничения file/find).
- **Документация и приватность.** В коде/`.env.example` остаются личный Tailscale-хост и macOS-пути; README содержит примеры личных путей. Нужно обезличить и вынести дефолты в платформенно-нейтральные значения.

### 7.3. Что переиспользовать, что заменить

**Переиспользовать/развить:**

- `src/security/paths.ts` как основу `ProjectScope`, но добавить проверку при каждом использовании state, обработку `.git`-файла, нормализацию регистра/`..`-имён, защиту от циклов и тесты symlink/junction.
- `src/config/bootstrap.ts`/`env.ts` как каркас CLI-конфигурации, но переписать разбор списков, валидацию и права файла.
- `src/mcp/results.ts` как точку входа, но добавить `isError`, типизированные ошибки, redaction и лимиты.
- `src/setupGuide.ts` и `src/opencode/setup.ts` как UX-диагностику, но исправить `allSettled`, убрать полный токен, сделать платформенно-нейтральные подсказки.
- Идею `OpencodeProcessManager` (managed против external, один процесс на проект) и tunnel/service как отдельные адаптеры, но переписать lifecycle и добавить платформенные backend-ы.

**Заменить/переработать:**

- `src/opencode/client.ts` — новым v2-клиентом с явными типами/валидаторами, `location`, пагинацией, таймаутами, ограничением ответа, распаковкой `{data}`, идемпотентностью и разными операциями prompt/wait/events.
- `src/state/store.ts` — атомарным хранилищем с блокировкой/схемой/версией и безопасными правами.
- `src/mcp/tools.ts` — разбить на слой операций и тонкие MCP-адаптеры; убрать повторение и private-SDK hack.
- `src/service/launchd.ts` и tunnel-модули — абстракцией фонового сервиса/туннеля с корректной платформенной реализацией и cleanup.
- `src/server/http.ts` — auth/health/session-management с обязательной аутентификацией, constant-time сравнением, лимитами MCP-сессий и DTO для health.

## 8. Тестирование

### 8.1. Существующие тесты

| Файл | Что проверяет | Пробелы |
|---|---|---|
| `tests/bootstrap.test.ts` | Один happy-path `initEnv`, наличие токена/строк, POSIX mode 0600 | Нет существующего `.env`, `--force`, Windows ACL, ошибок записи, валидации roots, атомарности. |
| `tests/cli.test.ts` | Только `help` через `execFile("pnpm", ...)` | Падает на Windows; нет `init/doctor/start/install-service`, неизвестных команд, аргументов. |
| `tests/config.test.ts` | Разбор части CLI-аргументов и `maskToken` | POSIX-ожидания; нет env/CLI precedence, Windows drive/UNC, `path.delimiter`, невалидных значений, tunnel/портов, отсутствующего токена. |
| `tests/opencode-client.test.ts` | Basic Auth, URL/body v1 createSession, prompt_async, три v1 provider-запроса | Нет v2-контрактов, ошибок/таймаутов, пагинации, вложенных ответов, permissions, files, prompt, state. |
| `tests/paths.test.ts` | Разрешённый путь, запрещённый путь, поиск проекта | Нет symlink/junction, root symlink, смешанного регистра, `.git`-файла, глубины/циклов, TOCTOU, Windows. |
| `tests/setup-guide.test.ts` | Наличие строк в guide | Нет проверки отсутствия полного токена, режима без токена, публичного URL без auth, Windows-подсказок. |

Нет тестов для `server/http.ts`, `mcp/tools.ts`, `mcp/results.ts`, `opencode/process.ts`, `state/store.ts`, `opencode/setup.ts`, `tunnel/*`, `service/launchd.ts`. Нет тестового покрытия (coverage provider не настроен), нет CI-конфигурации и матрицы ОС. `tests` исключены из `tsconfig.json`, поэтому typecheck не проверяет тестовый код; это уже привело к несоответствию тестового `BridgeConfig` фактическому типу в `setup-guide.test.ts`.

### 8.2. Рекомендуемые тесты

**Контрактные (v2, обязательные):**

- Загружать закреплённую OpenAPI v2.6.7 (или её зафиксированную выборку) и проверять, что v2-клиент использует существующие method/path, корректно передаёт `location[directory]`, path/query/body и распаковывает `{data}`/`cursor`.
- Фикстуры ответов для `ServerInfo`, `Session.Info`, `SessionMessagesResponse`, `FileDiff.Info`, `Permission.Request`, `Model.Ref`, `Vcs.*`; негативные тесты на неожиданную схему/HTML/пустой ответ.
- Отдельный интеграционный прогон против изолированного OpenCode 2.6.7 (как в этом аудите: временные XDG, случайный пароль, loopback, без пользовательских credentials) для create/get/list/message/diff/permission/model/agent/command/vcs.

**Unit:**

- `loadConfig`: Windows drive letters, UNC, POSIX, пробелы, несколько roots, JSON/повторяемые флаги, `path.delimiter`, приоритет CLI/env, невалидные порт/URL/токен/туннель.
- `paths`: symlink наружу/внутрь, junction Windows, `.git`-файл, регистр, имя `..foo`, цикл, TOCTOU-модель, запрет выхода за project root для файлов.
- `StateStore`: параллельные create/update, атомарность, повреждённый JSON, права/ACL, отсутствие потери записей, миграция.
- `ProcessManager`: параллельный `ensure`, занятый порт, timeout, spawn error, exit до health, stop с ожиданием/escalation, Windows shim/реальное дерево процессов, external mode.
- Auth/HTTP: отсутствие/неверный/просроченный токен, constant-time comparison, query/path/Bearer, Host validation, отсутствие секретов в `/health` и stdout, лимит/очистка MCP-сессий.
- Tools/results: `isError`, redaction ошибок, отсутствие утечки reasoning/tool content, лимиты размера, permission policy, idempotency/lock, `parentID` и чужая location.
- Tunnel/service: ошибка запуска и cleanup дочернего процесса, разрыв URL между chunks, таймаут, отказ Funnel без токена, uninstall удаляет plist/маршрут.

**Интеграционные и приёмочные:**

- Полный MCP-клиент (SDK) → Gateway → mock OpenCode v2: initialize, `tools/list`, вызовы всех инструментов, ошибки, повторные вызовы, параллельные вызовы.
- Реальный OpenCode v2 на временном проекте: создать сессию, отправить безопасный тестовый prompt, дождаться завершения через поддерживаемый механизм, прочитать видимые сообщения и diff; проверить `id`-идемпотентность и запрет чужой location.
- Проверка Desktop: сессия видна в Desktop, продолжение из Desktop и из Gateway без одновременной записи; проверить, что `active` не считается межпроцессным.
- Матрица ОС: Windows/Linux/macOS для CLI, путей, процесса, сервиса/туннеля; отдельный Windows-тест без `.ps1`/ExecutionPolicy.
- Security acceptance: отсутствие токена/неверный токен → 401; `/health` без секретов; file/find не выходят за root; `parentID`/move/state tamper не обходят allowlist; публичный Funnel не поднимается без auth; логи не содержат токен/пароль.

## 9. Итоговые выводы и приоритеты

Аудит подтверждает, что репозиторий пока является **прототипом v1-моста**, а не готовым Gateway под OpenCode v2. Основные проблемы не сводятся к Windows или замене префикса `/api`:

1. **P0 — безопасность и границы доступа:** обязательный токен, отсутствие секретов в логах/URL/health, ограничение file/find реальным проектом, проверка location и `parentID`, запрет доверия к `repoPath` из state, явная политика permissions.
2. **P0 — корректный v2-адаптер:** заменить все v1-пути и конверты, добавить location, пагинацию, правильный prompt/wait/messages/diff/permissions/files, распаковку `{data}`, таймауты, ограничение размера и валидацию схем.
3. **P0 — устойчивость процессов и состояния:** обработчик `error`, in-flight `ensure`, очистка orphan-процессов, ожидание/kill дерева, атомарный state, блокировки/идемпотентность, cleanup tunnel/service.
4. **P1 — кроссплатформенность:** платформенно-нейтральные списки путей, корректный поиск и запуск исполняемых файлов на Windows, ACL/права, Linux/Windows service backend, тесты ОС.
5. **P1 — архитектурная очистка:** вынести v2-клиент и DTO-слой, убрать private-SDK hack и мёртвый код, централизовать ошибки/логи/redaction, привести README и конфигурационные дефолты в соответствие с публичным репозиторием.
6. **P1 — тесты:** контрактные тесты по закреплённой OpenAPI, интеграционный mock/live v2, security-negative, Windows/POSIX unit-тесты и приёмочный сценарий с Desktop.

Что остаётся неподтверждённым до отдельной проверки: реальные prompt/wait/interrupt/permission reply, эффект deny-правил OpenCode, длительные задачи, одновременная работа с Desktop, непустые provider/model ответы, junction/symlink-поведение Windows и поведение v2 filesystem на абсолютных/выходящих путях. Эти пункты нельзя считать реализованными или безопасными только на основании вчерашнего smoke-test.
