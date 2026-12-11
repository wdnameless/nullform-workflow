#!/usr/bin/env node
/**
 * tools/ua-graph.mjs — опциональный enrichment-слой архитектуры из графа
 * Understand-Anything (Egonex-AI, MIT): `.ua/knowledge-graph.json` или legacy
 * `.understand-anything/knowledge-graph.json` анализируемого проекта.
 *
 * Почему адаптер, а не замена: UA-дашборд требует pnpm/React-сборку, Node 22+ и
 * LLM-пайплайн с токенами — это несовместимо с zero-dep stdlib дашбордом,
 * офлайн-работой и статическим fallback. А JSON-контракт графа (version,
 * project, nodes, edges, layers, tour) — открытый, и его слои/тур/саммари
 * проецируются на наши модули без единой зависимости.
 *
 * Никогда не бросает: отсутствие, мусор или перевес файла дают {found:false}.
 * Пути графа — релятивные, как files[].name у scanModules; `..`/абсолютные
 * отбрасываются здесь, а не у вызывающего.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const CANDIDATES = [".understand-anything/knowledge-graph.json", ".ua/knowledge-graph.json"];
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_NODES = 5000;
const MAX_LAYERS = 32;
const MAX_TOUR = 64;
const MAX_FILES_PER_LAYER = 50;
const MAX_FILES_PER_STEP = 20;
const MAX_SUMMARIES = 500;

const cleanPath = (p) => {
  const s = String(p || "").replace(/\\/g, "/").replace(/^\.\/+/, "").trim();
  if (!s || s.startsWith("/") || /(^|\/)\.\.(\/|$)/.test(s)) return null;
  return s.slice(0, 300);
};

const cleanStr = (v, max = 200) => String(v ?? "").slice(0, max);

/** Первый существующий кандидат; legacy-каталог побеждает (правило самого UA). */
export function locateUaGraph(absRoot) {
  try {
    for (const rel of CANDIDATES) {
      if (existsSync(join(String(absRoot), rel))) return rel;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Прочитать и спроецировать UA-граф на файлы проекта.
 * layers[].files и tour[].files — релятивные пути для стыка с moduleIdOf.
 */
export function readUaGraph(absRoot, { maxBytes = MAX_BYTES } = {}) {
  const notFound = (reason) => ({ found: false, reason });
  const rel = locateUaGraph(absRoot);
  if (!rel) return notFound("missing");
  const full = join(String(absRoot), rel);
  try {
    if ((statSync(full).size || 0) > maxBytes) return notFound("oversize");
    const raw = JSON.parse(readFileSync(full, "utf8"));
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.nodes)) return notFound("malformed");

    const byId = new Map(); // id → { file, summary }
    const summariesByFile = {};
    let summaryCount = 0;
    for (const n of raw.nodes.slice(0, MAX_NODES)) {
      if (!n || typeof n !== "object") continue;
      const file = cleanPath(n.filePath);
      if (typeof n.id === "string" && n.id) byId.set(n.id.slice(0, 200), file);
      if (file && n.type === "file" && summaryCount < MAX_SUMMARIES && !(file in summariesByFile)) {
        summariesByFile[file] = cleanStr(n.summary, 500);
        summaryCount++;
      }
    }

    const filesOf = (ids, cap) => {
      const out = [];
      const seen = new Set();
      for (const id of (Array.isArray(ids) ? ids : []).slice(0, cap * 4)) {
        const file = byId.get(String(id));
        if (file && !seen.has(file)) {
          seen.add(file);
          out.push(file);
          if (out.length >= cap) break;
        }
      }
      return out;
    };

    const layers = (Array.isArray(raw.layers) ? raw.layers : []).slice(0, MAX_LAYERS).map((l) => ({
      id: cleanStr(l?.id),
      name: cleanStr(l?.name || l?.id || "layer", 80),
      description: cleanStr(l?.description, 300),
      files: filesOf(l?.nodeIds, MAX_FILES_PER_LAYER),
    })).filter((l) => l.name && l.files.length > 0);

    const tour = (Array.isArray(raw.tour) ? raw.tour : [])
      .filter((s) => s && typeof s === "object")
      .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0))
      .slice(0, MAX_TOUR)
      .map((s) => ({
        order: Number(s.order) || 0,
        title: cleanStr(s.title || `step ${s.order}`, 120),
        description: cleanStr(s.description, 500),
        files: filesOf(s.nodeIds, MAX_FILES_PER_STEP),
      }));

    return {
      found: true,
      path: rel,
      version: cleanStr(raw.version, 40),
      project: {
        name: cleanStr(raw.project?.name, 120),
        description: cleanStr(raw.project?.description, 300),
        gitCommitHash: cleanStr(raw.project?.gitCommitHash, 64),
        analyzedAt: cleanStr(raw.project?.analyzedAt, 40),
      },
      layers,
      tour,
      summariesByFile,
      counts: {
        nodes: Array.isArray(raw.nodes) ? raw.nodes.length : 0,
        edges: Array.isArray(raw.edges) ? raw.edges.length : 0,
      },
    };
  } catch {
    return notFound("malformed");
  }
}

/** Доминантный UA-слой: большинство среди проголосовавших и не меньше половины файлов модуля, иначе null. */
export function dominantLayer(files, layerByFile) {
  const votes = new Map();
  let voted = 0;
  for (const f of files) {
    const layer = layerByFile.get(f);
    if (layer) {
      votes.set(layer, (votes.get(layer) || 0) + 1);
      voted++;
    }
  }
  let best = null;
  let bestCount = 0;
  for (const [layer, count] of votes) {
    if (count > bestCount) {
      best = layer;
      bestCount = count;
    }
  }
  return bestCount > voted / 2 && bestCount * 2 >= files.length ? best : null;
}
