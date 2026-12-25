# Этап 0. Базовая линия и тестовая инфраструктура

Статус: этап 0 завершён и принят руководителем; перечень старых контрактов, подлежащих замене, согласован. Этап 1 находится в подготовке: дизайн и RED-тесты без изменения продуктового кода. Push не выполнялся.

## 1. Синхронизация и ветка

- `main` синхронизирован с `origin/main` через `git pull --ff-only`.
- Проверенный HEAD: `17345734478c798d61be16f59457580d43ac0e81`.
- Рабочая ветка: `v2/windows`, создана от этого HEAD; `main` не изменялся рабочим кодом.
- На момент начала этапа рабочее дерево было чистым; локальные незакоммиченные изменения отсутствовали.

## 2. Матрица версий

Локальная проверка (Windows, `win32 x64`, Windows NT 10.0.26300.0):

- Node.js `v26.15.1`
- pnpm `10.34.10`
- npm `11.21.3`
- Git `2.55.0.windows.3`
- OpenCode CLI `2.6.7` (`@opencode/cli`)
- cloudflared `2026.12.2`; Tailscale CLI в PATH отсутствует
- TypeScript `6.0.3`, Vitest `4.1.9`, `@modelcontextprotocol/sdk 1.29.0`, Zod `4.4.3`

CI-матрица этапа 0 после синхронизации с обновлённым SPEC (`.github/workflows/ci.yml`): `ubuntu-latest` и `windows-latest`; Node `20.x` и `26.x`; pnpm `10.34.10`. macOS исключён из поддерживаемых платформ и текущей CI-матрицы по обновлённым SPEC/PLAN; исторический macOS-прогон не является релизным гейтом. Локально проверен Windows/Node 26; Ubuntu и Node 20 подтверждены CI.

## 3. Закреплённый контракт OpenCode v2.6.7

- Источник: `https://raw.githubusercontent.com/anomalyco/opencode/v2.6.7/packages/protocol/openapi.json`
- OpenAPI `3.1.0`, размер `1 126 406` байт
- SHA-256 источника: `F0D02AB75D577579AF5A3311CA7770DF27B24939174509D291845501AF306856`
- Минимальный subset: `tests/fixtures/opencode-v2.6.7/openapi-subset.json` (30 paths, 31 operation, 154 schema; SHA-256 `ECEF454B03726361650308760B2E40637C57478E8B3DFD725A4168E6530F93AE`)
- Происхождение и список операций: `tests/fixtures/opencode-v2.6.7/provenance.json`
- Обезличенные синтетические ответы: `tests/fixtures/opencode-v2.6.7/responses/` (24 файла)
- Mocks на основе fixtures: `tests/helpers/opencode-v2-mock.ts`

Fixtures проверены локально на соответствие subset-схемам через транзитивно доступный Ajv 8.20.0; новая зависимость в проект не добавлялась. Регулярный тест проверяет digest источника/subset по UTF-8 с нормализованными LF (чтобы Windows checkout с CRLF не менял контрактный хеш), наличие выбранных R1-операций, форму ключевых ответов и работу mock-fetch.

Экспериментальный адаптер `opencode-mcp-v2-test.mjs` изучен по AUDIT.md §4.4. Его фиксированные порт, URL, Windows-путь, токены/пароль и конфигурация в репозиторий не переносились.

## 4. Исходная базовая линия до изменений этапа 0

На HEAD `17345734478c798d61be16f59457580d43ac0e81`:

| Команда | Результат |
|---|---|
| `pnpm run typecheck` | exit 0 |
| `pnpm test` | exit 1: 8 passed, 3 failed |
| `pnpm run build` | exit 0 |

Воспроизведены те же три падения, что зафиксированы в AUDIT.md:

1. `tests/bootstrap.test.ts` — POSIX-режим `0600` на Windows даёт `0666`.
2. `tests/cli.test.ts` — `execFile("pnpm", ...)` на Windows даёт `spawn pnpm ENOENT`.
3. `tests/config.test.ts` — POSIX-ожидание `/tmp` при `path.resolve` на Windows даёт `E:\tmp`.

## 5. Что подготовлено на этапе 0

- `tsconfig.test.json` и скрипт `pnpm run typecheck:test`: отдельная проверка типов тестов и `vitest.config.ts`.
- `tests/setup/isolated-env.ts`: на каждый тестовый файл создаётся временный `HOME`/`USERPROFILE`, `APPDATA`/`LOCALAPPDATA`, XDG-каталоги; переменные конфигурации Bridge очищаются и восстанавливаются после тестов. На этапе 1 устаревшая `OPENCODE_BRIDGE_STATE_DIR` удалена: новый конфиг должен отклонять legacy-переменные. `vitest.config.ts` подключает setup и увеличивает timeout для CLI-тестов.
- `tests/helpers/opencode-v2-mock.ts` и `tests/contracts/opencode-v2-fixtures.test.ts`: fixture-backed mock OpenCode v2 и проверка закреплённых контрактных данных.
- `.github/workflows/ci.yml`: typecheck production/test, test, build на трёх ОС и Node 20/26.
- `validate` теперь включает `typecheck:test` перед тестами.
- Исправлены только платформенные/тестовые ожидания, обоснованные SPEC §3 и §8:
  - `bootstrap.test.ts`: `0600` проверяется только на POSIX; на Windows тест фиксирует наличие режима и оставляет проверку ACL этапу 1;
  - `cli.test.ts`: CLI запускается через `process.execPath` + `tsx/cli`, без `pnpm`-обёртки;
  - `config.test.ts`: ожидания путей строятся через `path.resolve`; добавлен characterization-тест приоритета CLI над env;
  - `setup-guide.test.ts`: тестовый объект `BridgeConfig` дополнен обязательными полями без изменения проверяемых утверждений.
