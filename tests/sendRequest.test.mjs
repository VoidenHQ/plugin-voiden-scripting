import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { build, transform } from "esbuild";

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

async function loadBundledTs(relPath, external = []) {
  const entry = join(ROOT_DIR, relPath);
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "node20",
    external: ["node:*", "electron", "child_process", "fs", "fs/promises", "path", "os", "http", "https", "net", "crypto", "worker_threads", ...external],
  });
  const code = result.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
}

async function startMockServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function makeResponseFromHttp(serverUrl, reqInput, variablesOverlay) {
  const urlStr = typeof reqInput === "string" ? reqInput : reqInput.url;
  const resolvedUrl = urlStr
    .replace("{{BASE_URL}}", serverUrl)
    .replace(/\{\{process\.([^}]+)\}\}/g, (_, k) => String(variablesOverlay?.[k.trim()] ?? `{{process.${k}}}`));

  const target = new URL(resolvedUrl);
  const method = (typeof reqInput === "object" && reqInput.method ? reqInput.method : "GET").toUpperCase();
  const headers = typeof reqInput === "object" && reqInput.headers && !Array.isArray(reqInput.headers)
    ? { ...reqInput.headers }
    : {};
  let rawBody;
  if (typeof reqInput === "object" && reqInput.body !== undefined && reqInput.body !== null) {
    rawBody = typeof reqInput.body === "object" ? JSON.stringify(reqInput.body) : String(reqInput.body);
    if (typeof reqInput.body === "object" && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
      headers["Content-Type"] = "application/json";
    }
  }

  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timeoutMs = typeof reqInput === "object" && typeof reqInput.timeout === "number" ? reqInput.timeout : 0;
    const clientReq = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          const rawText = buf.toString("utf8");
          let parsed = rawText;
          try {
            parsed = JSON.parse(rawText);
          } catch {
            // keep text
          }
          const respHeaders = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (v !== undefined) respHeaders[k] = Array.isArray(v) ? v.join("\n") : String(v);
          }
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            statusText: res.statusMessage || "",
            headers: respHeaders,
            cookies: {},
            body: parsed,
            time: Date.now() - start,
            size: buf.length,
          });
        });
      },
    );
    if (timeoutMs > 0) {
      clientReq.setTimeout(timeoutMs, () => {
        clientReq.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
      });
    }
    clientReq.on("error", reject);
    if (rawBody !== undefined) clientReq.write(rawBody);
    clientReq.end();
  });
}

