import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

const folder = await mkdtemp(path.join(os.tmpdir(), "voiden-unset-test-"));
after(() => rm(folder, { recursive: true, force: true }));

async function load(name) {
  const outfile = path.join(folder, `${name}.mjs`);
  await build({
    entryPoints: [fileURLToPath(new URL(`../src/lib/${name}.ts`, import.meta.url))],
    bundle: true, outfile, format: "esm", platform: "node", target: "node20",
    banner: { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
  });
  return import(pathToFileURL(outfile).href);
}

const { executeHeadlessScript } = await load("headlessScriptEngine");
const { replayVarRows, withoutTopLevelCopies, storedVariables, isScopedVariablesFile } = await load("varOps");
const { attachHeaderRemove, applyHeaderRemoveOps } = await load("headerOps");

const runtimes = [
  ["javascript in process", "javascript", false],
  ["javascript worker", "javascript", true],
  ["python", "python", false],
  ["shell", "shell", false],
];
const skip = (language) => language === "shell" && process.platform === "win32";

const stored = () => ({ a: "1", b: "2", c: "3" });
const sorted = (list = []) => [...list].sort();

const variableScripts = {
  unset: {
    javascript: `voiden.variables.unset("a"); voiden.variables.set("d", "4"); voiden.log(String(voiden.variables.get("a")), voiden.variables.get("b"))`,
    python: `voiden.variables.unset("a")
voiden.variables.set("d", "4")
voiden.log(str(voiden.variables.get("a")), voiden.variables.get("b"))`,
    shell: `voiden.variables.unset a
voiden.variables.set d 4
voiden.log "[$(voiden.variables.get a)] $(voiden.variables.get b)"`,
  },
  clear: {
    javascript: `voiden.variables.clear(); voiden.log(String(voiden.variables.get("b")))`,
    python: `voiden.variables.clear()
voiden.log(str(voiden.variables.get("b")))`,
    shell: `voiden.variables.clear
voiden.log "[$(voiden.variables.get b)]"`,
  },
  setAfterClear: {
    javascript: `voiden.variables.set("x", "1"); voiden.variables.clear(); voiden.variables.set("z", "9")`,
    python: `voiden.variables.set("x", "1")
voiden.variables.clear()
voiden.variables.set("z", "9")`,
    shell: `voiden.variables.set x 1
voiden.variables.clear
voiden.variables.set z 9`,
  },
  setThenUnset: {
    javascript: `voiden.variables.set("n", "1"); voiden.variables.unset("n")`,
    python: `voiden.variables.set("n", "1")
voiden.variables.unset("n")`,
    shell: `voiden.variables.set n 1
voiden.variables.unset n`,
  },
  unsetThenSet: {
    javascript: `voiden.variables.unset("a"); voiden.variables.set("a", "again")`,
    python: `voiden.variables.unset("a")
voiden.variables.set("a", "again")`,
    shell: `voiden.variables.unset a
voiden.variables.set a again`,
  },
};

for (const [name, language, useWorker] of runtimes) {
  const run = (script, vars = stored()) =>
    executeHeadlessScript(script, language, { url: "https://x.test", headers: [] }, null, {}, vars, useWorker);

  test(`voiden.variables.unset in ${name}`, { skip: skip(language) }, async () => {
    const result = await run(variableScripts.unset[language]);
    assert.equal(result.error, undefined);
    assert.deepEqual(result.logs.map((l) => l.args.join(" ")), [language === "shell" ? "[] 2" : `${language === "python" ? "None" : "undefined"} 2`]);
    assert.deepEqual(result.modifiedVariables, { d: "4" });
    assert.deepEqual(sorted(result.removedVariables), ["a"]);
  });

  test(`voiden.variables.clear in ${name}`, { skip: skip(language) }, async () => {
    const result = await run(variableScripts.clear[language]);
    assert.equal(result.error, undefined);
    assert.deepEqual(result.logs.map((l) => l.args[0]), [language === "shell" ? "[]" : language === "python" ? "None" : "undefined"]);
    assert.deepEqual(result.modifiedVariables, {});
    assert.deepEqual(sorted(result.removedVariables), ["a", "b", "c"]);
  });

  test(`voiden.variables set after clear in ${name}`, { skip: skip(language) }, async () => {
    const result = await run(variableScripts.setAfterClear[language]);
    assert.equal(result.error, undefined);
    assert.deepEqual(result.modifiedVariables, { z: "9" });
    assert.deepEqual(sorted(result.removedVariables), ["a", "b", "c", "x"]);
  });

  test(`voiden.variables unset of a key set in the same script in ${name}`, { skip: skip(language) }, async () => {
    const result = await run(variableScripts.setThenUnset[language]);
    assert.deepEqual(result.modifiedVariables, {});
    assert.deepEqual(sorted(result.removedVariables), ["n"]);
  });

  test(`voiden.variables set after unset keeps the new value in ${name}`, { skip: skip(language) }, async () => {
    const result = await run(variableScripts.unsetThenSet[language]);
    assert.deepEqual(result.modifiedVariables, { a: "again" });
    assert.deepEqual(result.removedVariables ?? [], []);
  });

  test(`voiden.variables.unset of a missing key in ${name}`, { skip: skip(language) }, async () => {
    const script = language === "shell" ? "voiden.variables.unset nope" : language === "python" ? `voiden.variables.unset("nope")` : `voiden.variables.unset("nope")`;
    const result = await run(script);
    assert.equal(result.success, true);
    assert.deepEqual(result.modifiedVariables, {});
  });
}

for (const [name, language, useWorker] of runtimes.filter(([, l]) => l !== "shell")) {
  const none = language === "python" ? "None" : "null";
  test(`voiden.variables.unset without a name is an error, not a removal of "${none}" in ${name}`, async () => {
    const script = language === "python" ? "voiden.variables.unset(None)" : "voiden.variables.unset(null)";
    const result = await executeHeadlessScript(script, language, { url: "https://x.test", headers: [] }, null, {}, { null: "keep", None: "keep" }, useWorker);
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /needs a variable name/);
    assert.deepEqual(result.removedVariables ?? [], []);
  });

  test(`voiden.variables unset(5) then set("5") keeps the new value in ${name}`, async () => {
    const script = language === "python"
      ? `voiden.variables.unset(5)\nvoiden.variables.set("5", "new")`
      : `voiden.variables.unset(5); voiden.variables.set("5", "new")`;
    const result = await executeHeadlessScript(script, language, { url: "https://x.test", headers: [] }, null, {}, { "5": "old" }, useWorker);
    assert.equal(result.error, undefined);
    assert.deepEqual(result.modifiedVariables, { "5": "new" });
    assert.deepEqual(result.removedVariables ?? [], []);
  });
}

