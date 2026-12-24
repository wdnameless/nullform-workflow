#!/usr/bin/env node
/**
 * tools/mutation-test.mjs — Инструмент мутационного тестирования (Mutation Testing Engine).
 *
 * Проверяет качество тестов путём внесения намеренных мутаций в код (инверсия условий,
 * замена операторов сравнения, логических и арифметических операций, возврат ложных значений)
 * и проверки, что тестовый набор «убивает» мутантов (тесты падают).
 *
 * Если мутант выжил (тесты прошли) — в тестах обнаружена «дыра» (недостаточное покрытие поведением).
 *
 * CLI опции:
 *   --target <file>       Целевой файл с кодом для внесения мутаций (обязателен)
 *   --cmd <command>       Команда запуска тестов (по умолчанию: node --test)
 *   --threshold <n>       Минимально допустимый процент убитых мутантов (0-100, по умолчанию: 80)
 *   --max-mutants <n>     Максимальное количество мутантов для проверки (по умолчанию: 50)
 *   --timeout-sec <n>     Таймаут одного прогона теста в секундах (по умолчанию: 30)
 *   --dry-run             Показать список генерируемых мутантов без выполнения тестов
 *   --check               Завершить с exit 1, если процент убитых мутантов ниже threshold
 *   --json                Машиночитаемый вывод JSON
 *   --help, -h            Справка
 */

