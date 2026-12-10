import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

// Stands in for the script worker: reports which script body was executed.
const stubEngine = {
  name: "stub-engine",
  setup(b) {
    b.onLoad({ filter: /[\\/]scriptEngine\.[tj]s$/ }, () => ({
      contents: `export const executeScript = async (body) => ({ success: true, logs: [body], assertions: [], exitCode: 0 });`,
    }));
  },
};

async function loadHooks() {
  const result = await build({
    entryPoints: [join(ROOT_DIR, "src/lib/pipelineHooks.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "node20",
    mainFields: ["module", "main"],
    external: ["@/*"],
    plugins: [stubEngine],
  });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);
}

const run = (name) => ({
  editor: {
    getJSON: () => ({
      type: "doc",
      content: ["pre_script", "post_script"].map((type) => ({
        type, attrs: { language: "javascript", body: `voiden.log("${type} ${name}")` },
      })),
    }),
  },
  requestState: { url: "https://example.org", method: "GET", headers: [], queryParams: [], pathParams: [], metadata: {} },
  responseState: { status: 200, statusText: "OK", headers: [], body: {}, timing: {}, metadata: {} },
});

// A parallel Stitch runs every file's hooks interleaved in one process.
test("interleaved requests each run their own pre and post script", async () => {
  globalThis.window = {};
  const { preProcessingScriptHook, preSendScriptHook, postProcessScriptHook } = await loadHooks();
  const runs = ["a", "b", "c"].map(run);

  for (const r of runs) await preProcessingScriptHook(r);
  for (const r of runs) await preSendScriptHook(r);
  for (const r of runs) await postProcessScriptHook(r);

  runs.forEach((r, i) => {
    const name = "abc"[i];
    assert.deepEqual(r.requestState.metadata.preScriptLogs, [`voiden.log("pre_script ${name}")`]);
    assert.deepEqual(r.responseState.metadata.postScriptLogs, [`voiden.log("post_script ${name}")`]);
  });
});
