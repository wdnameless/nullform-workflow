# Nullform Workflow

**Переносимый инженерный workflow-харнесс поверх любого AI coding-агента.**

Для разработки — конструктивная критика, уточняющий опрос, план, реализация без лишних комментариев, саморевью, исполняемые проверки и явная приёмка в чате с накоплением проверенного опыта. Для обычных вопросов и поиска — прямой ответ.

[![npm](https://img.shields.io/npm/v/nullform-workflow?color=171717)](https://www.npmjs.com/package/nullform-workflow)
[![CI](https://github.com/wdnameless/nullform-workflow/actions/workflows/repo-gate.yml/badge.svg)](https://github.com/wdnameless/nullform-workflow/actions/workflows/repo-gate.yml)
[![typos](https://github.com/wdnameless/nullform-workflow/actions/workflows/typos.yml/badge.svg)](https://github.com/wdnameless/nullform-workflow/actions/workflows/typos.yml)
[![actionlint](https://github.com/wdnameless/nullform-workflow/actions/workflows/actionlint.yml/badge.svg)](https://github.com/wdnameless/nullform-workflow/actions/workflows/actionlint.yml)
[![MIT](https://img.shields.io/badge/license-MIT-171717)](LICENSE)
[![skills.sh](https://skills.sh/b/wdnameless/nullform-workflow/nullform)](https://skills.sh/wdnameless/nullform-workflow/nullform)

[Установка за 1 минуту](#установка-за-1-минуту) · [Включение и выключение](#включение-и-выключение-nullform-workflow-on--off) · [JSON-конфиг](#конфигурация-json) · [Стандарты инженерии](#встроенные-инженерные-стандарты) · [Как работает](#как-работает-фабрика) · [Floorplan](#архитектурная-карта-floorplan) · [Доказательства](#доказательства-и-честные-границы)

---

## Зачем Nullform

Большинство AI-агентов падают не из-за слабой модели, а из-за отсутствия дисциплины исполнения:
- бросаются писать код без выяснения ограничений и слепо соглашаются со слабой или невозможной идеей;
- заявляют «готово», не прогнав реальные проверки на финальных файлах;
- замусоривают код AI-комментариями и закомментированным кодом;
- забывают проектный опыт или наоборот сохраняют непроверенные догадки в память;
- привязывают процесс к одному клиенту или конкретному провайдеру.

**Nullform выносит проверку переходов, исполнение команд и память в независимое Node.js-ядро** и подключается к вашему текущему харнессу без переключения модели и без скрытых платных вызовов.

Адаптеры: **Claude Code · OpenAI Codex · OpenCode · Cursor · Oh My Pi (OMP) · OpenClaw · Hermes · OpenHuman** + декларативный `custom`-контракт.

---

## Установка за 1 минуту

Требуется **Node.js ≥ 20.19** (и Git для worktrees / Floorplan).

### Вариант 1 — Полный CLI-харнесс (рекомендуется)

Даёт исполняемые гейты `factory` / `workflow`, мгновенный выключатель `on/off`, валидируемый JSON-конфиг, `doctor`, `floorplan` и локальную статистику пойманных дефектов.

```bash
npm install -g --ignore-scripts nullform-workflow
nullform init       # выберите ваш харнесс (или: nullform setup --yes)
nullform doctor     # fail=0 -> OK
```

Установка из клона репозитория:

```bash
git clone https://github.com/wdnameless/nullform-workflow.git
cd nullform-workflow
npm ci --ignore-scripts
node bin/nullform.mjs init
```

### Вариант 2 — Только Skill (без установки CLI)

```bash
npx skills add wdnameless/nullform-workflow --skill nullform
```

Перезапустите агент. Skill передаёт правила и протокол в агент, но не устанавливает бинарник `nullform` (для исполняемых гейтов и выключателя адаптеров используйте Вариант 1).

📖 Подробный гайд установки, диагностики и самолечения (`nullform setup`, `nullform heal`, `nullform update`): **[docs/SETUP.md](docs/SETUP.md)**.

---

## Включение и выключение (`/nullform workflow on | off`)

Nullform можно мгновенно включить или выключить в любой момент — прямо в чате с агентом или из терминала:

**В чате с агентом:**
- `/nullform workflow off` — выключить workflow и работать напрямую без гейтов.
- `/nullform workflow on` — включить workflow обратно.
- `/nullform workflow off --project` — выключить только для текущего репозитория.

**В терминале:**
```bash
nullform workflow off                 # выключить (проект если есть .nullform.json, иначе глобально)
nullform workflow on                  # включить обратно
nullform workflow off --project       # только для текущего проекта (.nullform.json)
nullform workflow off --global        # глобально (~/.nullform/config.json + свернуть блок адаптера)
nullform workflow toggle-status       # проверить текущее состояние ON / OFF
```

Что происходит при выключении:
1. В конфиге выставляется `"enabled": false`.
2. При глобальном `off` управляемый блок `<!-- BEGIN NULLFORM WORKFLOW -->` в файле инструкций вашего харнесса (`CLAUDE.md`, `AGENTS.md`, `.cursor/rules/00-workflow.mdc` и т.д.) сворачивается в **3-строчную заглушку** (минимальный след в контексте; ваши собственные заметки и правила вне блока никогда не трогаются).
3. CLI `nullform factory` отказывается запускать гейты (`WORKFLOW_DISABLED`), а расширение OMP переходит в спящий режим.
4. По команде `/nullform workflow on` (или `nullform workflow on`) всё восстанавливается одной командой.

---

## Конфигурация (JSON)

Настройки хранятся в строго валидируемом JSON с предсказуемым наследованием:

1. Встроенные дефолты: [`templates/nullform.config.json`](templates/nullform.config.json) (схема: [`templates/nullform.config.schema.json`](templates/nullform.config.schema.json))
2. Глобальный конфиг пользователя: `~/.nullform/config.json`
3. Проектный оверрайд: `<project>/.nullform.json` (высший приоритет; безопасно коммитить в репозиторий команды)

Неизвестные ключи, неверные типы и любые секреты отклоняются (fail-closed).

```bash
nullform config show                                       # итоговый конфиг и пути источников
nullform config init --project                             # создать полный .nullform.json
nullform config get coding.commentsPolicy                  # прочитать параметр
nullform config set coding.commentsPolicy why-only --project
nullform config set mode strict --project                  # включить строгий режим T0–T3
nullform config validate                                   # проверить валидность JSON и схемы
nullform config reset --project                            # сбросить к дефолтам
```

Вы также можете настраивать Nullform естественным языком через агента (например: *«Разреши комментарии why-only в этом проекте и включи adversarial-ревью»*). Агент следует строгим правилам из **[`core/CONFIG.md`](core/CONFIG.md)**: никогда не меняет конфиг без вашего запроса, предупреждает перед ослаблением гейтов безопасности и применяет изменения только через валидирующий CLI.

<details>
<summary>Полный шаблон конфигурации по умолчанию (`templates/nullform.config.json`)</summary>

```json
{
  "schemaVersion": 1,
  "enabled": true,
  "mode": "factory",
  "language": "auto",
  "intake": {
    "enabled": true,
    "maxQuestions": 5,
    "groupInSingleRound": true,
    "skipWhenClear": true,
    "proactiveCritique": true,
    "warnOnImpossible": true,
    "raiseToQualityStandard": true
  },
  "coding": {
    "commentsPolicy": "none",
    "allowDocstrings": false,
    "forbidCommentedOutCode": true,
    "solutionLadder": true,
    "noUnrequestedDependencies": true,
    "preserveUnrelatedEdits": true
  },
  "execution": {
    "maxReviewAttempts": 3,
    "checkTimeoutMs": 60000,
    "requireActualChange": true,
    "requireAcceptanceCard": true,
    "delegation": "native-first"
  },
  "review": {
    "selfReviewRequired": true,
    "adversarialMode": false,
    "strictQualityGates": false,
    "requireFrozenStageB": false,
    "requireBlindOracle": false
  },
  "learning": {
    "enabled": true,
    "requireExplicitHumanApproval": true,
    "maxRecalledLessons": 5,
    "verifyLessonFilesUnchanged": true
  },
  "floorplan": {
    "enabled": true,
    "defaultInclude": ["flows", "notes"]
  },
  "omp": {
    "adaptiveExtension": true,
    "profile": "guided",
    "contextProjection": true,
    "autoCheckOnStop": true
  },
  "safety": {
    "confirmDestructiveGit": true,
    "redactSecrets": true,
    "forbidUnsolicitedPaidCalls": true,
    "forbidSilentTestWeakening": true
  }
}
```

</details>

---

## Встроенные инженерные стандарты

Активны по умолчанию во всех адаптерах и передаются агенту при каждом запуске задачи через `policy` (любой пункт можно переопределить в JSON-конфиге):

1. **Без комментариев в коде по умолчанию (`coding.commentsPolicy: "none"`):** агент не пишет комментарии и избыточные докстринги в код. Исключения: обязательные лицензионные заголовки, прагмы инструментов (`@ts-expect-error`, директивы линтера) или прямой запрос пользователя. Закомментированный код запрещён — историю хранит Git. При необходимости переключите на `"why-only"` или `"standard"`.
2. **Конструктивная критика и доведение до стандарта (`intake.proactiveCritique`, `intake.raiseToQualityStandard`):** агент не исполняет вслепую хрупкие, небезопасные или сырые идеи. Он указывает на архитектурные риски, пограничные случаи и уязвимости, предлагает более сильную стандартную альтернативу и оформляет проверяемые критерии до редактирования кода.
3. **Предупреждение о невозможном (`intake.warnOnImpossible`):** если требование противоречиво, технически невозможно, заблокировано ограничениями платформы/доступа или не имеет проверяемых предпосылок, агент останавливается заранее и прямо объясняет, что невозможно и какие есть рабочие альтернативы — вместо тихих заглушек и ложных отчётов.
4. **Лестница решений (`coding.solutionLadder`):** переиспользование существующего кода → stdlib → возможности платформы → уже установленные зависимости → минимальный чистый код. Новые зависимости без запроса не добавляются.

---

## Как работает фабрика

После `nullform init` просто откройте новую сессию вашего клиента и поставьте задачу разработки.

```text
  Ваша задача
       │
       ▼
  1. Intake      — анализ кода, критика рисков, один сгруппированный опрос (только нерешённое)
       │
       ▼
  2. Plan        — шаги, список файлов и исполняемые команды проверки по каждому требованию
       │
       ▼
  3. Implement   — реализация по стандартам, саморевью, запуск проверок CLI (до maxReviewAttempts)
       │
       ▼
  4. Acceptance  — карточка с проверками, ограничениями, квитанцией и предлагаемым уроком
       │
     /   \
Доработать  «Принимаю»
    │           │
Implement   Сохранение проверенного урока (используется в следующих задачах, пока файлы актуальны)
```

- Контракт фабрики: **[`core/FACTORY.md`](core/FACTORY.md)** (одинаков для всех моделей и клиентов).
- Исполняемое ядро проверяет фазы, привязывает требования к реальным командам, запрещает принимать работу при падающих проверках или устаревшем diff (`STALE`), и сохраняет опыт **только** после вашего явного согласия.
- Обычные вопросы и поиск выполняются напрямую без лишней церемонии.

### Строгий режим T0–T3 (по запросу)

Для крупных архитектурных задач и релизов можно включить `mode: "strict"` или использовать явные дорожки T0–T3 ([`core/PORTABLE.md`](core/PORTABLE.md)):

| Уровень | Когда | Что требуется |
| --- | --- | --- |
| **T0** | Локальная правка в 1–2 известных файлах | Объявить уровень |
| **T1** | Несколько файлов или незнакомый участок | Рекогносцировка (`recon`) и проверка |
| **T2** | Новый модуль или архитектурное изменение | Манифест `R##`, OpenSpec, frozen Stage B, независимая приёмка |
| **T3** | Несколько независимых фич | T2 по частям и изолированные git worktrees |

```bash
nullform workflow start --tier T1 --task "Исправить экспорт отчёта"
nullform workflow artifact --kind recon --detail "Файлы: src/export.mjs; проверка: node --test"
nullform workflow check
nullform workflow close
```

---

## Архитектурная карта Floorplan

Nullform интегрирует [Floorplan](https://github.com/haydenschmitty/floorplan) без отдельного платного API и без автозапуска серверов. Просто попросите агента:

> «Собери Floorplan этого проекта на русском и покажи основные потоки данных»

Или запустите шаги через CLI:
```bash
nullform floorplan setup    # первый раз: загружает закреплённую ревизию (нужны Git и сеть)
nullform floorplan scan     # сканирует структуру и связи
# агент формирует floorplan/architecture.json по схеме
nullform floorplan build
nullform floorplan export   # создаёт автономный HTML-файл floorplan/map.html
```

Откройте `floorplan/map.html` в браузере: обзор подсистем, погружение по двойному клику, поиск (`/`), инспектор (`P`) и пошаговые маршруты (`Flows`). Рабочий каталог `floorplan/` может содержать локальные пути — не публикуйте его автоматически.

---

## Доказательства и честные границы

Мы не придумываем маркетинговые цифры.

1. **Измеряйте пользу на своём проекте:** команда `nullform factory stats` показывает реальные локальные факты по `.workflow/factory/*.json`: сколько задач принято, сколько дефектов/провалов проверок поймано **до** предъявления вам (`caughtBeforeAcceptance`), сколько проверок пройдено и сколько актуальных уроков активно.
2. **Контролируемое сравнение:** `nullform workflow compare --input pairs.json` позволяет честно сравнить baseline и candidate на одних и тех же задачах, моделях и коммитах.
3. **Честный статус бенчмарков:** универсальное улучшение качества/скорости/стоимости для всех моделей **не заявляется как доказанный универсальный факт** (`not-proven` без независимых парных прогонов на вашем стеке). Измеренные материалы репозитория: [benchmark-live](docs/benchmark-live.md), [исправленные дефекты](openspec/changes/oss-product/evidence-comparison.md), [приёмка релиза](openspec/changes/portable-product-release/oracle-final-publication.md), а также `nullform evidence`.
4. **Границы гарантий:**
   - CLI проверяет переходы, запускает команды проверок и сверяет неизменность заявленных файлов.
   - Качество вопросов, глубина саморевью и соблюдение текстовых правил зависят от выбранной модели и хоста.
   - Инструкции не заменяют песочницу ОС. Не добавляйте `.workflow/` в Git и не запускайте чужие планы без проверки команд.
   - Управляемое ревью (`review-run`) работает через Node-транспорт `nullform-http-v1` на всех 8 адаптерах (OMP и Bun не требуются), но только с явной политикой расходов (`--admission-policy`) и без скрытых платных вызовов.

---

## Структура репозитория

| Путь | Назначение |
| --- | --- |
| `bin/nullform.mjs` | Единый CLI: `init`, `setup`, `heal`, `doctor`, `update`, `workflow`, `config`, `factory`, `floorplan`, `quality`, `capabilities`, `evidence` |
| `core/FACTORY.md` | Контракт фабрики разработки по умолчанию и инженерные стандарты |
| `core/CONFIG.md` | Справочник JSON-конфигурации и правила настройки агентом |
| `core/PORTABLE.md` | Каноническая спецификация строгого режима 4-Wave SDD (T0–T3) |
| `templates/nullform.config.json` | Полный шаблон конфигурации + JSON Schema |
| `tools/workflow/` | Исполняемое ядро: `factory.mjs`, `config.mjs`, `toggle.mjs`, `floorplan.mjs`, `claims.mjs`, `workspaces.mjs` |
| `tools/installation/` | 8 адаптеров, профили, инспекция, атомарный журнал установки и отката |
| `tools/review/` | Контролируемый Node HTTP-транспорт, лимит расходов, evidence |
| `skills/` | Встроенные и opt-in навыки (`nullform`, `code-comment-hygiene`, `diagnosing-bugs`, `elegant-objects` и др.) |
| `docs/OMP-ADVANCED.md` | Продвинутые инструменты OMP, `runtime`, `daily-roles`, `route`, `improve`, `compare` |

## Обновление и аудит

```bash
nullform update --dry-run
nullform update --yes
```

Разработка и запуск полного набора проверок из checkout:

```bash
npm ci --ignore-scripts
npm run lint
node tools/code-size.mjs check --root .
node tools/verify.mjs --profile verify
node --test tools/tests/*.test.mjs
```

## Лицензия

[MIT](LICENSE). Сторонние assets: Apache 2.0 (`skill-creator`, `ui-styling`, `frontend-design`); SIL OFL 1.1 (шрифты `ui-styling/canvas-fonts`); MIT — anti-slop порты и адаптация [yegor256/prompt](https://github.com/yegor256/prompt) (CI-линтеры, Elegant Objects, Angry Tests).
