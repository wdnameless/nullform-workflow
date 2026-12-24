import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { main } from "../workflow/floorplan.mjs";

const PIN = "94f81b463b7617e06d873ac71323ce71644c8399";
const LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

async function cli(cwd, argv) {
  let out = "";
  let err = "";
  const stdout = { write(chunk) { out += chunk; return true; } };
  const stderr = { write(chunk) { err += chunk; return true; } };
  const code = await main(argv, { cwd, stdout, stderr });
  return { code, out, err };
}

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeFile(root, rel, content) {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
}

function git(cwd, args) {
  const result = spawnSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

function removeLink(path) {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {}
}

function cleanup(root, ...extra) {
  for (const dir of [root, ...extra]) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
}

function makeProject(root) {
  writeFile(root, ".gitignore", "node_modules\n.workflow\n");
  writeFile(root, "package.json", "{\"name\":\"fixture-app\",\"type\":\"module\"}\n");
  writeFile(root, "src/math.js", "export const add = (a, b) => a + b;\n");
  git(root, ["init", "-q"]);
}

function parseOut(result, label) {
  assert.ok(result.out.trim().length > 0, `${label} wrote no stdout; stderr: ${result.err}`);
  try {
    return JSON.parse(result.out);
  } catch {
    assert.fail(`${label} stdout is not a single JSON object: ${result.out.slice(0, 300)}`);
  }
}

test("real setup, scan, build, refresh and offline export in an isolated fixture", { timeout: 180000 }, async () => {
  const root = tempDir("floorplan-real-");
  try {
    makeProject(root);

    const setup = await cli(root, ["setup"]);
    assert.equal(setup.code, 0, setup.err);
    const setupJson = parseOut(setup, "setup");
    assert.equal(setupJson.ok, true);
    assert.equal(setupJson.status, "installed");
    assert.equal(setupJson.commit, PIN);
    assert.equal(setupJson.runtime, ".workflow/floorplan-runtime");
    const runtime = join(root, ".workflow", "floorplan-runtime");
    assert.equal(git(runtime, ["rev-parse", "HEAD"]).trim(), PIN);
    assert.ok(existsSync(join(runtime, "skills", "floorplan", "scripts", "scan.mjs")));

    const again = await cli(root, ["setup"]);
    assert.equal(again.code, 0, again.err);
    assert.equal(parseOut(again, "setup again").status, "present");

    const scan = await cli(root, ["scan"]);
    assert.equal(scan.code, 0, scan.err);
    const scanJson = parseOut(scan, "scan");
    assert.equal(scanJson.schema, "floorplan/scan-result@1");
    assert.equal(scanJson.ok, true);
    assert.ok(existsSync(join(root, "floorplan", ".cache", "scan.json")));

    writeFile(root, "floorplan/architecture.json", JSON.stringify({
      project: { name: "Fixture App", summary: "A tiny app used to verify Floorplan integration." },
      nodes: [{
        id: "app",
        label: "Fixture app",
        kind: "service",
        summary: "Holds the application code.",
        paths: ["src/**", "package.json"],
      }],
    }, null, 2));

    const build = await cli(root, ["build"]);
    assert.equal(build.code, 0, build.err);
    const buildJson = parseOut(build, "build");
    assert.equal(buildJson.schema, "floorplan/build-result@1");
    assert.equal(buildJson.ok, true);
    assert.deepEqual(buildJson.errors, []);
    assert.ok(buildJson.wrote.includes("floorplan/index.html"));
    assert.ok(existsSync(join(root, "floorplan", "index.html")));
    assert.equal(existsSync(join(root, "floorplan", ".cache", "server.json")), false);

    const exported = await cli(root, ["export"]);
    assert.equal(exported.code, 0, exported.err);
    const exportJson = parseOut(exported, "export");
    assert.equal(exportJson.ok, true);
    assert.equal(exportJson.path, "floorplan/map.html");
    assert.deepEqual(exportJson.include, ["flows", "notes"]);
    const mapFile = join(root, "floorplan", "map.html");
    assert.ok(existsSync(mapFile));
    const mapHtml = readFileSync(mapFile, "utf8");
    assert.ok(exportJson.bytes > 100000);
    assert.match(mapHtml, /connect-src 'none'/);
    const start = mapHtml.indexOf("<script>window.FLOORPLAN = ");
    const end = mapHtml.indexOf(";</script>", start);
    assert.ok(start >= 0 && end > start);
    const mapData = JSON.parse(mapHtml.slice(start + "<script>window.FLOORPLAN = ".length, end));
    assert.equal(mapData.meta.root, null);
    assert.deepEqual(mapData.meta.exported.include, ["flows", "notes"]);
    assert.ok(Array.isArray(mapData.meta.repos));
    for (const repo of mapData.meta.repos) assert.equal(Object.hasOwn(repo, "remote"), false);
    assert.equal(existsSync(join(root, "floorplan", ".cache", "server.json")), false);

    writeFile(root, "src/extra.js", "export const extra = () => 1;\n");
    const refresh = await cli(root, ["refresh"]);
    assert.equal(refresh.code, 0, refresh.err);
    const refreshJson = parseOut(refresh, "refresh");
    assert.equal(refreshJson.schema, "floorplan/refresh-result@1");
    assert.equal(refreshJson.ok, true);
    assert.equal(refreshJson.build?.ok, true);

    const scanScript = join(runtime, "skills", "floorplan", "scripts", "scan.mjs");
    appendFileSync(scanScript, "\nthrow new Error('tampered');\n", "utf8");
    const tampered = await cli(root, ["scan"]);
    assert.notEqual(tampered.code, 0);
    assert.match(tampered.err, /cache failed verification/);
    const tamperedSetup = await cli(root, ["setup"]);
    assert.notEqual(tamperedSetup.code, 0);
    assert.match(tamperedSetup.err, /failed verification/);
    assert.ok(readFileSync(scanScript, "utf8").includes("throw new Error('tampered')"));
  } finally {
    cleanup(root);
  }
});

test("misuse, missing inputs and symlink guards are deterministic and offline", async () => {
  const root = tempDir("floorplan-edge-");
  const outside = tempDir("floorplan-outside-");
  const links = [];
  try {
    const none = await cli(root, []);
    assert.equal(none.code, 2);
    assert.match(none.err, /Usage: nullform floorplan/);
    assert.equal(none.out, "");

    const help = await cli(root, ["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.out, /nullform floorplan setup/);
    assert.match(help.out, /floorplan\/architecture\.json/);
    assert.match(help.out, /floorplan\/map\.html/);
    assert.match(help.out, /"kind": "service"/);

    const unknown = await cli(root, ["deploy"]);
    assert.equal(unknown.code, 2);
    assert.match(unknown.err, /unknown floorplan command/);

    const extra = await cli(root, ["scan", "--unattended"]);
    assert.equal(extra.code, 2);
    assert.match(extra.err, /scan takes no arguments/);

    const setupExtra = await cli(root, ["setup", "--force"]);
    assert.equal(setupExtra.code, 2);
    assert.match(setupExtra.err, /setup takes no arguments/);

    const noRuntime = await cli(root, ["scan"]);
    assert.equal(noRuntime.code, 2);
    assert.match(noRuntime.err, /floorplan runtime is missing.*setup/);
    assert.equal(existsSync(join(root, ".workflow")), false);

    const noArch = await cli(root, ["build"]);
    assert.equal(noArch.code, 2);
    assert.match(noArch.err, /architecture\.json is missing/);
    assert.match(noArch.err, /project\.name/);
    assert.equal(existsSync(join(root, ".workflow")), false);

    const noIndex = await cli(root, ["export"]);
    assert.equal(noIndex.code, 2);
    assert.match(noIndex.err, /floorplan\/ is missing/);

    mkdirSync(join(root, "floorplan"), { recursive: true });
    const fakeIndex = await cli(root, ["export"]);
    assert.equal(fakeIndex.code, 2);
    assert.match(fakeIndex.err, /index\.html is missing/);

    const badInclude = await cli(root, ["export", "--include", "flows,../../secret"]);
    assert.equal(badInclude.code, 2);
    assert.match(badInclude.err, /--include accepts/);

    const missingInclude = await cli(root, ["export", "--include"]);
    assert.equal(missingInclude.code, 2);
    assert.match(missingInclude.err, /--include needs/);

    const unknownArg = await cli(root, ["export", "--out", "../escape.html"]);
    assert.equal(unknownArg.code, 2);
    assert.match(unknownArg.err, /unexpected export argument/);
    assert.equal(existsSync(join(root, "..", "escape.html")), false);

    writeFile(root, "floorplan/index.html", "not built yet\n");
    const noRuntimeExport = await cli(root, ["export"]);
    assert.equal(noRuntimeExport.code, 2);
    assert.match(noRuntimeExport.err, /floorplan runtime is missing/);
    assert.equal(existsSync(join(root, "floorplan", "map.html")), false);

    const badCacheRoot = tempDir("floorplan-badcache-");
    try {
      mkdirSync(join(badCacheRoot, ".workflow", "floorplan-runtime"), { recursive: true });
      writeFile(badCacheRoot, ".workflow/floorplan-runtime/fake.txt", "not a checkout\n");
      const badSetup = await cli(badCacheRoot, ["setup"]);
      assert.equal(badSetup.code, 1);
      assert.match(badSetup.err, /existing \.workflow\/floorplan-runtime failed verification/);
      assert.equal(readFileSync(join(badCacheRoot, ".workflow", "floorplan-runtime", "fake.txt"), "utf8"), "not a checkout\n");
      assert.deepEqual(readdirSync(join(badCacheRoot, ".workflow")), ["floorplan-runtime"]);
    } finally {
      cleanup(badCacheRoot);
    }

    const linkCacheRoot = tempDir("floorplan-linkcache-");
    try {
      mkdirSync(join(linkCacheRoot, ".workflow"), { recursive: true });
      const victim = tempDir("floorplan-victim-");
      const link = join(linkCacheRoot, ".workflow", "floorplan-runtime");
      try {
        symlinkSync(victim, link, LINK_TYPE);
        links.push(link);
        const linkedSetup = await cli(linkCacheRoot, ["setup"]);
        assert.notEqual(linkedSetup.code, 0);
        assert.match(linkedSetup.err, /not a real directory/);
        assert.deepEqual(readdirSync(victim), []);
        const linkedScan = await cli(linkCacheRoot, ["scan"]);
        assert.notEqual(linkedScan.code, 0);
        assert.match(linkedScan.err, /not a real directory|resolves outside/);
      } finally {
        removeLink(link);
        cleanup(victim);
      }
    } finally {
      cleanup(linkCacheRoot);
    }

    const workflowLinkRoot = tempDir("floorplan-wflink-");
    try {
      const wfOutside = tempDir("floorplan-wfoutside-");
      const link = join(workflowLinkRoot, ".workflow");
      try {
        symlinkSync(wfOutside, link, LINK_TYPE);
        links.push(link);
        const r = await cli(workflowLinkRoot, ["scan"]);
        assert.equal(r.code, 2);
        assert.match(r.err, /\.workflow must be a real directory/);
        assert.deepEqual(readdirSync(wfOutside), []);
      } finally {
        removeLink(link);
        cleanup(wfOutside);
      }
    } finally {
      cleanup(workflowLinkRoot);
    }

    const mapLinkRoot = tempDir("floorplan-maplink-");
    try {
      const mapOutside = tempDir("floorplan-mapoutside-");
      const link = join(mapLinkRoot, "floorplan");
      try {
        symlinkSync(mapOutside, link, LINK_TYPE);
        links.push(link);
        const r = await cli(mapLinkRoot, ["scan"]);
        assert.equal(r.code, 2);
        assert.match(r.err, /floorplan must be a real directory/);
        assert.deepEqual(readdirSync(mapOutside), []);
      } finally {
        removeLink(link);
        cleanup(mapOutside);
      }
    } finally {
      cleanup(mapLinkRoot);
    }

    const archLinkRoot = tempDir("floorplan-archlink-");
    try {
      const archOutside = tempDir("floorplan-archoutside-");
      try {
        mkdirSync(join(archLinkRoot, "floorplan"), { recursive: true });
        const target = join(archOutside, "architecture.json");
        writeFile(archOutside, "architecture.json", "{\"project\":{\"name\":\"X\"}}\n");
        const link = join(archLinkRoot, "floorplan", "architecture.json");
        symlinkSync(target, link, "file");
        links.push(link);
        const r = await cli(archLinkRoot, ["build"]);
        assert.equal(r.code, 2);
        assert.match(r.err, /floorplan contains a symlink/);
      } finally {
        removeLink(join(archLinkRoot, "floorplan", "architecture.json"));
        cleanup(archOutside);
      }
    } finally {
      cleanup(archLinkRoot);
    }
  } finally {
    for (const link of links) {
      try { if (lstatSync(link).isSymbolicLink()) removeLink(link); } catch {}
    }
    cleanup(root, outside);
  }
});