// ── headers.remove ───────────────────────────────────────────────────────────

const headerList = () => [
  { key: "X-Token", value: "one", enabled: true },
  { key: "Accept", value: "json", enabled: true },
  { key: "x-token", value: "two", enabled: true },
];
const keys = (headers) => headers.map((h) => h.key);

const headerScripts = {
  remove: {
    javascript: `voiden.request.headers.remove("X-TOKEN")`,
    python: `voiden.request.headers.remove("X-TOKEN")`,
    shell: `voiden.request.headers.remove X-TOKEN`,
  },
  removeThenAdd: {
    javascript: `voiden.request.headers.remove("X-Token"); voiden.request.headers.push({ key: "X-Token", value: "fresh" })`,
    python: `voiden.request.headers.remove("X-Token")
voiden.request.headers.push({"key": "X-Token", "value": "fresh"})`,
    shell: `voiden.request.headers.remove X-Token
voiden.request.headers.push X-Token fresh`,
  },
  missing: {
    javascript: `voiden.request.headers.remove("Nope")`,
    python: `voiden.request.headers.remove("Nope")`,
    shell: `voiden.request.headers.remove Nope`,
  },
};

for (const [name, language, useWorker] of runtimes) {
  const run = (script) =>
    executeHeadlessScript(script, language, { url: "https://x.test", method: "GET", headers: headerList() }, null, {}, {}, useWorker);

  test(`voiden.request.headers.remove in ${name}`, { skip: skip(language) }, async () => {
    const result = await run(headerScripts.remove[language]);
    assert.equal(result.error, undefined);
    assert.deepEqual(keys(result.modifiedRequest.headers), ["Accept"]);
  });

  test(`voiden.request.headers.remove then push in ${name}`, { skip: skip(language) }, async () => {
    const result = await run(headerScripts.removeThenAdd[language]);
    assert.equal(result.error, undefined);
    const headers = result.modifiedRequest.headers;
    assert.deepEqual(keys(headers).sort(), ["Accept", "X-Token"]);
    assert.equal(headers.find((h) => h.key === "X-Token").value, "fresh");
  });

  test(`voiden.request.headers.remove of a missing header in ${name}`, { skip: skip(language) }, async () => {
    const result = await run(headerScripts.missing[language]);
    assert.equal(result.error, undefined);
    assert.equal(result.modifiedRequest.headers.length, 3);
  });
}

