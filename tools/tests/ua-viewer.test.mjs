import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseUaUrl, findFreePort, checkUaPrereqs, runUaCommand, buildRunnerCommand, quoteCmdArg, defaultExtract, ensureViewerTarball, validateTarEntries, UA_VIEWER_SHA256, UA_VIEWER_TARBALL } from "../ua-viewer.mjs";

const mkroot = (withGraph) => {
  const root = mkdtempSync(join(tmpdir(), "ua-viewer-"));
  test.after(() => rmSync(root, { recursive: true, force: true }));
  if (withGraph) {
    mkdirSync(join(root, ".ua"), { recursive: true });
    writeFileSync(join(root, ".ua/knowledge-graph.json"), JSON.stringify({ version: "1", nodes: [], edges: [] }));
  }
  return root;
};

const sink = () => {
  const o = { text: "", write(s) { o.text += s; } };
  return o;
};

test("parseUaUrl extracts tokenized localhost URL", () => {
  assert.equal(parseUaUrl("  Viewer URL: http://127.0.0.1:5173/?token=abc123\n"), "http://127.0.0.1:5173/?token=abc123");
  assert.equal(parseUaUrl("no url here"), null);
  assert.equal(parseUaUrl(""), null);
});

test("findFreePort returns a bindable port", async () => {
  const port = await findFreePort(5190);
  assert.ok(Number.isInteger(port) && port >= 5190);
  const { createServer } = await import("node:net");
  await new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(port, "127.0.0.1", () => srv.close(resolve));
  });
});

test("checkUaPrereqs reflects node, npx and graph presence", () => {
  const okExec = () => ({ status: 0 });
  const good = checkUaPrereqs({ root: mkroot(true), execFn: okExec });
  assert.equal(good.ok, true);
  assert.deepEqual(good.checks.map((c) => c.id), ["node", "npx", "graph"]);
  const noGraph = checkUaPrereqs({ root: mkroot(false), execFn: okExec });
  assert.equal(noGraph.ok, false);
  assert.equal(noGraph.checks.find((c) => c.id === "graph").ok, false);
  const noNpx = checkUaPrereqs({ root: mkroot(true), execFn: () => ({ status: 1 }) });
  assert.equal(noNpx.ok, false);
});

test("runUaCommand validates args without spawning", async () => {
  const out = sink();
  const err = sink();
  const spawnFn = () => { throw new Error("must not spawn"); };
  assert.equal(await runUaCommand(["--help"], { stdout: out }), 0);
  assert.ok(out.text.includes("nullform ua serve"));
  assert.equal(await runUaCommand([], { stdout: out, stderr: err, spawnFn }), 2);
  assert.equal(await runUaCommand(["bogus"], { stdout: out, stderr: err, spawnFn }), 2);
  assert.equal(await runUaCommand(["serve", "--port", "99999"], { stdout: out, stderr: err, spawnFn }), 2);
  assert.equal(await runUaCommand(["serve", "--port", "abc"], { stdout: out, stderr: err, spawnFn }), 2);
});

test("runUaCommand check reports prereqs with exit code", async () => {
  const execFn = () => ({ status: 0 });
  const out = sink();
  assert.equal(await runUaCommand(["check", "--root", mkroot(true)], { stdout: out, execFn }), 0);
  assert.ok(out.text.includes("ok graph"));
  const out2 = sink();
  assert.equal(await runUaCommand(["check", "--root", mkroot(false)], { stdout: out2, execFn }), 1);
  assert.ok(out2.text.includes("FAIL graph"));
});

test("runUaCommand serve announces viewer URL and opens browser", async () => {
  const root = mkroot(true);
  const out = sink();
  const err = sink();
  let spawned = null;
  let opened = null;
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  const spawnFn = (cmd, args) => {
    spawned = { cmd, args };
    return child;
  };
  const p = runUaCommand(["serve", "--root", root, "--port", "5199", "--open"], {
    stdout: out, stderr: err, spawnFn, openFn: (url) => { opened = url; }, execFn: () => ({ status: 0 }),
  });
  await new Promise((r) => setImmediate(r));
  const expected = buildRunnerCommand([UA_VIEWER_TARBALL, root, "--no-open", "--port", "5199"]);
  assert.deepEqual(spawned, { cmd: expected.cmd, args: expected.args });
  child.stdout.emit("data", "Serving graph\n  Viewer URL: http://127.0.0.1:5199/?token=zzz\n");
  await new Promise((r) => setImmediate(r));
  child.emit("exit", 0);
  assert.equal(await p, 0);
  assert.ok(out.text.includes("http://127.0.0.1:5199/?token=zzz"));
  assert.equal(opened, "http://127.0.0.1:5199/?token=zzz");
  assert.equal(err.text, "");
});

