# OMP Advanced Runtime, Model Routing & Experimental Tools

Дополнительные инструменты для пользователей Oh My Pi (OMP), контролируемых A/B-экспериментов и расширенной маршрутизации моделей. Для базовой работы Nullform Workflow на любом харнессе они **не требуются** — см. основной [README.md](../README.md).

---

## Модели и проверка подключения OMP

Из корня репозитория или установленного харнесса:

```bash
node tools/daily-roles.mjs show
node tools/daily-roles.mjs models --provider opencode-go
node tools/daily-roles.mjs set --daily
node tools/daily-roles.mjs set --agent reviewer=opencode-go/deepseek-v4.1-flash
```

`set` показывает изменения глобального `~/.omp/agent/config.yml`; для записи добавьте `--apply`. Профиль `--daily` назначает DeepSeek V4.1 Flash через OpenCode Go субагентам и вспомогательным ролям и ограничивает параллелизм до трёх, не меняя `default` и `web`.

`node tools/daily-clients-bench.mjs --client codex` сравнивает модели в изолированных временных папках на одинаковой задаче записи файла. Прогон расходует квоты подключённых аккаунтов.

Для лимитера эмбеддингов Google подключите `tools/daily-mcp-embed-preload.mjs` через `node --import` перед точкой входа MCP (на Windows используйте `file:///...`). Лимит 60 запросов в минуту общий для процессов с одним файлом состояния. Для Hindsight запускайте `node tools/daily-mcp-hindsight-proxy.mjs --config <путь>` с профилем вне репозитория. Не передавайте ключи в аргументах.

Опциональный мост Antigravity: `node tools/daily-clients-mcp.mjs --project <абсолютный-путь>`. По умолчанию доступны инструменты чтения. Подключайте мост только к доверенному клиенту.

---

## Адаптивный запуск OMP (`nullform runtime` и `nullform-adaptive`)

При установке `nullform init --harness omp` в домашний каталог OMP устанавливается расширение `nullform-adaptive`. В новых обычных сессиях работают счётчик ресурсов, сокращение больших ответов (`nullform_context`) и проверка правок при остановке. При выключении workflow (`/nullform workflow off` или `omp.adaptiveExtension: false` в JSON-конфиге) расширение переходит в спящий режим.

Автозапуск кода ограничен точным списком абсолютных корней в `~/.omp/agent/nullform/trusted-projects.json` (JSON-массив, без наследования доверия подкаталогами). Вне списка расширение учитывает только замеченные результаты `node --test` после последней правки (`UNVERIFIED` / `PARTIAL`).

Для диагностики и контролируемых экспериментов:

```bash
nullform inspect overhead
nullform inspect overhead --render
nullform runtime --dry-run --model <provider>/<model>
nullform runtime --profile guided --domain ui --metrics
nullform runtime --model <provider>/<model> --evidence pairs.json --dry-run
```

Профили `runtime`:
- `guided` — краткий план проверки и инструменты разработки.
- `autonomous` — минимум предписаний и сокращённый набор.
- `strict` — сохраняет инструменты и запрашивает полный протокол T0–T3.
- `auto` — выбирает `guided`, пока парное сравнение `guided` → `autonomous` не подтвердит цели на трёх и более задачах.

Инструмент `nullform_context` в сессии: `inspect`, `pin`, `drop`, `extract` (строки `start`–`end`), `checkpoint`/`restore`.

---

## Сокращённый каталог навыков OMP (`context-diet`)

```bash
node tools/context-diet.mjs --dry-run
node tools/context-diet.mjs --domain ui --extra-skill animate
node tools/context-diet.mjs --domain audit -- --no-session
```

---

## Продвинутые команды контрактов, роутинга и A/B-сравнений

### Параллельные фичи и проверенное завершение задач (`claim` / `complete`)

```bash
nullform workflow workspace --feature export-report
nullform workflow integrate --feature export-report

nullform workflow claim --task export-report --owner worker-1 --contract task.json
nullform workflow context --task export-report --change export-report
nullform workflow complete --task export-report --token "$CLAIM_TOKEN"
nullform workflow report-failure --task export-report --token "$CLAIM_TOKEN" --kind oracle-reject --requirement R01
```

Поддерживаются контракты `schemaVersion: 1` и `schemaVersion: 2` (с `acceptance`, `invariants`, `budget.attempts`, `budget.contextResets`). Лимиты завершения: 60 секунд суммарно на проверки, 64 KiB вывода на поток, до 16 команд и 64 файлов.

### Ежедневный цикл по контракту (`route`, `daily`, `remember`)

```bash
node tools/workflow.mjs route --input plan.json --limit 2
node tools/workflow.mjs daily --task export-report --domain audit
node tools/workflow.mjs daily --task export-report --execute
node tools/workflow.mjs complete --task export-report --token "$CLAIM_TOKEN"
node tools/workflow.mjs remember --task export-report --project reports --decision "Проверка экспорта сохраняет исходные данные"
```

Для графа зависимостей опционально поддерживается Gortex (`--no-graph` отключает обращения к графу). `remember` сохраняет локальную квитанцию в `.workflow/memory/` и отправляет в Hindsight только при явном `--send --config <путь>`.

### Ограниченный цикл улучшений и парное сравнение (`improve`, `compare`)

```bash
node tools/workflow.mjs improve --input loop.json --audit
node tools/workflow.mjs improve --input loop.json --execute
node tools/workflow.mjs compare --input pairs.json
```

### История действий для независимого ревью (`review-run --session-log`)

```bash
node tools/workflow.mjs review-run \
  --role reviewer \
  --change <name> \
  --model <provider>/<model> \
  --base-ref <base> \
  --admission-policy <policy.json> \
  --session-log <relative.jsonl>
```

Поддерживаются OMP JSONL, Claude JSONL и JSON-массив tool events (лимиты: 2 MiB, 5000 событий).

### Проверки изменённых файлов и авторевью проекта

```bash
node tools/mutation-changed.mjs
node tools/coverage-changed.mjs
node tools/auto-review.mjs --root /path/to/app --require build --require test --json
```
