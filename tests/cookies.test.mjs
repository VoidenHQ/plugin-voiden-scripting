import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

const folder = await mkdtemp(path.join(os.tmpdir(), "voiden-cookie-test-"));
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
const { prepareScriptCookies, resolveCookieUrl } = await load("cookies");

const url = resolveCookieUrl("{{HOST}}/me", { HOST: "https://api.example.com" });
const cookies = prepareScriptCookies([
  { name: "sid", value: "abc", domain: "api.example.com", path: "/", hostOnly: true, secure: true },
  { name: "other", value: "no", domain: "elsewhere.test", path: "/", hostOnly: true, secure: false },
], url);

const scripts = {
  javascript: `voiden.log(voiden.cookies.get("sid")); voiden.log(String(voiden.cookies.get("other")));
    voiden.cookies.set("token", "t1"); voiden.log(voiden.cookies.get("token")); voiden.cookies.clear("sid");`,
  python: `voiden.log(voiden.cookies.get("sid"))
voiden.log(str(voiden.cookies.get("other")))
voiden.cookies.set("token", "t1")
voiden.log(voiden.cookies.get("token"))
voiden.cookies.clear("sid")`,
  shell: `voiden.log "$(voiden.cookies.get sid)"
voiden.log "$(voiden.cookies.get other)"
voiden.cookies.set token t1
voiden.log "$(voiden.cookies.get token)"
voiden.cookies.clear sid`,
};

const absent = { javascript: "undefined", python: "None", shell: "" };

for (const [name, language, useWorker] of [
  ["javascript in process", "javascript", false],
  ["javascript worker", "javascript", true],
  ["python", "python", false],
  ["shell", "shell", false],
]) {
  test(`voiden.cookies in ${name}`, { skip: language === "shell" && process.platform === "win32" }, async () => {
    const result = await executeHeadlessScript(scripts[language], language, { url }, null, {}, {}, useWorker, undefined, undefined, cookies);
    assert.equal(result.error, undefined);
    assert.deepEqual(result.logs.map((log) => log.args[0]), ["abc", absent[language], "t1"]);
    assert.deepEqual(result.cookieOps, [
      { op: "set", name: "token", value: "t1" },
      { op: "clear", name: "sid" },
    ]);
  });
}

test("shell voiden.cookies: domains, odd names and values", { skip: process.platform === "win32" }, async () => {
  const stored = prepareScriptCookies([
    { name: "FILE", value: "f", domain: "api.example.com", path: "/", hostOnly: true },
    { name: "my-id", value: "a b 'q' \"d\" $HOME ; | `x`", domain: "api.example.com", path: "/", hostOnly: true },
    { name: "sid", value: "elsewhere", domain: "other.test", path: "/", hostOnly: true },
  ], url);
  const script = `voiden.log "$(voiden.cookies.get FILE)"
voiden.log "$(voiden.cookies.get my-id)"
voiden.log "[$(voiden.cookies.get sid)]"
voiden.log "$(voiden.cookies.get sid other.test)"
voiden.log "$(voiden.cookies.get sid .OTHER.test)"
voiden.cookies.set FILE 'new value $x'
voiden.log "$(voiden.cookies.get FILE)"
voiden.cookies.set d 1 .dom.test
voiden.log "$(voiden.cookies.get d dom.test)[$(voiden.cookies.get d)]"
voiden.cookies.clear sid other.test
voiden.log "[$(voiden.cookies.get sid other.test)][$(voiden.cookies.get my-id | head -c 1)]"
voiden.cookies.clear
voiden.log "[$(voiden.cookies.get FILE)][$(voiden.cookies.get my-id)]"
voiden.cookies.set after 2`;
  const result = await executeHeadlessScript(script, "shell", { url }, null, {}, {}, false, undefined, undefined, stored);
  assert.deepEqual(result.logs.map((log) => log.args[0]), [
    "f", "a b 'q' \"d\" $HOME ; | `x`", "[]", "elsewhere", "elsewhere", "new value $x", "1[]", "[][a]", "[][]",
  ]);
  assert.deepEqual(result.cookieOps, [
    { op: "set", name: "FILE", value: "new value $x" },
    { op: "set", name: "d", value: "1", domain: ".dom.test" },
    { op: "clear", name: "sid", domain: "other.test" },
    { op: "clear" },
    { op: "set", name: "after", value: "2" },
  ]);
});

test("shell voiden.cookies: __Host- names, underscores and set -eu", { skip: process.platform === "win32" }, async () => {
  const stored = prepareScriptCookies([
    { name: "__Host-sid", value: "h", domain: "api.example.com", path: "/", hostOnly: true, secure: true },
    { name: "a___b", value: "u", domain: "api.example.com", path: "/", hostOnly: true },
  ], url);
  const script = `set -eu
voiden.log "[$(voiden.cookies.get __Host-sid)][$(voiden.cookies.get __Host-sid api.example.com)]"
voiden.log "[$(voiden.cookies.get missing)][$(voiden.cookies.get missing nowhere.test)]"
voiden.cookies.clear __Host-sid
voiden.log "[$(voiden.cookies.get __Host-sid)][$(voiden.cookies.get __Host-sid api.example.com)][$(voiden.cookies.get a___b)]"
voiden.cookies.clear a___b api.example.com
voiden.log "[$(voiden.cookies.get a___b)][$(voiden.cookies.get a___b api.example.com)]"`;
  const result = await executeHeadlessScript(script, "shell", { url }, null, {}, {}, false, undefined, undefined, stored);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.logs.map((log) => log.args[0]), ["[h][h]", "[][]", "[][][u]", "[][]"]);
});

test("scripts treat local addresses the way requests do", () => {
  const stored = (domain) => [{ name: "s", value: "1", domain, path: "/", hostOnly: true, secure: true }];
  for (const [domain, address] of [["::1", "http://[::1]:3000/"], ["app.localhost", "http://app.localhost/"], ["127.0.0.1", "http://127.0.0.1/"]]) {
    assert.equal(prepareScriptCookies(stored(domain), address)[0].matches, true, address);
  }
  assert.equal(prepareScriptCookies(stored("example.com"), "http://example.com/")[0].matches, false);
});
