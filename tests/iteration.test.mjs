import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

const folder = await mkdtemp(path.join(os.tmpdir(), "voiden-iteration-test-"));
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

const runtimes = [
  ["javascript in process", "javascript", false],
  ["javascript worker", "javascript", true],
  ["python", "python", false],
  ["shell", "shell", false],
];
const skip = (language) => language === "shell" && process.platform === "win32";

const request = { url: "https://api.test/x", method: "GET", headers: [], body: "", queryParams: [], pathParams: [] };
const response = { status: 200, statusText: "OK", headers: {}, cookies: {}, body: "{}", time: 1, size: 2 };

const run = (language, worker, script, iteration, withResponse = false) =>
  executeHeadlessScript(script, language, structuredClone(request), withResponse ? structuredClone(response) : null, {}, {}, worker, undefined, iteration === undefined ? undefined : { iteration });

const logsOf = (result) => result.logs.map((l) => l.args.join(" "));

// One script per language that prints index, total, name, and one column.
const readAll = {
  javascript: `voiden.log([voiden.iteration.index, voiden.iteration.total, voiden.iteration.name, voiden.iteration.data.user].join("|"))`,
  python: `voiden.log("|".join([str(voiden.iteration.index), str(voiden.iteration.total), str(voiden.iteration.name), voiden.iteration.data["user"]]))`,
  shell: `voiden.log "$(voiden.iteration.index)|$(voiden.iteration.total)|$(voiden.iteration.name)|$(voiden.iteration.get user)"`,
};

for (const [label, language, worker] of runtimes) {
  const t = (name, fn) => test(`${label}: ${name}`, { skip: skip(language) }, fn);

  t("a pre-request script reads the current row", async () => {
    const r = await run(language, worker, readAll[language], { index: 3, total: 10, name: "alice", data: { user: "42", name: "alice" } });
    assert.equal(r.success, true, r.error);
    assert.deepEqual(logsOf(r), ["3|10|alice|42"]);
  });

  t("a post-response script reads it too, next to the response", async () => {
    const r = await run(language, worker, readAll[language], { index: 1, total: 2, name: "bob", data: { user: "7" } }, true);
    assert.equal(r.success, true, r.error);
    assert.deepEqual(logsOf(r), ["1|2|bob|7"]);
  });

  t("a row without a name has an empty name", async () => {
    const script = {
      javascript: `voiden.log(String(voiden.iteration.name === undefined))`,
      python: `voiden.log(str(voiden.iteration.name is None).lower())`,
      shell: `voiden.log "[$(voiden.iteration.name)]"`,
    }[language];
    const r = await run(language, worker, script, { index: 1, total: 1, data: { user: "1" } });
    assert.equal(r.success, true, r.error);
    assert.deepEqual(logsOf(r), [language === "shell" ? "[]" : "true"]);
  });

  t("outside a data run there is no iteration", async () => {
    const script = {
      javascript: `voiden.log(String(voiden.iteration))`,
      python: `voiden.log(str(voiden.iteration))`,
      shell: `voiden.log "[$(voiden.iteration.index)][$(voiden.iteration.total)][$(voiden.iteration.name)][$(voiden.iteration.get user)]"`,
    }[language];
    const r = await run(language, worker, script, undefined);
    assert.equal(r.success, true, r.error);
    assert.deepEqual(logsOf(r), [{ javascript: "undefined", python: "None", shell: "[][][][]" }[language]]);
  });

  t("an unknown column reads as empty, not as an error", async () => {
    const script = {
      javascript: `voiden.log(String(voiden.iteration.data.nope))`,
      python: `voiden.log(str(voiden.iteration.data.get("nope")))`,
      shell: `voiden.log "[$(voiden.iteration.get nope)]"`,
    }[language];
    const r = await run(language, worker, script, { index: 1, total: 1, data: { user: "1" } });
    assert.equal(r.success, true, r.error);
    assert.deepEqual(logsOf(r), [{ javascript: "undefined", python: "None", shell: "[]" }[language]]);
  });

  t("values are not interpreted: quotes, $(), backticks, unicode, newlines", async () => {
    const nasty = `it's "q" $(echo HACK) \`id\` \${HOME} é 日本 😀`;
    const script = {
      javascript: `voiden.log(voiden.iteration.data.v)`,
      python: `voiden.log(voiden.iteration.data["v"])`,
      shell: `voiden.log "$(voiden.iteration.get v)"`,
    }[language];
    const r = await run(language, worker, script, { index: 1, total: 1, data: { v: nasty } });
    assert.equal(r.success, true, r.error);
    assert.deepEqual(logsOf(r), [nasty]);
  });

  t("a column name with odd characters can still be read", async () => {
    const script = {
      javascript: `voiden.log(voiden.iteration.data["first name"])`,
      python: `voiden.log(voiden.iteration.data["first name"])`,
      shell: `voiden.log "$(voiden.iteration.get 'first name')"`,
    }[language];
    const r = await run(language, worker, script, { index: 1, total: 1, data: { "first name": "Ada" } });
    assert.equal(r.success, true, r.error);
    assert.deepEqual(logsOf(r), ["Ada"]);
  });

  t("the row can be used to build the request", async () => {
    const script = {
      javascript: `voiden.request.url = voiden.request.url + "?u=" + voiden.iteration.data.user`,
      python: `voiden.request.url = voiden.request.url + "?u=" + voiden.iteration.data["user"]`,
      shell: `voiden.request.url "$(voiden.request.url)?u=$(voiden.iteration.get user)"`,
    }[language];
    const r = await run(language, worker, script, { index: 1, total: 1, data: { user: "9" } });
    assert.equal(r.success, true, r.error);
    assert.equal(r.modifiedRequest?.url, "https://api.test/x?u=9");
  });
}