import { readFileSync, writeFileSync, existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const MUTATION_OPERATORS = [
  // 1. Операторы сравнения
  {
    name: "equality-inversion",
    description: "=== <-> !==",
    find: /===/g,
    replace: "!==",
  },
  {
    name: "inequality-inversion",
    description: "!== <-> ===",
    find: /!==/g,
    replace: "===",
  },
  {
    name: "comparison-greater",
    description: "> to <=",
    find: /(?<=\s)>(?=\s)/g,
    replace: "<=",
  },
  {
    name: "comparison-less",
    description: "< to >=",
    find: /(?<=\s)<(?=\s)/g,
    replace: ">=",
  },
  {
    name: "comparison-greater-equal",
    description: ">= to <",
    find: />=/g,
    replace: "<",
  },
  {
    name: "comparison-less-equal",
    description: "<= to >",
    find: /<=/g,
    replace: ">",
  },

  // 2. Логические операторы
  {
    name: "logical-and",
    description: "&& to ||",
    find: /&&/g,
    replace: "||",
  },
  {
    name: "logical-or",
    description: "|| to &&",
    find: /\|\|/g,
    replace: "&&",
  },

  // 3. Булевы константы
  {
    name: "boolean-true",
    description: "true to false",
    find: /\btrue\b/g,
    replace: "false",
  },
  {
    name: "boolean-false",
    description: "false to true",
    find: /\bfalse\b/g,
    replace: "true",
  },

  // 4. Арифметические операторы
  {
    name: "arithmetic-add",
    description: "+ to -",
    find: /(?<=\w\s*)\+(?=\s*\w)/g,
    replace: "-",
  },
  {
    name: "arithmetic-sub",
    description: "- to +",
    find: /(?<=\w\s*)-(?=\s*\w)/g,
    replace: "+",
  },

  // 5. Граничные возвраты
  {
    name: "return-zero",
    description: "return 0 to return 1",
    find: /\breturn\s+0;/g,
    replace: "return 1;",
  },
  {
    name: "return-null",
    description: "return null to return undefined",
    find: /\breturn\s+null;/g,
    replace: "return undefined;",
  },
  {
    name: "return-empty-string",
    description: 'return "" to return "mutant"',
    find: /\breturn\s+["']["'];/g,
    replace: 'return "mutant";',
  },
];

/**
 * Генерирует список мутантов для заданного исходного кода.
 * @param {string} sourceCode
 * @param {object} [options]
 * @param {number} [options.maxMutants=50]
 * @param {Set<number>|number[]} [options.onlyLines] номера строк (1-based), вне которых мутанты не генерятся
 * @returns {Array<object>}
 */
function stripStringLiterals(line) {
  return line.replace(/(["'`])(?:(?!\1)[^\\]|\\.)*\1/g, '""');
}

function isSkippableLine(trimmed, codeOnly) {
  if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) return true;
  if (/^\s*(?:import|export)[^"']*from\s*""\s*;?\s*$/.test(codeOnly)) return true;
  // ponytail: мутации внутри строковых литералов (help-тексты, пути импортов) — шум:
  // тесты их не ловят по дизайну, а скор падает. ceiling: построчный эвристик, сломается
  // на многострочных template-литералах. upgrade: AST-мутатор при переходе на парсер.
  return !/===|!==|<=|>=|&&|\|\||\btrue\b|\bfalse\b|(?<=\w\s*)[+-](?=\s*\w)|(?<=\s)[<>](?=\s)|\breturn\s+(?:0|null|["']["'])/.test(codeOnly);
}

function codeMatches(line, codeOnly, op) {
  // Совпадение внутри строкового литерала — шум: в codeOnly там кавычки/пустота.
  return [...line.matchAll(op.find)].filter((m) => codeOnly.slice(m.index, m.index + m[0].length) === m[0]);
}

function buildMutant(lines, lineIdx, line, trimmed, op, m, id) {
  const mutatedLine = line.slice(0, m.index) + op.replace + line.slice(m.index + m[0].length);
  if (mutatedLine === line) return null;
  const mutatedLines = [...lines];
  mutatedLines[lineIdx] = mutatedLine;
  return { id, operator: op.name, description: op.description, lineNumber: lineIdx + 1,
    originalLine: trimmed, mutatedLine: mutatedLine.trim(), mutatedCode: mutatedLines.join("\n") };
}

export function generateMutants(sourceCode, options = {}) {
  const maxMutants = options.maxMutants || 50;
  const onlyLines = options.onlyLines ? new Set(options.onlyLines) : null;
  const mutants = [];
  const lines = sourceCode.split("\n");
  let mutantId = 1;
  for (let lineIdx = 0; lineIdx < lines.length && mutants.length < maxMutants; lineIdx++) {
    if (onlyLines && !onlyLines.has(lineIdx + 1)) continue;
    mutantId = mutateLine(lines, lineIdx, mutants, mutantId, maxMutants);
  }
  return mutants;
}

function mutateLine(lines, lineIdx, mutants, mutantId, maxMutants) {
  const line = lines[lineIdx];
  const trimmed = line.trim();
  const codeOnly = stripStringLiterals(line);
  if (isSkippableLine(trimmed, codeOnly)) return mutantId;
  for (const op of MUTATION_OPERATORS) {
    if (mutants.length >= maxMutants) break;
    for (const m of codeMatches(line, codeOnly, op)) {
      if (mutants.length >= maxMutants) break;
      const built = buildMutant(lines, lineIdx, line, trimmed, op, m, mutantId);
      if (built) { mutants.push(built); mutantId++; }
    }
  }
  return mutantId;
}

/**
 * Выполняет мутационное тестирование одного файла.
 * @param {object} options
 * @param {string} options.targetPath
 * @param {string} [options.testCmd="node --test"]
 * @param {number} [options.threshold=80]
 * @param {number} [options.maxMutants=50]
 * @param {number} [options.timeoutSec=30]
 * @param {boolean} [options.dryRun=false]
 * @returns {object}
 */
export function runMutationTesting(options) {
  const {
    targetPath,
    testCmd = "node --test",
    threshold = 80,
    maxMutants = 50,
    timeoutSec = 30,
    dryRun = false,
    onlyLines = null,
  } = options;

  const absTarget = resolve(targetPath);
  if (!existsSync(absTarget)) {
    throw new Error(`Целевой файл не найден: ${absTarget}`);
  }

  const originalSource = readFileSync(absTarget, "utf8");
  const mutants = generateMutants(originalSource, { maxMutants, onlyLines });

  if (dryRun) {
    return {
      target: absTarget,
      totalMutants: mutants.length,
      threshold,
      dryRun: true,
      status: "SKIPPED",
      passed: false,
      mutants: mutants.map((m) => ({
        id: m.id,
        operator: m.operator,
        lineNumber: m.lineNumber,
        originalLine: m.originalLine,
        mutatedLine: m.mutatedLine,
      })),
    };
  }

  // 1. Предварительная проверка: тесты на исходном коде ДОЛЖНЫ проходить
  const runTests = () => {
    const settings = { encoding: "utf8", timeout: timeoutSec * 1000, windowsHide: true };
    return options.suite
      ? spawnSync(process.execPath, ["--test", options.suite], settings)
      : spawnSync(testCmd, { ...settings, shell: true });
  };
  const initialRun = runTests();

  if (initialRun.status !== 0) {
    throw new Error(
      `Базовый набор тестов упал на исходном коде (exit code: ${initialRun.status}). ` +
        `Мутационное тестирование требует исходно зелёных тестов.`
    );
  }

  const results = [];
  let killed = 0;
  let survived = 0;
  let timeouts = 0;

  try {
    for (const mutant of mutants) {
      // Подменяем файл мутантом
      writeFileSync(absTarget, mutant.mutatedCode, "utf8");

      const run = runTests();
      const isTimeout = run.error?.code === "ETIMEDOUT";
      if (!isTimeout && (run.error || run.status === null)) {
        throw new Error(`Mutation test execution failed: ${run.error?.code ?? run.signal}`);
      }
      const isKilled = !isTimeout && run.status !== 0;
      if (isTimeout) {
        timeouts++;
      } else if (isKilled) {
        killed++;
      } else {
        survived++;
      }

      results.push({
        id: mutant.id,
        operator: mutant.operator,
        lineNumber: mutant.lineNumber,
        originalLine: mutant.originalLine,
        mutatedLine: mutant.mutatedLine,
        status: isTimeout ? "timeout" : isKilled ? "killed" : "survived",
        exitCode: run.status,
      });
    }
  } finally {
    // ВСЕГДА восстанавливаем исходный файл на диске
    writeFileSync(absTarget, originalSource, "utf8");
  }

  const total = mutants.length;
  const score = total > 0 ? Number(((killed / total) * 100).toFixed(1)) : 0;
  const passed = total > 0 && timeouts === 0 && score >= threshold;
  const status = total === 0 || timeouts ? "INCONCLUSIVE" : passed ? "PASS" : "FAIL";

  return {
    target: absTarget,
    totalMutants: total,
    killed,
    survived,
    timeouts,
    mutationScore: score,
    threshold,
    passed,
    status,
    results,
  };
}

/**
 * Человекочитаемое RU форматирование отчёта.
 * @param {object} summary
 * @returns {string}
 */
export function formatMutationReport(summary) {
  const lines = [];
  lines.push("============================================================");
  lines.push("           ОТЧЁТ МУТАЦИОННОГО ТЕСТИРОВАНИЯ (MUTATION TEST)   ");
  lines.push("============================================================");
  lines.push(`Целевой файл:          ${summary.target}`);
  lines.push(`Всего мутантов:        ${summary.totalMutants}`);
  lines.push(`Убито (тесты упали):   ${summary.killed} (таймауты: ${summary.timeouts || 0})`);
  lines.push(`Выжило (тесты прошли): ${summary.survived}`);
  lines.push(`Мутационный скор:      ${summary.mutationScore}% (порог: ${summary.threshold}%)`);
  const status = summary.status ?? (summary.totalMutants === 0 ? "INCONCLUSIVE" : summary.passed ? "PASS" : "FAIL");
  lines.push(`Статус:                ${status}`);
  lines.push(`Статус качества:       ${status === "PASS" ? "В НОРМЕ (PASSED)" : status === "FAIL" ? "ТРЕБУЕТСЯ ДОРАБОТКА ТЕСТОВ (FAILED)" : "НЕОПРЕДЕЛЁН (INCONCLUSIVE)"}`);
  lines.push("------------------------------------------------------------");

  if (summary.survived > 0) {
    lines.push("ВЫЖИВШИЕ МУТАНТЫ (дыры в тестовом покрытии):");
    const survivedList = summary.results.filter((r) => r.status === "survived");
    for (const s of survivedList) {
      lines.push(`  [Мутант #${s.id}] Строка ${s.lineNumber} (${s.operator}):`);
      lines.push(`    Было : ${s.originalLine}`);
      lines.push(`    Стало: ${s.mutatedLine}`);
    }
    lines.push("------------------------------------------------------------");
  }

  return lines.join("\n");
}

function flagValue(arg, name, argv, i) {
  return arg.startsWith(`--${name}=`) ? arg.slice(name.length + 3) : argv[i + 1];
}

function takesSeparateValue(arg, name) {
  return arg === `--${name}`;
}

function parseLinesList(raw) {
  const nums = [];
  for (const part of String(raw).split(",")) {
    const m = part.trim().match(/^(\d+)(?:-(\d+))?$/);
    if (!m) return [];
    const a = Number.parseInt(m[1], 10), b = m[2] ? Number.parseInt(m[2], 10) : a;
    for (let n = Math.min(a, b); n <= Math.max(a, b); n++) nums.push(n);
  }
  return nums;
}

function checkThreshold(options, raw) {
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
    options.errors.push(`--threshold требует число от 0 до 100 (получено: ${JSON.stringify(raw)})`);
  } else options.threshold = parsed;
}

function checkMaxMutants(options, raw) {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    options.errors.push(`--max-mutants требует целое число >= 1 (получено: ${JSON.stringify(raw)})`);
  } else options.maxMutants = parsed;
}

function checkTimeoutSec(options, raw) {
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    options.errors.push(`--timeout-sec требует положительное число (получено: ${JSON.stringify(raw)})`);
  } else options.timeoutSec = parsed;
}

function checkLines(options, raw) {
  const nums = parseLinesList(raw);
  if (nums.length === 0 || nums.some((n) => !Number.isFinite(n) || n < 1)) {
    options.errors.push(`--lines требует список номеров/диапазонов через запятую (получено: ${JSON.stringify(raw)})`);
  } else options.onlyLines = nums;
}

const VALUED_APPLIERS = { threshold: checkThreshold, "max-mutants": checkMaxMutants,
  "timeout-sec": checkTimeoutSec, lines: checkLines };

function applyValuedFlag(options, name, raw) {
  if (name === "target") options.target = raw;
  else if (name === "cmd") options.cmd = raw;
  else if (name === "suite") options.suite = raw;
  else VALUED_APPLIERS[name]?.(options, raw);
}

const VALUED_FLAGS = new Set(["target", "cmd", "suite", "threshold", "max-mutants", "timeout-sec", "lines"]);
const KNOWN_FLAGS = new Set([...VALUED_FLAGS, "dry-run", "check", "json", "help"]);

export function parseArgs(argv = []) {
  const options = {
    target: null,
    cmd: "node --test",
    threshold: 80,
    maxMutants: 50,
    timeoutSec: 30,
    onlyLines: null,
    dryRun: false,
    check: false,
    json: false,
    help: false,
    errors: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") options.help = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--check") options.check = true;
    else if (arg === "--json") options.json = true;
    else if (arg.startsWith("--")) {
      const name = arg.slice(2).split("=")[0];
      if (!KNOWN_FLAGS.has(name)) options.errors.push(`неизвестный параметр: ${arg}`);
      else if (VALUED_FLAGS.has(name)) {
        const raw = flagValue(arg, name, argv, i);
        if (takesSeparateValue(arg, name)) i++;
        applyValuedFlag(options, name, raw);
      }
    }
  }

  return options;
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);

  if (opts.help) {
    const help = `mutation-test.mjs — Инструмент мутационного тестирования (Stryker-style)

Использование:
  node tools/mutation-test.mjs --target <file> [параметры]

Параметры:
  --target <path>     Целевой файл с кодом (обязателен)
  --cmd <command>     Команда запуска тестов (по умолчанию: node --test)
  --threshold <n>     Минимальный % убитых мутантов (по умолчанию: 80)
  --max-mutants <n>   Максимум мутантов для проверки (по умолчанию: 50)
  --lines <a,b-c>     Мутировать только эти строки (1-based); диапазоны через дефис
  --dry-run           Показать мутантов без запуска тестов
  --check             Завершить с exit 1, если score < threshold
  --json              Вывод в формате JSON
  -h, --help          Показать эту справку
`;
    process.stdout.write(help);
    return 0;
  }

  if (opts.errors.length > 0) {
    for (const e of opts.errors) {
      process.stderr.write(`Ошибка: ${e}\n`);
    }
    return 2;
  }

  if (!opts.target) {
    if (opts.dryRun && existsSync("tools/verify.mjs")) {
      opts.target = "tools/verify.mjs";
    } else {
      process.stderr.write("Ошибка: параметр --target <file> обязателен.\n");
      return 2;
    }
  }

  try {
    const result = runMutationTesting({
      targetPath: opts.target,
      testCmd: opts.cmd,
      suite: opts.suite,
      threshold: opts.threshold,
      maxMutants: opts.maxMutants,
      timeoutSec: opts.timeoutSec,
      dryRun: opts.dryRun,
      onlyLines: opts.onlyLines,
    });

    if (opts.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    } else if (opts.dryRun) {
      process.stdout.write(`Сгенерировано ${result.totalMutants} мутантов для ${result.target}:\n`);
      for (const m of result.mutants) {
        process.stdout.write(`  [#${m.id}] Строка ${m.lineNumber} (${m.operator}): ${m.originalLine} -> ${m.mutatedLine}\n`);
      }
    } else {
      process.stdout.write(formatMutationReport(result) + "\n");
    }

    if (opts.check && !result.passed) {
      return 1;
    }
    return 0;
  } catch (err) {
    process.stderr.write(`Ошибка мутационного тестирования: ${err.message}\nСтатус:                INCONCLUSIVE\n`);
    return 1;
  }
}

if (process.argv[1] && (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })()) {
  process.exitCode = main(process.argv.slice(2));
}
