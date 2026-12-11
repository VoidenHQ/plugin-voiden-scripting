import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

// The worker and the Node host are plain JavaScript kept inside template strings, so
// TypeScript cannot check them. Newer Node versions tolerate some TypeScript-only syntax
// there (for example `as any`), older ones fail with a SyntaxError and every script dies.
// Compile each source here so that mistake is caught on any Node version.
const folder = await mkdtemp(path.join(os.tmpdir(), "voiden-embedded-"));
after(() => rm(folder, { recursive: true, force: true }));

const outfile = path.join(folder, "scriptEngine.mjs");
await build({
  entryPoints: [fileURLToPath(new URL("../src/lib/scriptEngine.ts", import.meta.url))],
  bundle: true, outfile, format: "esm", platform: "node", target: "node20",
  banner: { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
});
const { workerSource, nodeHostWrapperSource } = await import(pathToFileURL(outfile).href);

for (const [name, source] of [["worker", workerSource], ["node host wrapper", nodeHostWrapperSource]]) {
  test(`${name} source is plain JavaScript`, () => {
    assert.equal(typeof source, "string");
    assert.doesNotThrow(() => new vm.Script(source, { filename: `${name}.js` }));
  });
}