test("runUaCommand serve refuses without graph", async () => {
  const out = sink();
  const err = sink();
  const code = await runUaCommand(["serve", "--root", mkroot(false)], {
    stdout: out, stderr: err, spawnFn: () => { throw new Error("must not spawn"); }, execFn: () => ({ status: 0 }),
  });
  assert.equal(code, 1);
  assert.ok(err.text.includes("graph"));
});
test("buildRunnerCommand quotes unsafe args for cmd.exe", () => {
  assert.equal(quoteCmdArg("plain"), "plain");
  assert.equal(quoteCmdArg("C:\\Program Files\\x"), '"C:\\Program Files\\x"');
  assert.equal(quoteCmdArg("a&b"), '"a&b"');
  const r = buildRunnerCommand(["https://x/y.tgz", "C:\\my dir", "--port", "5173"]);
  if (process.platform === "win32") {
    assert.equal(r.cmd, "cmd.exe");
    assert.ok(r.args[3].includes('"C:\\my dir"'));
    assert.ok(r.args[3].startsWith("npx https://x/y.tgz"));
  } else {
    assert.deepEqual(r, { cmd: "npx", args: ["https://x/y.tgz", "C:\\my dir", "--port", "5173"] });
  }
});
test("runUaCommand serve falls back to curl download when npx refuses remote", async () => {
  const root = mkroot(true);
  const out = sink();
  const err = sink();
  const mkchild = () => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.kill = () => {};
    return c;
  };
  const first = mkchild();
  const second = mkchild();
  const spawns = [];
  let downloaded = null;
  const spawnFn = (cmd, args) => {
    spawns.push({ cmd, args });
    return spawns.length === 1 ? first : second;
  };
  const p = runUaCommand(["serve", "--root", root, "--port", "5199"], {
    stdout: out, stderr: err, spawnFn,
    execFn: () => ({ status: 0 }),
    downloadFn: (url, dest) => { downloaded = { url, dest }; return dest; },
    extractFn: (tgz, dir) => join(dir, "package/bin/viewer.mjs"),
    hashFn: (() => { let n = 0; return () => (++n === 1 ? "stale-cache" : UA_VIEWER_SHA256); })(),
  });
  await new Promise((r) => setImmediate(r));
  first.stderr.emit("data", "npm error code EALLOWREMOTE\nnpm error Refusing to fetch remote\n");
  await new Promise((r) => setImmediate(r));
  first.emit("exit", 1);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(downloaded.url, UA_VIEWER_TARBALL);
  assert.ok(downloaded.dest.endsWith("understand-anything-viewer.tgz"));
  assert.equal(spawns.length, 2);
  assert.equal(spawns[1].cmd, process.execPath);
  assert.ok(spawns[1].args[0].endsWith(join("package/bin/viewer.mjs")));
  second.stdout.emit("data", "Viewer URL: http://127.0.0.1:5199/?token=fallback\n");
  await new Promise((r) => setImmediate(r));
  second.emit("exit", 0);
  assert.equal(await p, 0);
  assert.ok(out.text.includes("http://127.0.0.1:5199/?token=fallback"));
});
test("defaultExtract unpacks tarball and locates viewer bin", () => {
  const root = mkroot(false);
  const src = join(root, "src");
  mkdirSync(join(src, "package/bin"), { recursive: true });
  writeFileSync(join(src, "package/bin/viewer.mjs"), "console.log(1);\n");
  const tgz = join(root, "v.tgz");
  const packed = spawnSync("tar", ["-czf", "v.tgz", "-C", "src", "package"], { cwd: root, encoding: "utf8", timeout: 30000, shell: false, windowsHide: true });
  assert.equal(packed.status, 0, packed.stderr);
  const binJs = defaultExtract(tgz, join(root, "pkg"));
  assert.ok(binJs.endsWith(join("package/bin/viewer.mjs")));
  assert.throws(() => defaultExtract(join(root, "missing.tgz"), join(root, "pkg2")), /tar (list|extract) failed/);
  writeFileSync(tgz, "not a gzip archive");
  assert.throws(() => defaultExtract(tgz, join(root, "pkg3")), /tar list failed/);
});
test("ensureViewerTarball reuses cache on hash match and rejects mismatch", () => {
  const root = mkroot(false);
  const dest = join(root, "v.tgz");
  let downloads = 0;
  const hit = ensureViewerTarball(dest, {
    downloadFn: () => { downloads++; },
    hashFn: () => UA_VIEWER_SHA256,
  });
  assert.equal(hit.downloaded, false);
  assert.equal(downloads, 0);
  assert.throws(() => ensureViewerTarball(dest, {
    downloadFn: (url, d) => { downloads++; return d; },
    hashFn: () => "deadbeef",
  }), /sha256 mismatch/);
  assert.equal(downloads, 1);
});

test("validateTarEntries rejects traversal and absolute entries", () => {
  assert.doesNotThrow(() => validateTarEntries(["package/bin/viewer.mjs", "package/dist/index.html"]));
  assert.throws(() => validateTarEntries(["../evil"]), /unsafe tar entry/);
  assert.throws(() => validateTarEntries(["C:\\outside"]), /unsafe tar entry/);
  assert.throws(() => validateTarEntries(["d:relative"]), /unsafe tar entry/);
  assert.throws(() => validateTarEntries([""]), /unsafe tar entry/);
  assert.throws(() => validateTarEntries(["package/../../evil"]), /unsafe tar entry/);
  assert.throws(() => validateTarEntries(["/etc/passwd"]), /unsafe tar entry/);
});