for (const [label, language, worker] of runtimes.filter(([, l]) => l !== "shell")) {
  test(`${label}: changing the iteration object does not change the next run`, async () => {
    const iteration = { index: 1, total: 2, name: "a", data: { user: "1" } };
    const script = language === "python"
      ? `try:\n    voiden.iteration.data["user"] = "CHANGED"\nexcept Exception:\n    pass\nvoiden.log(voiden.iteration.data["user"])`
      : `try { voiden.iteration.data.user = "CHANGED" } catch (e) {} voiden.log(voiden.iteration.data.user)`;
    await run(language, worker, script, iteration);
    assert.equal(iteration.data.user, "1");
  });
}

// ---- the script editor's validator must let voiden.iteration through ----
const { transform } = await import("esbuild");
const { readFile } = await import("node:fs/promises");
async function loadTs(relPath) {
  const source = await readFile(new URL(relPath, import.meta.url), "utf8");
  const { code } = await transform(source, { format: "esm", loader: "ts", target: "node20" });
  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
}
const { validateScript, validatePythonScript, validateShellScript } = await loadTs("../src/lib/validateScript.ts");
const blocking = (errors) => errors.filter((e) => (e.severity || "error") === "error");

test("validator: JavaScript using voiden.iteration is not blocked", () => {
  const body = [
    "const it = voiden.iteration;",
    "if (it) {",
    "  voiden.log(it.index + '/' + it.total, it.name);",
    "  voiden.request.url += '?u=' + encodeURIComponent(it.data.user);",
    "  Object.keys(voiden.iteration.data).forEach((k) => voiden.log(k));",
    "}",
    "vd.log(vd.iteration?.data?.user ?? 'none');",
  ].join("\n");
  assert.deepEqual(blocking(validateScript(body)), []);
});

test("validator: Python using voiden.iteration is not blocked", () => {
  const body = [
    "it = voiden.iteration",
    "if it:",
    "    voiden.log(str(it.index) + '/' + str(it.total), it.name)",
    "    voiden.request.url += '?u=' + it.data.get('user', '')",
    "    for k in voiden.iteration.data.keys():",
    "        voiden.log(k)",
  ].join("\n");
  assert.deepEqual(blocking(validatePythonScript(body)), []);
});

test("validator: shell using voiden.iteration.* is not blocked", () => {
  const body = [
    'voiden.log "row $(voiden.iteration.index) of $(voiden.iteration.total)"',
    'voiden.log "name: $(voiden.iteration.name)"',
    'voiden.request.url "$(voiden.request.url)?u=$(voiden.iteration.get user)"',
  ].join("\n");
  assert.deepEqual(blocking(validateShellScript(body)), []);
});

// ---- harder inputs ----
const { normalizeIteration, iterationColumnKey } = await load("iteration");

test("normalizeIteration: no row unless the index is a positive whole number", () => {
  for (const bad of [undefined, null, 0, "x", [], {}, { index: 0, total: 1 }, { index: -1, total: 1 }, { index: 1.5, total: 2 }, { index: "a", total: 1 }, { total: 3 }]) {
    assert.equal(normalizeIteration(bad), undefined, JSON.stringify(bad));
  }
});