test("main-process script:executeNode supports Promise, callbacks, in-flight vars, 4xx/5xx, errors, and timeout pause", async () => {
  const { default: createMainPlugin } = await loadBundledTs("src/main-process.ts");
  const { nodeHostWrapperSource, workerSource } = await loadBundledTs("src/lib/scriptEngine.ts");

  const recordedCalls = [];
  const server = await startMockServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/slow") {
        setTimeout(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ delayed: true }));
        }, 1200);
        return;
      }
      if (req.url === "/not-found") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "missing" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        url: req.url,
        method: req.method,
        body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null,
      }));
    });
  });

  const projectDir = await mkdtemp(join(tmpdir(), "voiden-script-main-rpc-"));
  const handlers = new Map();
  const fakeCtx = {
    ipc: {
      handle: (channel, fn) => handlers.set(channel, fn),
      removeHandler: (channel) => handlers.delete(channel),
      send: () => {},
    },
    project: {
      getActive: async () => projectDir,
    },
    request: {
      send: async (params) => {
        recordedCalls.push({
          request: params.request,
          requestFilePath: params.requestFilePath,
          variablesOverlay: params.variablesOverlay,
          hasSignal: Boolean(params.signal),
        });
        const reqUrl = typeof params.request === "string" ? params.request : params.request.url;
        if (reqUrl.includes("/network-fail")) {
          throw new Error("ECONNREFUSED 127.0.0.1:9");
        }
        return makeResponseFromHttp(server.baseUrl, params.request, params.variablesOverlay);
      },
    },
  };

  const plugin = createMainPlugin(fakeCtx);
  await plugin.onload();

  try {
    const executeNode = handlers.get("script:executeNode");
    assert.equal(typeof executeNode, "function");

    // 1. Promise mode + in-flight variable chaining + 4xx clean resolution + network error catch
    const res1 = await executeNode(
      { sender: { id: 1 } },
      {
        nodeHostWrapper: nodeHostWrapperSource,
        workerSource,
        requestFilePath: join(projectDir, "nested", "test.void"),
        envVars: {},
        variables: { INITIAL: "v0" },
        request: { url: "https://target.example", method: "GET", headers: [], queryParams: [], pathParams: [] },
        scriptBody: `
          voiden.variables.set("CHAIN_TOKEN", "fresh-99");
          const okRes = await voiden.sendRequest({
            url: "{{BASE_URL}}/auth/{{process.CHAIN_TOKEN}}",
            method: "POST",
            body: { grant: "client_credentials" }
          });
          voiden.request.headers.push({ key: "X-Auth", value: String(okRes.status) + ":" + okRes.body.body.grant });

          const notFound = await voiden.sendRequest("{{BASE_URL}}/not-found");
          voiden.variables.set("NOT_FOUND_OK", notFound.ok);
          voiden.variables.set("NOT_FOUND_STATUS", notFound.status);

          try {
            await voiden.sendRequest("{{BASE_URL}}/network-fail");
          } catch (err) {
            voiden.variables.set("CAUGHT_ERR", err.message);
          }
        `,
      },
    );

    assert.equal(res1.success, true, res1.error);
    assert.deepEqual(res1.modifiedRequest.headers, [{ key: "X-Auth", value: "200:client_credentials" }]);
    assert.equal(res1.modifiedVariables.CHAIN_TOKEN, "fresh-99");
    assert.equal(res1.modifiedVariables.NOT_FOUND_OK, false);
    assert.equal(res1.modifiedVariables.NOT_FOUND_STATUS, 404);
    assert.match(res1.modifiedVariables.CAUGHT_ERR, /ECONNREFUSED/);

    assert.equal(recordedCalls[0].requestFilePath, join(projectDir, "nested", "test.void"));
    assert.equal(recordedCalls[0].variablesOverlay.CHAIN_TOKEN, "fresh-99");
    assert.equal(recordedCalls[0].hasSignal, true);

    // 2. Callback style without await + error callback branch
    const res2 = await executeNode(
      {},
      {
        nodeHostWrapper: nodeHostWrapperSource,
        workerSource,
        envVars: {},
        variables: {},
        request: { url: "https://target.example", method: "GET", headers: [], queryParams: [], pathParams: [] },
        scriptBody: `
          voiden.sendRequest("{{BASE_URL}}/cb-ok", (err, res) => {
            if (err) {
              voiden.variables.set("CB_OK", false);
              return;
            }
            voiden.variables.set("CB_OK", res.ok);
            voiden.variables.set("CB_URL", res.body.url);
          });
          voiden.sendRequest("{{BASE_URL}}/network-fail", (err, res) => {
            voiden.variables.set("CB_ERR_MSG", err ? err.message : "none");
            voiden.variables.set("CB_RES_WAS_UNDEFINED", res === undefined);
          });
        `,
      },
    );

    assert.equal(res2.success, true, res2.error);
    assert.equal(res2.modifiedVariables.CB_OK, true);
    assert.equal(res2.modifiedVariables.CB_URL, "/cb-ok");
    assert.match(res2.modifiedVariables.CB_ERR_MSG, /ECONNREFUSED/);
    assert.equal(res2.modifiedVariables.CB_RES_WAS_UNDEFINED, true);

    // 3. Timeout pauses while in-flight sendRequest runs (1200ms request exceeds 500ms scriptTimeoutMs)
    const res3 = await executeNode(
      {},
      {
        nodeHostWrapper: nodeHostWrapperSource,
        workerSource,
        envVars: {},
        variables: {},
        request: {},
        scriptTimeoutMs: 500,
        maxTimeoutMs: 5000,
        scriptBody: `
          const res = await voiden.sendRequest("{{BASE_URL}}/slow");
          voiden.variables.set("SLOW_DONE", res.body.delayed);
        `,
      },
    );
    assert.equal(res3.success, true, res3.error);
    assert.equal(res3.modifiedVariables.SLOW_DONE, true);

    // 4. Script without in-flight sendRequest still enforces scriptTimeoutMs
    const res4 = await executeNode(
      {},
      {
        nodeHostWrapper: nodeHostWrapperSource,
        workerSource,
        envVars: {},
        variables: {},
        request: {},
        scriptTimeoutMs: 120,
        maxTimeoutMs: 5000,
        scriptBody: `await new Promise((r) => setTimeout(r, 400));`,
      },
    );
    assert.equal(res4.success, false);
    assert.match(res4.error, /timed out after 120ms/);

    // 5. Internal RPC token is not leaked to user script scope
    const res5 = await executeNode(
      {},
      {
        nodeHostWrapper: nodeHostWrapperSource,
        workerSource,
        envVars: {},
        variables: {},
        request: {},
        scriptBody: `
          voiden.variables.set("HAS_RPC_TOKEN", typeof _rpcToken !== "undefined");
        `,
      },
    );
    assert.equal(res5.success, true, res5.error);
    assert.equal(res5.modifiedVariables.HAS_RPC_TOKEN, false);
  } finally {
    await plugin.onunload();
    await server.close();
    await rm(projectDir, { recursive: true, force: true });
  }
});

