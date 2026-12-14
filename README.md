# Nullform Workflow

**Проверяемый процесс разработки поверх вашего AI-харнесса.**

Обычная работа — напрямую. Строгий протокол T0–T3 — для сложной разработки.

[![npm](https://img.shields.io/npm/v/nullform-workflow?color=171717)](https://www.npmjs.com/package/nullform-workflow)
[![CI](https://github.com/wdnameless/nullform-workflow/actions/workflows/repo-gate.yml/badge.svg)](https://github.com/wdnameless/nullform-workflow/actions/workflows/repo-gate.yml)
[![typos](https://github.com/wdnameless/nullform-workflow/actions/workflows/typos.yml/badge.svg)](https://github.com/wdnameless/nullform-workflow/actions/workflows/typos.yml)
[![actionlint](https://github.com/wdnameless/nullform-workflow/actions/workflows/actionlint.yml/badge.svg)](https://github.com/wdnameless/nullform-workflow/actions/workflows/actionlint.yml)
[![agnix](https://github.com/wdnameless/nullform-workflow/actions/workflows/agnix.yml/badge.svg)](https://github.com/wdnameless/nullform-workflow/actions/workflows/agnix.yml)
[![MIT](https://img.shields.io/badge/license-MIT-171717)](LICENSE)
[![skills.sh](https://skills.sh/b/wdnameless/nullform-workflow/nullform)](https://skills.sh/wdnameless/nullform-workflow/nullform)

[Установка за 1 минуту](#установка-за-1-минуту) · [Как работать](#как-работать) · [Почему Nullform](#почему-nullform) · [Структура](#структура) · [Доказательства](#доказательства-а-не-обещания)

---

## Установка за 1 минуту

**Skill для AI-агента** (Claude Code, Cursor, Codex, OpenCode и другие):

```bash
npx skills add wdnameless/nullform-workflow --skill nullform
```

Перезапустите агент. Готово — процесс Briefing → Build → Review внутри него.

**Полный CLI-харнесс:**

```bash
npm install -g --ignore-scripts nullform-workflow
nullform init       # выберите свой харнесс
nullform doctor     # fail=0 -> OK
```

📖 Полный гайд с проверками каждого шага: **[docs/SETUP.md](docs/SETUP.md)** —
три способа установки, чтение отчёта doctor, дымовой тест за 60 секунд,
обновление, частые проблемы.

---

## Как работать

Дайте агенту обычную задачу. Уровни ниже — явно включаемый строгий протокол
для разработки, а не обязательный режим каждого запроса.

```text
Задача → уровень сложности → работа → проверка → закрытие
```

| Уровень | Когда | Что требуется |
| --- | --- | --- |
| **T0** | Очевидная правка в 1–2 известных файлах | Объявить уровень |
| **T1** | Несколько файлов или незнакомый участок | Разобраться в коде и записать план проверки |
| **T2** | Новый модуль или архитектурное изменение | Требования R##, OpenSpec, независимая приёмка |
| **T3** | Несколько фич | T2 по частям и изолированные рабочие деревья |

```bash
nullform workflow start --tier T1 --task "Исправить экспорт отчёта"
nullform workflow artifact --kind recon --detail "Файлы: модуль экспорта; проверка: запустить экспорт."
# Выполните изменение и реальную проверку.
nullform workflow check
nullform workflow close
```

Dashboard: `node tools/dashboard.mjs --url` в checkout исходников.
[Пример интерфейса](docs/assets/dashboard-graph.jpg).

`start` сам поднимает дашборд и печатает живой адрес, проверенный пробой:
`dashboard: http://localhost:4200`. Если поднять не удалось — печатается
`dashboard: unavailable (<причина>)`; молчаливого пропуска нет. Отключить:
`--no-dashboard` или `NF_NO_DASHBOARD=1`.

Вкладка «Архитектура» обогащается графом [Understand-Anything](https://github.com/Egonex-AI/Understand-Anything)
(MIT): если в проекте есть `.ua/knowledge-graph.json` (или legacy `.understand-anything/`),
модули получают слои с легендой, а панель — тур по коду и саммари файлов.
Граф строится их пайплайном (`/understand`); без файла дашборд показывает
детерминированную карту из собственных сканеров — обогащение опционально.
Полный интерактивный граф встраивается во вкладку «Архитектура» сам, когда
в проекте есть граф: сервер дашборда поднимает viewer-процесс в фоне и
показывает его в режиме «UA граф» (выбирается автоматически, фрейм при
опросе не перезагружается). Отдельной командой viewer открывается так
(нужны Node 18+, npx и построенный граф; сам viewer подтягивается
официальным релизным тарболлом и в пакет не вендорится):

```bash
nullform ua check --root <проект>   # Node/npx/граф на месте?
nullform ua serve --root <проект> --open
```

Установка и починка без диалога (агентские команды):

```bash
nullform setup --dry-run   # план: что найдено, почему, что будет изменено
nullform setup --yes       # установить по этому плану
nullform heal              # doctor -> разрешённый ремонт -> doctor
```

Параллельные фичи — по одной изолированной папке на фичу, один писатель
на папку ([подробности](#параллельные-фичи)).

---

## OMP: модели и проверка подключения

Из корня репозитория или установленного харнесса:

```bash
node tools/daily-roles.mjs show
node tools/daily-roles.mjs models --provider opencode-go
node tools/daily-roles.mjs set --daily
node tools/daily-roles.mjs set --agent reviewer=opencode-go/muse-ember-1.1-free
```

`set` показывает изменения глобального `~/.omp/agent/config.yml`; для записи добавьте `--apply`. Профиль `--daily` назначает Muse Ember 1.1 Free помощникам и ограничивает параллелизм до трёх, не меняя `default` и `web`.

`node tools/daily-clients-bench.mjs --client codex` запускает Astra 6.3 High через провайдер `openai-codex` в OMP. Отдельный Codex CLI не нужен. Без `--client` сравниваются также `agy` с Neon Medium и OMP с Muse. Каждая модель получает отдельную временную папку и одинаковую задачу записи файла. Прогон расходует квоты подключённых аккаунтов.

Для индекса Google подключите `tools/daily-mcp-embed-preload.mjs` через `node --import` перед точкой входа MCP (на Windows используйте `file:///D:/...`). Лимит 60 запросов в минуту общий для процессов с одним файлом состояния; дневную квоту он не увеличивает. Для Hindsight запускайте `node tools/daily-mcp-hindsight-proxy.mjs --config <путь>` с исходным HTTP-профилем `mcpServers.hindsight` вне репозитория. Не передавайте ключи в аргументах.

Опциональный мост Antigravity: `node tools/daily-clients-mcp.mjs --project <абсолютный-путь>`. По умолчанию доступны инструменты чтения. Рабочая папка не заменяет системную песочницу: подключайте мост только к доверенному клиенту.

## Почему Nullform

**Харнесс даёт агенту инструменты. Nullform добавляет правила работы и проверку результата.**

| | Только ваш харнесс | Харнесс + Nullform |
|---|---|---|
| Процесс | Режимы клиента и ваши инструкции | Native-инструменты по умолчанию; T0–T3 явно для сложного |
| Готовность | Проверки клиента или проекта | Реальная проверка результата + CLI-гейты |
| Ревью | Возможности клиента | Opt-in Node-транспорт с денежным лимитом и pinned-снапшотом |
| Несколько агентов | Инструменты клиента | Native delegation; иначе — один агент, не новый loop |
| Переносимость | Настройка каждого клиента | 8 адаптеров + декларативный custom-контракт |
| Наблюдаемость | Логи и интерфейс клиента | Отчёт reuse/enable/manual/skip; dashboard по требованию |

Адаптеры: **Claude Code · Codex · OpenCode · Cursor · OMP · OpenClaw · Hermes · OpenHuman**.

Живые цифры против Autopilot v2.0 (наш T3-прогон vs их T2): **−29% времени,
0 ремонтов, ACCEPT с первого прогона** — [docs/benchmark-live.md](docs/benchmark-live.md).

---

## Структура

| Где | Ответственность |
|---|---|
| `bin/nullform.mjs` | `init`, `inspect`, `doctor`, `update`, `workflow`, `capabilities`, `evidence` |
| `tools/installation/` | Профили, адаптеры, установка, восстановление |
| `tools/review/` | Допуск расходов, контролируемый HTTP, evidence |
| `tools/workflow/` | Владение задачами, изолированные worktrees |
| `tools/*.mjs` | Реальные CLI-входы; zero dependencies |
| `agent/AGENTS.md` | Короткий native-first bootstrap |
| `core/PORTABLE.md` | Канонический строгий протокол (on-demand) |
| `skills/` | Opt-in skills: Elegant Objects, Angry Tests, DDD, TDD и другие |

## Параллельные фичи

```bash
nullform workflow workspace --feature export-report
# Передайте агенту возвращённый cwd. Чистые коммиты. Затем:
nullform workflow integrate --feature export-report
```

Общие предпосылки коммитьте заранее (worktree создаётся из HEAD).
Конфликты остаются видимыми интегратору.

### Проверенное завершение задачи — unreleased

`release` освобождает владение незавершённой задачей; это не подтверждение готовности.
Для проверенного завершения используйте `complete`:

```bash
nullform workflow claim --task export-report --owner worker-1 --contract task.json
nullform workflow context --task export-report --change export-report
nullform workflow complete --task export-report --token "$CLAIM_TOKEN"
```

`task.json` — закрепляемый при захвате контракт:

```json
{
  "schemaVersion": 1,
  "change": "export-report",
  "requirements": ["R01"],
  "files": ["src/export.mjs"],
  "checks": [["node", "--test", "tests/export.test.mjs"]]
}
```

В `openspec/changes/export-report/manifest.md` должна существовать строка `R01`.
Токен берётся из ответа `claim`; не записывайте его в логи или репозиторий.
`complete` запускает закреплённые команды без shell, проверяет неизменность
контракта и результата, затем сохраняет завершение. Ошибка или неопределённый
результат не считаются успехом. Повторный `complete` не запускает проверки
заново; повторный `claim` завершённого task ID отклоняется.

Граница гарантии — один канонический workspace и task ID. Это не sandbox,
не дедупликация между независимыми worktrees и не exactly-once для внешнего API.
Команды проверок должны быть доверенными и безопасными для запуска.
Неопределённые lock/state требуют разбирательства оператором: не удаляйте их
и не перезапускайте внешние действия вслепую.

Лимиты завершения: 60 секунд суммарно на проверки, 64 KiB вывода на поток
каждой команды, до 16 команд и 64 файлов; файл результата для сравнения —
до 128 KiB. Сравниваются файлы до и после проверок, а не качество самих тестов.
Старые schema-2 claims читаются как незавершённые, без выдуманного результата.

### История действий для независимого ревью — unreleased

У существующего `review-run` есть явный вход `--session-log PROJECT_RELATIVE_JSONL`:
передавайте файл внутри проекта вместе с обычными `--change`, `--role reviewer`,
`--model`, `--base-ref` и `--admission-policy`.
Ревьюер получает ограниченную очищенную хронологию действий и сигналы вроде
«проверка упала, после неё изменились тесты». Это основание проверить исходное
требование, а не автоматическое обвинение в подмене теста.

История входит в идентичность запуска: для resume нужен тот же вход.
Без файла история не считается проверенной. Повреждённый, слишком большой
или выходящий за workspace вход не превращается в PASS.
Сводка не передаёт сырые промпты, команды, содержимое файлов и вывод инструментов;
обычное ревью исходников по-прежнему подчиняется выбранной политике провайдера.
Внешний сервис и автоматические hooks на каждый ход не устанавливаются.

Поддерживаемые входы: OMP JSONL, Claude JSONL с message-envelopes и JSON-массив
tool events. Вход ограничен 2 MiB и 5000 событиями; превышение отклоняется.
Сводка ограничена 500 действиями, 100 предупреждениями и 64 KiB.
Файл истории задаёт оператор: это не подписанная аттестация и не доказательство,
что за пределами лога агент не выполнял других действий.

T2/T3 требуют настоящие execution receipts. `legacy-acceptance.md`, отсутствие
ключа провайдера или статическое `ACCEPT` не заменяют их.

## Обновление

```bash
nullform update --dry-run   # посмотреть
nullform update --yes       # обновить
```

Без фонового автообновления. Человеческие файлы сохраняются (`preserved-assets`).

## Что важно знать

- CLI-гейты — Node.js во всех 8 адаптерах. Денежный резерв `review-run` берётся до отправки; скрытых ретраев нет.
- Лимит `review-run` не охватывает вызовы самого клиента — маршрут выбирайте явно до делегирования.
- Delete-guard — отдельное OMP-расширение, не часть минимальной установки.
- Подробнее: [docs/SETUP.md](docs/SETUP.md) (частые проблемы) и полный текст ниже.

<details>
<summary>Полные оговорки, контракт качества, разработка</summary>

### Продуктовый контракт качества — unreleased

В исходниках `auto-review` проверяет **проект пользователя**: запускает
`build`, `typecheck`, `lint`, `test`; `--require` добавляет обязательные
скрипты, `--check` — команды других стеков:

```bash
node tools/auto-review.mjs --root /path/to/app --require build --require test --json
node tools/auto-review.mjs --root /path/to/python-app --check '["python","-m","pytest"]' --json
```

Пределы runner: 120 секунд и 1 MiB вывода на команду. Статусы: `pass`,
`fail`, `not-applicable`, `unverified`; обязательная невыполненная проверка
блокирует PASS.

### Ограничения

- Delete-guard запрашивает подтверждение опасных Git-восстановлений, но это не sandbox.
- Восстановление установки проверено при прерывании процесса, не при потере питания.
- Неопределённый lock интеграции не снимается автоматически — проверьте владельца.

### Для разработки и аудита

```bash
git clone https://github.com/wdnameless/nullform-workflow.git
cd nullform-workflow
npm ci
node tools/verify.mjs --profile verify   # или --profile audit
node --test tools/tests/*.test.mjs
```

[Переносимый контракт](core/PORTABLE.md) · [Термины](CONTEXT.md) · [Роли](agent/agents/) · [JEV](docs/jev.md)

</details>

## Доказательства, а не обещания

Общее улучшение качества/скорости/стоимости **не доказано** (`not-proven`):
в сохранённых сравнениях три пары дали одинаковую точность при ~двойном
расходе кандидата. SDK-тарифы не сверены со счетами. Новых платных A/B нет.

Что измерено честно: [benchmark-live](docs/benchmark-live.md) (наш T3 vs их T2),
[исправленные дефекты](openspec/changes/oss-product/evidence-comparison.md),
[приёмка релиза](openspec/changes/portable-product-release/oracle-final-publication.md).
В checkout: `nullform evidence`.

## Лицензия

[MIT](LICENSE). Сторонние assets: Apache 2.0 (`skill-creator`, `ui-styling`,
`frontend-design`); SIL OFL 1.1 (шрифты `ui-styling/canvas-fonts`); MIT —
anti-slop порты и адаптация [yegor256/prompt](https://github.com/yegor256/prompt)
(CI-линтеры, Elegant Objects, Angry Tests).