- Добавлены characterization-тесты сохранённого поведения (`validateRepoPath` для вложенного каталога и sibling-префикса) и известных регрессий этапа 0.

## 6. Известные регрессии, зафиксированные тестами

В `tests/regressions/baseline-regressions.test.ts` на этапе 0 четыре теста были помечены `it.fails`. На этапе 1 исправленные регрессии преобразованы в обычные тесты/покрыты новыми stage1-тестами (Windows drive/JSON config, `..`-имена, отсутствие ложного `installed`, `isError`), а устаревшие ожидания заменены согласно согласованному перечню; `.fails` в наборе не осталось.

Исторические описания ниже относятся к моменту этапа 0:

1. Windows drive-letter пути в списке `--allowed-roots` (заменено JSON-реестром проектов).
2. Отказ `validateRepoPath` для дочернего каталога с именем, начинающимся с `..` (исправлено).
3. `checkOpencodeCli` сообщает `installed: true` при отсутствии CLI (legacy CLI-диагностика выведена из активного потока).
4. `safeTool` не выставляет MCP `isError: true` (исправлено).

## 7. Перечень старых ожиданий, которые законно заменяются (на согласование)

| Старое ожидание/контракт | Решение | Обоснование |
|---|---|---|
| v1-пути `/session`, `/prompt_async`, `/provider`, `/config/providers` в `opencode-client.test.ts` | Заменить на v2-контрактные тесты на этапе 2 | SPEC §5: v1 не поддерживается, одного префикса `/api` недостаточно. |
| URL с токеном `?token=` в `setup-guide.test.ts` | Заменить при этапе 1 | SPEC §4.2: URL-токен только временный opt-in smoke-режим, не штатная auth. |
| Рекурсивный поиск Git-проектов в `listProjects` | Заменить реестром явных проектов на этапе 1 | SPEC §3: проекты задаются явно, произвольный обход каталогов не является контрактом. |
| `sessions.json` и `bridgeSessionId` как источник истины | Убрать из активного runtime на этапе 3; legacy-файлы не удалять | SPEC §2/§4.3: native session ID OpenCode — источник истины. |
| Автозапуск `opencode serve`, tunnel и macOS LaunchAgent | Вывести из активного CLI/runtime на этапе 1; R1.1 отдельно | SPEC §2: R1 подключается к существующему локальному серверу; инфраструктура вне ядра. |
| `OPENCODE_BRIDGE_TUNNEL=tailscale`, личный хост и macOS-путь в `init`/`.env.example` | Заменить нейтральными безопасными defaults на этапе 1 | SPEC §3/§9 и AGENTS.md: публичный репозиторий без личной инфраструктуры и скрытых публикаций. |
| Проверка POSIX `0600` для `.env` на Windows | Заменить проверкой эффективной Windows-защиты/ACL на этапе 1 | SPEC §3: `chmod` на Windows не доказывает защиту секрета. |
| Список allowed roots через `:` и POSIX-строки `/tmp` | Заменить общим Windows/POSIX parser и JSON/CLI-контрактом на этапе 1 | SPEC §3: двоеточие не универсальный разделитель. |
| Вызов CLI теста через `pnpm` | Уже заменён на прямой Node/tsx-запуск на этапе 0 | Это дефект тестового harness, а не публичное поведение продукта. |

## 8. Охват контракта и исключения этапа 0

В subset включены R1-операции SPEC §5: info, session list/create/get/active, prompt, messages, interrupt, diff, model/agent switch, inbox, permissions/forms list+reply, model/agent/command/provider list, fs list/find/read, VCS info/status/diff.

Намеренно не включены как не входящие в R1 или непроверенные: `parentID`/fork/move/delete/revert, `always`/remember permissions, shell/command execution, credentials/config endpoints, экспериментальный `wait` и SSE-события. Они не считаются покрытыми контрактом до отдельного согласования и проверки.

## 9. Проверка после подготовки harness

| Команда | Результат |
|---|---|
| `pnpm run typecheck` | exit 0 |
| `pnpm run typecheck:test` | exit 0 |
| `pnpm test` (на момент этапа 0) | exit 0: 9 files, 18 passed, 4 expected fail (22 tests) |
| `pnpm run build` | exit 0 |

Ограничения этапа 0:

- `src/` не изменялся; все дефекты AUDIT.md остаются в продуктовом коде.
- `config/env.ts` всё ещё вызывает `dotenv.config()` при импорте, поэтому для полной изоляции тестов в рабочем каталоге не должно быть пользовательского `.env`; исправление отложено до этапа 1 по SPEC §3.
- CI-конфигурация создана; поддерживаемая матрица — Windows и Ubuntu, Node 20/26. macOS вне объёма по SPEC.
- Полная JSON Schema-валидация fixtures в постоянном тесте не подключена (Ajv не добавлялся в зависимости); проверены digest, выбранные операции, формы ответов и mock.

## 10. Фиксация завершения этапа 0

- Этап 0 принят руководителем; перечень старых контрактов, подлежащих замене, согласован.
- После приёмки этапа 0 и синхронизации с обновлённым SPEC/PLAN macOS исключён из CI; матрица приведена к Windows/Ubuntu с сохранением Node 20/26 и состава проверок. Исторический macOS-прогон не считается релизным гейтом.
- Исходные результаты этапа 0 и известные ограничения сохранены выше; переход к этапу 1 фиксируется отдельно в `STAGE-1-DESIGN.md`.