test("headlessScriptEngine and runner hook support voiden.sendRequest() in JS and worker modes", async () => {
  const { executeHeadlessScript } = await loadBundledTs("src/lib/headlessScriptEngine.ts");
  const { default: createRunnerPlugin } = await loadBundledTs("src/runner.ts");

  const server = await startMockServer((req, res) => {
    if (req.url === "/slow") {
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ okSlow: true }));
      }, 280);
      return;
    }
    if (req.url === "/err422") {
      res.writeHead(422, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unprocessable" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ path: req.url }));
  });

  const cliSendRequest = (req, overlay) => {
    const reqUrl = typeof req === "string" ? req : req.url;
    if (reqUrl.includes("/boom")) return Promise.reject(new Error("DNS ENOTFOUND"));
    return makeResponseFromHttp(server.baseUrl, req, overlay);
  };

  try {
    // 1. Default in-process JS headless execution: Promise + callback + var chaining + timeout pause
    const jsRes = await executeHeadlessScript(
      `
        voiden.variables.set("TOK", "abc123");
        const r1 = await voiden.sendRequest("{{BASE_URL}}/step/{{process.TOK}}");
        const r422 = await voiden.sendRequest("{{BASE_URL}}/err422");
        const rSlow = await voiden.sendRequest("{{BASE_URL}}/slow");
        voiden.sendRequest("{{BASE_URL}}/cb", (err, r) => {
          voiden.variables.set("CB_PATH", err ? err.message : r.body.path);
        });
        voiden.sendRequest("{{BASE_URL}}/boom", (err) => {
          voiden.variables.set("BOOM_ERR", err.message);
        });
        voiden.variables.set("STEP_PATH", r1.body.path);
        voiden.variables.set("R422_OK", r422.ok);
        voiden.variables.set("R422_STATUS", r422.status);
        voiden.variables.set("SLOW_VAL", rSlow.body.okSlow);
      `,
      "javascript",
      { url: "", method: "GET", headers: [], queryParams: [], pathParams: [] },
      null,
      {},
      {},
      false,
      cliSendRequest,
      { timeoutMs: 120, maxTimeoutMs: 5000 },
    );

    assert.equal(jsRes.success, true, jsRes.error);
    assert.equal(jsRes.modifiedVariables.STEP_PATH, "/step/abc123");
    assert.equal(jsRes.modifiedVariables.R422_OK, false);
    assert.equal(jsRes.modifiedVariables.R422_STATUS, 422);
    assert.equal(jsRes.modifiedVariables.SLOW_VAL, true);
    assert.equal(jsRes.modifiedVariables.CB_PATH, "/cb");
    assert.equal(jsRes.modifiedVariables.BOOM_ERR, "DNS ENOTFOUND");

    // 2. Worker mode (`useWorker = true`) via headless loopback RPC server
    const workerRes = await executeHeadlessScript(
      `
        const res = await voiden.sendRequest("{{BASE_URL}}/worker-mode");
        voiden.variables.set("WORKER_PATH", res.body.path);
      `,
      "javascript",
      { url: "", method: "GET", headers: [], queryParams: [], pathParams: [] },
      null,
      {},
      {},
      true,
      cliSendRequest,
      { timeoutMs: 3000, maxTimeoutMs: 5000 },
    );
    assert.equal(workerRes.success, true, workerRes.error);
    assert.equal(workerRes.modifiedVariables.WORKER_PATH, "/worker-mode");

    // 3. End-to-end src/runner.ts pipeline hooks capturing __cliSendRequest and mutating shared __cliVars
    const hooks = new Map();
    const runnerPlugin = createRunnerPlugin({
      pipeline: {
        registerHook: (stage, fn, priority) => {
          hooks.set(`${stage}:${priority}`, fn);
        },
      },
    });
    await runnerPlugin.onload();

    const sharedVars = {};
    const editor = {
      getJSON: () => ({
        type: "doc",
        content: [
          {
            type: "pre_script",
            attrs: {
              language: "javascript",
              body: `
                const r = await voiden.sendRequest("{{BASE_URL}}/pre-auth");
                voiden.variables.set("PRE_PATH", r.body.path);
                voiden.request.headers.push({ key: "X-From-Pre", value: r.body.path });
              `,
            },
          },
          {
            type: "post_script",
            attrs: {
              language: "javascript",
              body: `
                const r = await voiden.sendRequest("{{BASE_URL}}/post-verify/{{process.PRE_PATH}}");
                voiden.variables.set("POST_OK", r.ok);
                voiden.assert(r.status, "==", 200, "Verify succeeded");
              `,
            },
          },
        ],
      }),
      __cliEnv: {},
      __cliVars: sharedVars,
      __cliSendRequest: cliSendRequest,
    };

    const requestState = {
      url: "https://example.org",
      method: "GET",
      headers: [],
      queryParams: [],
      pathParams: [],
      metadata: {},
    };
    const responseState = {
      status: 200,
      statusText: "OK",
      headers: [],
      body: { ok: true },
      durationMs: 12,
      size: 11,
      metadata: {},
    };

    await hooks.get("pre-processing:5")({ editor, requestState });
    await hooks.get("pre-send:15")({ requestState });
    await hooks.get("post-processing:25")({ requestState, responseState });

    assert.equal(requestState.headers[0].key, "X-From-Pre");
    assert.equal(requestState.headers[0].value, "/pre-auth");
    assert.equal(sharedVars.PRE_PATH, "/pre-auth");
    assert.equal(sharedVars.POST_OK, true);
    assert.equal(responseState.metadata.postScriptAssertions[0].passed, true);
  } finally {
    await server.close();
  }
});