test("normalizeIteration: makes values strings and fixes a missing or too-small total", () => {
  const it = normalizeIteration({ index: 4, total: 2, data: { a: 1, b: null, c: undefined, d: true, e: { k: 1 }, f: [1, 2], g: "s" } });
  assert.equal(it.total, 4);
  assert.deepEqual(it.data, { a: "1", b: "", c: "", d: "true", e: '{"k":1}', f: "[1,2]", g: "s" });
  assert.equal(normalizeIteration({ index: 2 }).total, 2);
});

test("normalizeIteration: name is kept only when it has text; input is not changed", () => {
  assert.equal(normalizeIteration({ index: 1, total: 1, name: "" }).name, undefined);
  assert.equal("name" in normalizeIteration({ index: 1, total: 1, name: "   " }), false);
  assert.equal(normalizeIteration({ index: 1, total: 1, name: "  x " }).name, "  x ");
  const raw = { index: 1, total: 1, data: { a: 1 } };
  normalizeIteration(raw);
  assert.deepEqual(raw, { index: 1, total: 1, data: { a: 1 } });
});

test("normalizeIteration: hostile column names stay plain data", () => {
  const raw = JSON.parse('{"index":1,"total":1,"data":{"__proto__":"p","constructor":"c","toString":"t","hasOwnProperty":"h"}}');
  const it = normalizeIteration(raw);
  assert.equal(Object.getPrototypeOf(it.data), Object.prototype);
  assert.equal(it.data.constructor, "c");
  assert.equal(it.data.toString, "t");
  assert.equal(Object.getOwnPropertyDescriptor(it.data, "__proto__").value, "p");
  assert.equal({}.polluted, undefined);
});

test("iterationColumnKey: different names never share a key", () => {
  const names = ["a b", "a_b", "a-b", "a.b", "A B", "é", "日本", "", " ", "a\nb"];
  assert.equal(new Set(names.map(iterationColumnKey)).size, names.length);
  assert.match(iterationColumnKey("a b\nç"), /^[0-9a-f]+$/);
});