// A removed name is passed on (lower case) so the sender can also leave out the default header
// it would add itself, e.g. User-Agent, which is never in the request's own header list.
const defaultHeaderScripts = {
  javascript: `voiden.request.headers.remove("User-Agent"); voiden.request.headers.remove("ACCEPT")`,
  python: `voiden.request.headers.remove("User-Agent")
voiden.request.headers.remove("ACCEPT")`,
  shell: `voiden.request.headers.remove User-Agent
voiden.request.headers.remove ACCEPT`,
};

for (const [name, language, useWorker] of runtimes) {
  const run = (script) =>
    executeHeadlessScript(script, language, { url: "https://x.test", method: "GET", headers: headerList() }, null, {}, {}, useWorker);

  test(`headers.remove reports the removed names, even for headers the request does not have, in ${name}`, { skip: skip(language) }, async () => {
    const result = await run(defaultHeaderScripts[language]);
    assert.equal(result.error, undefined);
    assert.deepEqual(sorted(result.modifiedRequest.removedHeaders), ["accept", "user-agent"]);
    assert.deepEqual(keys(result.modifiedRequest.headers), ["X-Token", "x-token"]);
  });

  test(`headers.remove reports nothing when no header was removed in ${name}`, { skip: skip(language) }, async () => {
    const result = await run(language === "shell" ? "voiden.log hi" : "voiden.log('hi')");
    assert.equal(result.modifiedRequest.removedHeaders, undefined);
  });
}

test("a shell script that replaces the header list still reports earlier removals", { skip: skip("shell") }, async () => {
  const result = await executeHeadlessScript(
    "voiden.request.headers.remove User-Agent\nvoiden.request.headers X-New 1",
    "shell", { url: "https://x.test", method: "GET", headers: headerList() }, null, {}, {}, false);
  assert.deepEqual(result.modifiedRequest.removedHeaders, ["user-agent"]);
});

test("headers.remove still works after the script replaces the headers (JavaScript)", async () => {
  const result = await executeHeadlessScript(
    `voiden.request.headers = [{ key: "A", value: "1" }, { key: "B", value: "2" }]; voiden.request.headers.remove("a")`,
    "javascript", { url: "https://x.test", headers: [] }, null, {}, {}, false,
  );
  assert.deepEqual(keys(result.modifiedRequest.headers), ["B"]);
});

// ── helpers ──────────────────────────────────────────────────────────────────

test("remove is not serialised with the request", () => {
  const req = attachHeaderRemove({ headers: headerList() });
  assert.equal(JSON.stringify(req), JSON.stringify({ headers: headerList() }));
  assert.equal(Object.keys(req.headers).includes("remove"), false);
});

test("applyHeaderRemoveOps only removes headers that existed at the time", () => {
  const b64 = (v) => Buffer.from(v).toString("base64");
  const headers = [{ key: "A", value: "1" }, { key: "a", value: "2" }, { key: "B", value: "3" }];
  const snapshot = JSON.stringify(headers.slice(0, 2));
  const ops = `${b64("A")}:${b64(snapshot)},`;
  assert.deepEqual(keys(applyHeaderRemoveOps(headers, ops)), ["B"]);
  const later = [...headers, { key: "A", value: "new" }];
  assert.deepEqual(keys(applyHeaderRemoveOps(later, ops)), ["B", "A"]);
  assert.equal(applyHeaderRemoveOps("raw", ops), "raw");
});

test("replayVarRows keeps the order of set / unset / clear", () => {
  const rows = [["a", "1", ""], ["a", "", "unset"], ["b", "2", ""], ["-", "", "clear"], ["c", "3", ""]];
  const { modified, removed } = replayVarRows(rows, { old: "x" });
  assert.deepEqual(modified, { c: "3" });
  assert.deepEqual(sorted(removed), ["a", "b", "old"]);
});