test("executeScript in-process fallback supports voiden.sendRequest() with callbacks", async () => {
  const { executeScript } = await loadBundledTs("src/lib/scriptEngine.ts");
  const prevWindow = globalThis.window;
  globalThis.window = {};
  try {
    const vars = {};
    const vdApi = {
      request: { url: "", method: "GET", headers: [], body: null, queryParams: [], pathParams: [] },
      env: { get: async () => undefined },
      variables: {
        get: async (k) => vars[k],
        set: async (k, v) => { vars[k] = v; },
      },
      log: () => {},
      cancel: () => {},
      sendRequest: async (req) => ({
        ok: true,
        status: 201,
        statusText: "Created",
        headers: { "content-type": "application/json" },
        cookies: {},
        body: { url: typeof req === "string" ? req : req.url },
        time: 5,
        size: 10,
      }),
    };

    const result = await executeScript(
      `
        const r = await voiden.sendRequest("https://api.test/one");
        voiden.variables.set("ONE", r.status);
        voiden.sendRequest("https://api.test/two", (err, res) => {
          voiden.variables.set("TWO", err ? "err" : res.body.url);
        });
      `,
      vdApi,
      "javascript",
    );

    assert.equal(result.success, true, result.error);
    assert.equal(vars.ONE, 201);
    assert.equal(vars.TWO, "https://api.test/two");
  } finally {
    globalThis.window = prevWindow;
  }
});

test("runner bundle contains no runtime @voiden/sdk or @voiden/executors imports", async () => {
  const result = await build({
    entryPoints: [join(ROOT_DIR, "src/runner.ts")],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    external: [
      "node:*", "fs", "path", "os", "http", "https", "net", "crypto",
      "child_process", "worker_threads", "stream", "events", "util",
      "url", "buffer", "readline", "tty", "assert", "zlib",
      "@voiden/executors", "@voiden/sdk", "electron",
    ],
    minify: true,
  });
  const bundled = result.outputFiles[0].text;
  assert.equal(/@voiden\/(sdk|executors)/.test(bundled), false);
});

test("buildSendRequestApi passes cookieJar: false to the app, and nothing when the jar is on", async () => {
  // vdApi only needs parseCookies from the SDK, which is not what is under test here.
  const stubSdk = { name: "stub-sdk", setup: (b) => b.onResolve({ filter: /^@voiden\/sdk/ }, () => ({ path: "sdk", namespace: "stub" })) };
  const built = await build({
    entryPoints: [join(ROOT_DIR, "src/lib/vdApi.ts")], bundle: true, write: false, format: "esm", platform: "node", target: "node20",
    plugins: [stubSdk, { name: "stub-load", setup: (b) => b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const parseCookies = () => ({});", loader: "js" })) }],
  });
  const { buildSendRequestApi } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
  const payloads = [];
  globalThis.window = {
    electron: { ipc: { invoke: async (_channel, payload) => { payloads.push(payload); return { ok: true, response: { status: 200 } }; } } },
  };
  try {
    await buildSendRequestApi({ requestFilePath: "/p/a.void", cookieJar: false })("https://x.test");
    await buildSendRequestApi({ requestFilePath: "/p/a.void" })("https://x.test");
  } finally {
    delete globalThis.window;
  }
  assert.equal(payloads[0].cookieJar, false);
  assert.equal(payloads[1].cookieJar, undefined);
});
