import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

async function loadRunner() {
  const result = await build({
    entryPoints: [join(ROOT_DIR, "src/runner.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "node20",
    external: ["node:*", "electron", "child_process", "fs", "fs/promises", "path", "os", "http", "https", "net", "crypto", "worker_threads"],
  });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);
}

const run = (doc, vars) => ({
  editor: { getJSON: () => doc, __cliEnv: {}, __cliVars: vars },
  requestState: { url: "https://example.org", method: "GET", headers: [], queryParams: [], pathParams: [], metadata: {} },
  responseState: { status: 200, statusText: "OK", headers: [], body: {}, durationMs: 1, size: 0, metadata: {} },
});

// One loaded plugin serves every run, as in `voiden-runner mcp`, where two
// run_request calls can be in flight at once. A request without a script must
// not pick up the script (or its logs) of a request that started after it.
test("concurrent runs keep their own script and logs", async () => {
  const { default: createRunnerPlugin } = await loadRunner();
  const hooks = new Map();
  await createRunnerPlugin({
    pipeline: { registerHook: (stage, fn, priority) => hooks.set(`${stage}:${priority}`, fn) },
  }).onload();

  const plain = run({ type: "doc", content: [] }, {});
  const scripted = run(
    {
      type: "doc",
      content: [
        { type: "post_script", attrs: { language: "javascript", body: `voiden.log("from file 2"); voiden.variables.set("RAN", "2");` } },
      ],
    },
    {},
  );

  // Interleaved: both start, then the first finishes before the second.
  await hooks.get("pre-processing:5")(plain);
  await hooks.get("pre-processing:5")(scripted);
  await hooks.get("pre-send:15")(plain);
  await hooks.get("pre-send:15")(scripted);
  await hooks.get("post-processing:25")(plain);
  await hooks.get("post-processing:60")(plain);
  await hooks.get("post-processing:25")(scripted);
  await hooks.get("post-processing:60")(scripted);

  const logs = (r) => (r.responseState.metadata.reportEntries ?? []).filter((e) => e.type === "log").map((e) => e.message);
  assert.deepEqual(logs(plain), [], "the request without a script ran another request's script");
  assert.equal(plain.editor.__cliVars.RAN, undefined);
  assert.ok(logs(scripted).some((m) => String(m).includes("from file 2")), JSON.stringify(logs(scripted)));
  assert.equal(scripted.editor.__cliVars.RAN, "2");
});
