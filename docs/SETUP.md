# Nullform Workflow — Setup Guide

Три способа установки: от одной команды (skill) до полного CLI. Каждый шаг
оканчивается проверкой — вы всегда знаете, что установка удалась.

Требования: **Node.js ≥ 20.19** (для установки рекомендуются 22/24 LTS),
Git в PATH (для T3 worktrees), интернет для npm/skills.
После нескольких T3-слайсов проверяйте `node tools/worktree-doctor.mjs`: рабочие деревья
копится, а Git отказывается удалять ветку, пока её держит worktree. `--prune` убирает только
те, чья ветка уже влита и в которых нет незакоммиченной работы; всё остальное он только
перечисляет.

---

## Вариант A — Skill для AI-агента (1 команда, 1 минута)

Для Claude Code, Cursor, Codex, OpenCode и любого агента с поддержкой skills.

```bash
npx skills add wdnameless/nullform-workflow --skill nullform
```

Перезапустите агент (skills грузятся на старте). Проверка:

```bash
node tools/skills-doctor.mjs   # из checkout репозитория
```

Успех: `all checks passed (frontmatter, truncation, parity, orphans, names)`.

Что вы получили: процесс Briefing → Build → Review внутри вашего агента,
без отдельного CLI. Дальше — обычная задача агенту, уровни T0–T3 включаются
явно для сложной разработки.

---

## Вариант B — CLI-пакет из npm (полный харнесс, 5 минут)

```bash
npm install -g --ignore-scripts nullform-workflow
nullform init        # мастер: харнесс -> flow -> быстрая настройка режима и ролей -> установка
nullform doctor      # проверка установки
```

### Первый запуск: терминал или HTML

`nullform init` в интерактивном терминале показывает шаг `First-run setup`:
- `1` (Enter) — рекомендованные настройки;
- `2` — язык, режим (`factory`/`lite`/`strict`), политика комментариев и модель для каждой роли (`orchestrator`, `designer`, `fixer`, `reviewer`, `oracle`, `explorer`, `librarian`);
- `3` — пропустить и настроить позже;
- `html` — перейти в браузерный мастер.

Браузерный мастер открывается командами:

```bash
nullform setup --ui --no-open   # установка/выбор харнесса + настройка; --no-open печатает URL без запуска браузера
nullform config ui --no-open    # открыть тот же мастер для повторной настройки
```

Сервер слушает только `127.0.0.1`, выбирает свободный порт (`--port 0` по умолчанию) и использует токен на время запуска. На шаге Review & save выберите личные настройки (`~/.nullform/config.json`) или проектные (`.nullform.json`). При смене файла проверьте список изменений: значения проекта имеют приоритет. Терминальный `init` выбирает существующий проектный файл, иначе — личный.

Модели задаются в формате `provider/model[:effort]`, пустое поле означает дефолт харнесса. Значения сохраняются в `agents.roles` и передаются агенту в `policy.roles` при `factory start`. Harness-ы с нативным выбором модели по ролям могут применять их напрямую; на остальных это переносимое намерение, а не скрытая смена модели. Для OMP-специфичного каталога и нативных `modelRoles` используйте `docs/OMP-ADVANCED.md` и `tools/daily-roles.mjs`.

### Для AI-агента: `nullform setup`

`setup` — агентская команда: сама находит харнесс пользователя, объясняет
причину выбора и печатает план **до** любой записи.

```bash
nullform setup --dry-run            # только план, ничего не пишет
nullform setup --yes                # принять план и установить
nullform setup --harness cursor --project-root . --yes
nullform setup --dry-run --json     # машинно-читаемый план без записи
```

Для первой установки в браузере: `nullform setup --ui --no-open`. UI сам покажет найденные харнессы, выполнит установку по кнопке и сохранит настройки.

Что печатается в плане: каждый найденный харнесс с причиной (`saved-state`,
`project marker …`, `home manifest …`, `command in PATH: …`), выбранная цель,
корень установки и список действий.