test("withoutTopLevelCopies drops only the changed keys next to the scopes", () => {
  const stored = { __global__: { a: "1" }, a: "1", b: "2" };
  assert.deepEqual(withoutTopLevelCopies(stored, ["a", "missing"]), { __global__: { a: "1" }, b: "2" });
  assert.deepEqual(stored, { __global__: { a: "1" }, a: "1", b: "2" });
  assert.equal(withoutTopLevelCopies(stored, ["missing"]), null);
  assert.equal(withoutTopLevelCopies({}, ["a"]), null);
  // the old flat format keeps its variables at the top level
  assert.equal(withoutTopLevelCopies({ a: "1", b: "2" }, ["a"]), null);
});

test("a sub-request sent after unset does not see the removed variable", async () => {
  let seen;
  const sendRequest = async (_req, overlay) => { seen = overlay; return { ok: true, status: 200, statusText: "OK", headers: {}, cookies: {}, body: "" }; };
  const result = await executeHeadlessScript(
    `voiden.variables.unset("a"); voiden.variables.set("d", "4"); await voiden.sendRequest("https://x.test")`,
    "javascript", { url: "https://x.test", headers: [] }, null, {}, { a: "1", b: "2" }, false, sendRequest,
  );
  assert.equal(result.error, undefined);
  assert.equal(seen.a, null);
  assert.equal(seen.b, "2");
  assert.equal(seen.d, "4");
});

test("a sub-request sent from the worker after unset does not see the removed variable", async () => {
  let seen;
  const sendRequest = async (_req, overlay) => { seen = overlay; return { ok: true, status: 200, statusText: "OK", headers: {}, cookies: {}, body: "" }; };
  const result = await executeHeadlessScript(
    `voiden.variables.unset("a"); await voiden.sendRequest("https://x.test")`,
    "javascript", { url: "https://x.test", headers: [] }, null, {}, { a: "1", b: "2" }, true, sendRequest,
  );
  assert.equal(result.error, undefined);
  assert.equal(seen.a, null);
  assert.equal(seen.b, "2");
});

const scopedFile = () => ({ __global__: { g1: "1", g2: "2" }, dev: { d1: "3" }, staging: { s1: "4" }, legacy: "x" });

test("storedVariables hides the scope names of a scoped variables file", () => {
  assert.equal(isScopedVariablesFile(scopedFile()), true);
  assert.deepEqual(storedVariables(scopedFile()), { legacy: "x" });
  // an old flat file is all variables
  assert.equal(isScopedVariablesFile({ a: "1", b: "2" }), false);
  assert.deepEqual(storedVariables({ a: "1", b: "2" }), { a: "1", b: "2" });
  assert.deepEqual(storedVariables(undefined), {});
});

test("clear never removes the scope names of a scoped variables file", () => {
  const known = { ...storedVariables(scopedFile()), g1: true, g2: true };
  const { modified, removed } = replayVarRows([["", "", "clear"]], known);
  assert.deepEqual(modified, {});
  assert.deepEqual(sorted(removed), ["g1", "g2", "legacy"]);
  const next = withoutTopLevelCopies(scopedFile(), removed);
  assert.deepEqual(next.dev, { d1: "3" });
  assert.deepEqual(next.staging, { s1: "4" });
  assert.ok("__global__" in next);
  assert.equal("legacy" in next, false);
});

test("unset of a scope name does not drop that environment", () => {
  const next = withoutTopLevelCopies(scopedFile(), ["dev", "__global__", "legacy"]);
  assert.deepEqual(next.dev, { d1: "3" });
  assert.deepEqual(next.__global__, { g1: "1", g2: "2" });
  assert.equal("legacy" in next, false);
});

for (const [name, language, useWorker] of runtimes) {
  test(`clear in ${name} only removes variables the script can see`, { skip: skip(language) }, async () => {
    const visible = { ...storedVariables(scopedFile()), g1: "1", g2: "2" };
    const script = { javascript: "voiden.variables.clear()", python: "voiden.variables.clear()", shell: "voiden.variables.clear" }[language];
    const result = await executeHeadlessScript(script, language, { url: "https://x.test", headers: [] }, null, {}, visible, useWorker);
    assert.deepEqual(sorted(result.removedVariables), ["g1", "g2", "legacy"]);
  });
}
