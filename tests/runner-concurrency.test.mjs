import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

const folder = await mkdtemp(path.join(os.tmpdir(), "voiden-runner-test-"));
after(() => rm(folder, { recursive: true, force: true }));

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