Коды выхода: `0` — установлено или уже стоит, `1` — отменено/ошибка,
`2` — неоднозначный детект без `--harness` и без `--yes` (fail-closed).
Без `--yes` в неинтерактивной сессии запись не выполняется: сначала план,
потом подтверждение.

### Самолечение: `nullform heal`

```bash
nullform heal --dry-run     # что будет починено, без изменений
nullform heal               # починить и перепроверить
nullform heal --json
```

Порядок: `doctor` → только разрешённые идемпотентные ремонты
(`reapply-installation`, `restore-managed-files` по хешам из состояния) →
`doctor` снова. Здоровая установка — no-op. Ремонт вне allow-list не
выполняется: команда останавливается и сообщает причину.

Без диалога (примеры):

```bash
nullform init --harness opencode --yes
nullform init --harness cursor --project-root . --yes
```

Адаптеры: **Claude Code · Codex · OpenCode · Cursor · OMP · OpenClaw · Hermes · OpenHuman**.

### Как понять, что установилось

`nullform doctor` печатает построчный отчёт. Здоровая установка:

```text
✓ [PASS] node / harness-files / tools-syntax / tools-smoke / configs / ...
Итог: pass=9 fail=0 warn=4 skip=3 — OK
```

Правила чтения:
- `fail=0` — установка рабочая. WARN допустимы (объяснены ниже).
- `agent-wiring` WARN в режиме repo — норма: checkout не привязан к агенту.
- `version-alignment` WARN — запустите `nullform update` (см. ниже).
- Любой `FAIL` — установка не завершена; читайте `detail` строки.

Дымовой тест workflow (60 секунд, в любом каталоге):

```bash
nullform config show              # проверить активную JSON-конфигурацию
nullform workflow off --project   # выключить workflow для проекта
nullform workflow on --project    # включить обратно
nullform workflow start --tier T1 --task "Проверить установку"
nullform workflow artifact --kind recon --detail "Файлы: нет; проверка: команды отвечают."
nullform workflow check     # должно быть COMPLETE
nullform workflow close
```

---

## Вариант C — Из исходников (для разработки и аудита)

```bash
git clone https://github.com/wdnameless/nullform-workflow.git
cd nullform-workflow
npm ci
node tools/verify.mjs --profile verify   # или --profile audit
node --test tools/tests/*.test.mjs
```

Локальный bin вместо глобального: `node bin/nullform.mjs <команда>`.
Прогресс — в клиенте. Для карты архитектуры попросите агента собрать и экспортировать Floorplan по `core/FACTORY.md`.

---

## Обновление

```bash
nullform update --dry-run   # посмотреть, что изменится
nullform update --yes       # обновить пакет и перепроверить харнесс
```

Выбранный харнесс и путь сохраняются. Фонового автообновления нет — команда
всегда запускается явно. Человеческие файлы сохраняются с пометкой
`preserved-assets`; неизменённые файлы Nullform обновляются молча.

***

## Частые проблемы

| Симптом | Причина | Действие |
|---|---|---|
| `node not found` | Нет Node.js в PATH | Установите Node 20.19+ с nodejs.org |
| doctor FAIL на tools-syntax | Битый checkout | Переустановите: `npm install -g --ignore-scripts nullform-workflow` |
| `version-alignment` WARN | Пакет новее установки | `nullform update --yes` |
| Skill не виден агенту | Нет рестарта | Перезапустите агент после `npx skills add` |
| `omp not found` WARN | OMP не в PATH | Установите OMP или выберите другой харнесс |

## Дальше

- [README](../README.md) — как работать (уровни T0–T3), структура, ограничения.
- [Benchmark](benchmark-live.md) — живые цифры против Autopilot.
- `nullform evidence` — проверяемые свидетельства качества (и честные границы).
- `nullform capabilities` — границы поддержки вашего адаптера.
