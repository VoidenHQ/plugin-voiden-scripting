import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

const folder = await mkdtemp(path.join(os.tmpdir(), "voiden-runner-test-"));
after(() => rm(folder, { recursive: true, force: true }));
// The runner reads ~/.voiden/.process.env.json; keep these tests off the real one.
process.env.HOME = folder;
process.env.USERPROFILE = folder;

const outfile = path.join(folder, "runner.mjs");
await build({
  entryPoints: [fileURLToPath(new URL("../src/runner.ts", import.meta.url))],
  bundle: true, outfile, format: "esm", platform: "node", target: "node20",
  banner: { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
});
const { default: createRunner } = await import(pathToFileURL(outfile).href);

// Load the runner once, the way the MCP server does, and keep its hooks.
const registered = [];
createRunner({ pipeline: { registerHook: (stage, fn, priority) => { registered.push({ stage, fn, priority }); } } }).onload();
const stage = (name, priority) => registered.find((h) => h.stage === name && (priority === undefined || h.priority === priority)).fn;
const hooks = {
  "pre-processing": stage("pre-processing"),
  "pre-send": stage("pre-send"),
  "post-script": stage("post-processing", 25),
  "post-processing": stage("post-processing", 60),
};

const docWith = (preBody, postBody) => ({
  type: "doc",
  content: [
    ...(preBody ? [{ type: "pre_script", attrs: { language: "javascript", body: preBody } }] : []),
    ...(postBody ? [{ type: "post_script", attrs: { language: "javascript", body: postBody } }] : []),
  ],
});

function makeRequest(doc, vars = {}) {
  const editor = { getJSON: () => doc, __cliEnv: {}, __cliVars: vars, __cliSendRequest: undefined };
  return { editor, requestState: { url: "https://x.test", method: "GET", headers: [] }, responseState: { status: 200, headers: [], body: "{}" } };
}

const logsOf = (ctx) => (ctx.requestState.metadata.preScriptLogs ?? []).map((l) => l.args[0]);

test("requests running at the same time each run their own script", async () => {
  const withScript = makeRequest(docWith('voiden.log("script A"); voiden.variables.set("who", "A")'));
  const withoutScript = makeRequest(docWith(null));
  const other = makeRequest(docWith('voiden.log("script C")'));

  // Interleave the stages the way two overlapping runs do.
  await hooks["pre-processing"](withScript);
  await hooks["pre-processing"](withoutScript);
  await hooks["pre-processing"](other);
  await Promise.all([hooks["pre-send"](withoutScript), hooks["pre-send"](other), hooks["pre-send"](withScript)]);

  assert.deepEqual(logsOf(withScript), ["script A"]);
  assert.deepEqual(logsOf(withoutScript), []);
  assert.deepEqual(logsOf(other), ["script C"]);
  assert.equal(withScript.editor.__cliVars.who, "A");
  assert.equal(other.editor.__cliVars.who, undefined);
});

test("post-request scripts and logs stay with their own request", async () => {
  const a = makeRequest(docWith(null, 'voiden.log("post A")'));
  const b = makeRequest(docWith(null, null));
  await hooks["pre-processing"](a);
  await hooks["pre-processing"](b);
  await Promise.all([hooks["post-script"](b), hooks["post-script"](a)]);
  for (const ctx of [a, b]) hooks["post-processing"](ctx);
  const messages = (ctx) => (ctx.responseState.metadata.reportEntries ?? []).map((e) => e.message);
  assert.deepEqual(messages(a), ["post A"]);
  assert.deepEqual(messages(b), []);
});

// The runner re-reads the saved variables file for every request, so a name a script removed
// is remembered and hidden. A new value for that name must show again: a runtime-variables
// block writes straight into the run's variable map, bypassing the script's own set().
test("a removed variable shows again once a runtime-variables block captures a new value", async () => {
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(path.join(folder, ".voiden"), { recursive: true });
  await writeFile(path.join(folder, ".voiden", ".process.env.json"), JSON.stringify({ token: "from-disk" }));

  const vars = {};
  const unsetter = makeRequest(docWith('voiden.variables.unset("token")'), vars);
  await hooks["pre-processing"](unsetter);
  await hooks["pre-send"](unsetter);
  assert.equal("token" in vars, false);

  // Still hidden, even though the saved file has it.
  const hidden = makeRequest(docWith('voiden.log("token=" + voiden.variables.get("token"))'), vars);
  await hooks["pre-processing"](hidden);
  await hooks["pre-send"](hidden);
  assert.deepEqual(logsOf(hidden), ["token=undefined"]);

  // What the runner does after a response: capture a value into the shared map.
  vars.token = "captured";
  const reader = makeRequest(docWith('voiden.log("token=" + voiden.variables.get("token"))'), vars);
  await hooks["pre-processing"](reader);
  await hooks["pre-send"](reader);
  assert.deepEqual(logsOf(reader), ["token=captured"]);

  // Removing the captured value hides it again.
  const again = makeRequest(docWith('voiden.variables.unset("token"); voiden.log("token=" + voiden.variables.get("token"))'), vars);
  await hooks["pre-processing"](again);
  await hooks["pre-send"](again);
  assert.deepEqual(logsOf(again), ["token=undefined"]);
  assert.equal("token" in vars, false);
});

test("headers a script removed are handed to the sender as suppressedHeaders", async () => {
  const ctx = makeRequest(docWith('voiden.request.headers.remove("User-Agent"); voiden.request.headers.remove("X-Own")'));
  ctx.requestState.headers = [{ key: "X-Own", value: "1", enabled: true }, { key: "X-Keep", value: "2", enabled: true }];
  await hooks["pre-processing"](ctx);
  await hooks["pre-send"](ctx);
  assert.deepEqual(ctx.requestState.headers.map((h) => h.key), ["X-Keep"]);
  assert.deepEqual(ctx.requestState.metadata.suppressedHeaders, ["user-agent", "x-own"]);
});