for (const [label, language, worker] of runtimes) {
  const t = (name, fn) => test(`${label}: ${name}`, { skip: skip(language) }, fn);

  t("hostile column names are read back as plain values", async () => {
    const data = { __proto__x: "1", constructor: "c", toString: "t", hasOwnProperty: "h" };
    const script = {
      javascript: `voiden.log([voiden.iteration.data.constructor, voiden.iteration.data.toString, voiden.iteration.data.hasOwnProperty].join("|"))`,
      python: `voiden.log("|".join([voiden.iteration.data["constructor"], voiden.iteration.data["toString"], voiden.iteration.data["hasOwnProperty"]]))`,
      shell: `voiden.log "$(voiden.iteration.get constructor)|$(voiden.iteration.get toString)|$(voiden.iteration.get hasOwnProperty)"`,
    }[language];
    const r = await run(language, worker, script, { index: 1, total: 1, data });
    assert.equal(r.success, true, r.error);
    assert.deepEqual(logsOf(r), ["c|t|h"]);
  });

  t("columns that differ only in punctuation do not clash", async () => {
    const script = {
      javascript: `voiden.log([voiden.iteration.data["a b"], voiden.iteration.data["a_b"], voiden.iteration.data["a-b"]].join("|"))`,
      python: `voiden.log("|".join([voiden.iteration.data["a b"], voiden.iteration.data["a_b"], voiden.iteration.data["a-b"]]))`,
      shell: `voiden.log "$(voiden.iteration.get 'a b')|$(voiden.iteration.get a_b)|$(voiden.iteration.get a-b)"`,
    }[language];
    const r = await run(language, worker, script, { index: 1, total: 1, data: { "a b": "1", a_b: "2", "a-b": "3" } });
    assert.equal(r.success, true, r.error);
    assert.deepEqual(logsOf(r), ["1|2|3"]);
  });

  t("an empty value is an empty string, not missing", async () => {
    const script = {
      javascript: `voiden.log(JSON.stringify(voiden.iteration.data.e) + "|" + ("e" in voiden.iteration.data))`,
      python: `voiden.log(repr(voiden.iteration.data["e"]) + "|" + str("e" in voiden.iteration.data).lower())`,
      shell: `voiden.log "[$(voiden.iteration.get e)]"`,
    }[language];
    const r = await run(language, worker, script, { index: 1, total: 1, data: { e: "" } });
    assert.equal(r.success, true, r.error);
    assert.deepEqual(logsOf(r), [{ javascript: '""|true', python: "''|true", shell: "[]" }[language]]);
  });

  t("a value with several lines and a trailing newline survives", async () => {
    const value = "line1\nline2\n\nline4\n";
    const script = {
      javascript: `voiden.log(JSON.stringify(voiden.iteration.data.v))`,
      python: `import json\nvoiden.log(json.dumps(voiden.iteration.data["v"]))`,
      shell: `v="$(voiden.iteration.get v; printf x)"; v="\${v%x}"; voiden.log "$(printf '%s' "$v" | od -An -c | tr -s ' ' | head -c 60)"`,
    }[language];
    const r = await run(language, worker, script, { index: 1, total: 1, data: { v: value } });
    assert.equal(r.success, true, r.error);
    if (language === "shell") assert.match(logsOf(r)[0], /l\s+i\s+n\s+e\s+1\s+\\n\s+l/);
    else assert.deepEqual(logsOf(r), [JSON.stringify(value)]);
  });

  t("a very long value and many columns still work", async () => {
    const data = {}; for (let i = 0; i < 300; i++) data[`c${i}`] = String(i);
    data.big = "x".repeat(50_000);
    const script = {
      javascript: `voiden.log(Object.keys(voiden.iteration.data).length + "|" + voiden.iteration.data.big.length + "|" + voiden.iteration.data.c299)`,
      python: `voiden.log(str(len(voiden.iteration.data)) + "|" + str(len(voiden.iteration.data["big"])) + "|" + voiden.iteration.data["c299"])`,
      shell: `v="$(voiden.iteration.get big)"; voiden.log "$(voiden.iteration.get c299)|\${#v}"`,
    }[language];
    const r = await run(language, worker, script, { index: 7, total: 7, data });
    assert.equal(r.success, true, r.error);
    assert.deepEqual(logsOf(r), [{ javascript: "301|50000|299", python: "301|50000|299", shell: "299|50000" }[language]]);
  });

  t("a script that only logs, without a data run, is not affected", async () => {
    const r = await run(language, worker, language === "shell" ? `voiden.log hi` : `voiden.log("hi")`, undefined);
    assert.equal(r.success, true, r.error);
    assert.deepEqual(logsOf(r), ["hi"]);
  });
}

// Python cannot freeze objects, so the wrapper has to refuse writes itself.
test("python: the row cannot be changed from a script", { skip: skip("python") }, async () => {
  const script = [
    "results = []",
    "def attempt(label, fn):",
    "    try:",
    "        fn(); results.append(label + ':changed')",
    "    except Exception:",
    "        results.append(label + ':blocked')",
    "def set_index(): voiden.iteration.index = 99",
    "def set_name(): voiden.iteration.name = 'x'",
    "def set_new(): voiden.iteration.extra = 1",
    "def set_col(): voiden.iteration.data['user'] = 'MUT'",
    "def add_col(): voiden.iteration.data['extra'] = 'E'",
    "def del_col(): del voiden.iteration.data['user']",
    "def upd(): voiden.iteration.data.update({'user': 'MUT'})",
    "def pop(): voiden.iteration.data.pop('user')",
    "def sdef(): voiden.iteration.data.setdefault('zzz', 'E')",
    "def clr(): voiden.iteration.data.clear()",
    "def ior(): voiden.iteration.data.__ior__({'user': 'MUT'})",
    "for n, f in [('index', set_index), ('name', set_name), ('new', set_new), ('set', set_col), ('add', add_col), ('del', del_col), ('upd', upd), ('pop', pop), ('sdef', sdef), ('clr', clr), ('ior', ior)]: attempt(n, f)",
    "import json",
    "voiden.log(','.join(results))",
    "voiden.log(voiden.iteration.index, voiden.iteration.name, json.dumps(voiden.iteration.data), dict(voiden.iteration.data) == {'user': 'alice'}, voiden.iteration.data.get('user'), len(voiden.iteration.data), list(voiden.iteration.data.items()))",
  ].join("\n");
  const r = await run("python", false, script, { index: 2, total: 3, name: "bob", data: { user: "alice" } });
  assert.equal(r.success, true, r.error);
  const [attempts, state] = logsOf(r);
  assert.ok(!attempts.includes("changed"), attempts);
  assert.match(state, /^2 bob \{"user": "alice"\} true alice 1 user,alice$/);
});
