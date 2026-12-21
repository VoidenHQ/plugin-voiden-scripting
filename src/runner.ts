/**
 * voiden-scripting — headless pipeline hook runner (voiden-runner / CI-CD).
 *
 * Uses executeHeadlessScript() — direct subprocess, no Electron IPC.
 * Same vdAPI as the Electron plugin.ts; same assertion/log output format.
 *
 *   JavaScript  → in-process AsyncFunction (no subprocess overhead)
 *   Python      → python3 subprocess (detected at runtime)
 *   Shell       → bash subprocess
 *
 * Env vars come from the CLI --env file injected by the runner into
 * editor.__cliEnv during pre-processing.
 * Runtime variables come from ~/.voiden/.process.env.json.
 *
 * Does NOT import pipelineHooks.ts — that module uses window/Electron.
 * Does NOT touch plugin.ts.
 */

import type { RunnerFactory, RunnerContext, Block, CliRequestState, CliResponseState } from '@voiden/sdk/runner'
import { readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { prepareScriptCookies, resolveCookieUrl } from './lib/cookies.js'

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Parses a single cookie attribute (e.g. "Path=/api" or "Secure"). */
function parseCookieAttribute(attributeString: string): [string, string | boolean] {
  const equalIndex = attributeString.indexOf('=')
  if (equalIndex === -1) return [attributeString, true] // boolean attribute (e.g. Secure, HttpOnly)
  return [attributeString.substring(0, equalIndex).trim(), attributeString.substring(equalIndex + 1).trim()]
}

/** Parses a single Set-Cookie header value into name + attributes. */
function parseSingleCookie(cookieString: string): { name: string; attributes: Record<string, string | boolean> } | null {
  const parts = cookieString.split(';').map((part) => part.trim())
  if (parts.length === 0) return null
  const firstEqualsIndex = parts[0].indexOf('=')
  const cookieName = parts[0].substring(0, firstEqualsIndex).trim()
  const cookieValue = parts[0].substring(firstEqualsIndex + 1).trim()
  if (!cookieName) return null
  const attributes: Record<string, string | boolean> = { value: cookieValue }
  for (let i = 1; i < parts.length; i++) {
    const [attrName, attrValue] = parseCookieAttribute(parts[i])
    attributes[attrName] = attrValue
  }
  return { name: cookieName, attributes }
}

/**
 * Parses Set-Cookie header(s) into a structured object — inlined copy of
 * @voiden/sdk/shared's own parseCookies(), not imported from there. That
 * package is deliberately marked `external` in build-runner.mjs (avoids
 * bundling the whole SDK into every plugin's runner), which is fine for the
 * Electron app and a real @voiden/runner npm install (both have @voiden/sdk
 * genuinely resolvable in their own node_modules) — but this bundle is also
 * downloaded standalone into ~/.voiden/extensions/<id>/runner.js by
 * `plugin install`/`update` (npx @voiden/mcp, npx @voiden/runner, etc.),
 * with no node_modules of its own alongside it. A static top-level import
 * from an external, unresolvable package there fires require() the moment
 * this module loads and crashes it outright — silently, since the plugin
 * loader wraps every plugin's import in a try/catch (see registerFixedTools's
 * own comment) — dropping voiden-scripting out of activePlugins with no
 * visible error short of --verbose. Inlining this one small, dependency-free
 * function removes the only runtime @voiden/sdk reference this file had
 * (the @voiden/sdk/runner import above is `import type` — compile-time
 * only, erased by the build, never a real require() at all).
 */
function parseCookies(headers: Array<{ key: string; value: string }> | undefined): Record<string, Record<string, string | boolean>> {
  if (!headers || !Array.isArray(headers)) return {}
  const cookies: Record<string, Record<string, string | boolean>> = {}
  headers
    .filter((header) => header.key.toLowerCase() === 'set-cookie')
    .map((header) => parseSingleCookie(header.value))
    .filter((cookie): cookie is { name: string; attributes: Record<string, string | boolean> } => cookie !== null)
    .forEach((cookie) => { cookies[cookie.name] = cookie.attributes })
  return cookies
}

function extractScript(doc: any, nodeType: string): { body: string; language: string } | null {
  if (!doc?.content) return null
  let found: { body: string; language: string } | null = null
  const walk = (node: any) => {
    if (node.type === nodeType && node.attrs?.body) {
      found = { body: node.attrs.body, language: node.attrs.language ?? 'javascript' }
    }
    node.content?.forEach?.((c: any) => walk(c))
  }
  walk(doc)
  return found
}

function stripComments(body: string, language: string): string {
  if (language === 'python') return body.replace(/#.*$/gm, '').trim()
  return body.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').trim()
}

function loadVariables(): Record<string, any> {
  const path = join(homedir(), '.voiden', '.process.env.json')
  if (!existsSync(path)) return {}
  try { return JSON.parse(readFileSync(path, 'utf-8')) } catch { return {} }
}

// Variables a script removed. The CLI re-reads ~/.voiden/.process.env.json on every
// request, so a removed key has to be remembered or it would come straight back.
// Kept per run (keyed by that run's variable map) so a long-lived process, such as the
// MCP server, does not keep hiding a variable from later runs.
const removedByRun = new WeakMap<object, Set<string>>()

function currentVariables(cliVarsRef: Record<string, any>): Record<string, any> {
  const merged = { ...loadVariables(), ...cliVarsRef }
  // A name captured again after it was removed (runtime-variables block) is back in cliVarsRef.
  for (const key of removedByRun.get(cliVarsRef) ?? []) if (!(key in cliVarsRef)) delete merged[key]
  return merged
}

function applyScriptVariables(
  cliVarsRef: Record<string, any>,
  modified?: Record<string, any>,
  removed?: string[],
): void {
  let removedKeys = removedByRun.get(cliVarsRef)
  if (!removedKeys) removedByRun.set(cliVarsRef, (removedKeys = new Set()))
  for (const key of Object.keys(modified ?? {})) removedKeys.delete(key)
  Object.assign(cliVarsRef, modified)
  for (const key of removed ?? []) {
    delete cliVarsRef[key]
    removedKeys.add(key)
  }
}

function buildVdRequest(rs: CliRequestState) {
  const toArr = (v: any) => {
    if (Array.isArray(v)) return v
    if (v && typeof v === 'object') return Object.entries(v).map(([key, value]) => ({ key, value: String(value), enabled: true }))
    return []
  }
  return {
    url:         rs.url ?? '',
    method:      rs.method ?? 'GET',
    headers:     toArr(rs.headers),
    body:        rs.body,
    queryParams: toArr(rs.queryParams),
    pathParams:  toArr(rs.pathParams),
  }
}

function buildVdResponse(rs: CliResponseState) {
  const rawHeaders: Array<{ key: string; value: string }> = (rs as any).headers ?? []
  const headers: Record<string, string> = {}
  const setCookieValues: string[] = []
  rawHeaders.forEach((h: any) => {
    if (h.key.toLowerCase() === 'set-cookie') {
      setCookieValues.push(h.value)
    } else {
      headers[h.key] = h.value
    }
  })
  if (setCookieValues.length > 0) {
    headers['set-cookie'] = setCookieValues.join('\n')
  }
  const cookies = parseCookies(rawHeaders)
  return {
    status:     rs.status,
    statusText: rs.statusText,
    headers,
    cookies,
    body:       rs.body,
    time:       rs.durationMs ?? 0,
    size:       rs.size ?? 0,
  }
}

function applyRequestBack(vdRequest: any, requestState: CliRequestState) {
  requestState.url    = vdRequest.url
  requestState.method = vdRequest.method
  const norm = (v: any) => {
    if (Array.isArray(v)) return v
    if (v && typeof v === 'object') return Object.entries(v).map(([key, value]) => ({ key, value: String(value), enabled: true }))
    return []
  }
  requestState.headers     = norm(vdRequest.headers)
  // Headers the script removed: the sender also leaves out its own default for them.
  if (Array.isArray(vdRequest.removedHeaders) && vdRequest.removedHeaders.length > 0) {
    const meta = (requestState as any).metadata ?? ((requestState as any).metadata = {})
    meta.suppressedHeaders = vdRequest.removedHeaders.map(String)
  }
  requestState.queryParams = norm(vdRequest.queryParams)
  requestState.pathParams  = norm(vdRequest.pathParams)
  if (vdRequest.body != null && typeof vdRequest.body === 'object') {
    try { requestState.body = JSON.stringify(vdRequest.body) } catch { requestState.body = String(vdRequest.body) }
  } else {
    requestState.body = vdRequest.body
  }
}

function applyResponseBack(vdResponse: any, responseState: CliResponseState) {
  if (vdResponse.status !== undefined)     responseState.status     = vdResponse.status
  if (vdResponse.statusText !== undefined) responseState.statusText = vdResponse.statusText
  if (vdResponse.body !== undefined)       responseState.body       = vdResponse.body
}

function pushToReportEntries(metadata: any, result: any, logs: any[]) {
  if (!Array.isArray(metadata.reportEntries)) metadata.reportEntries = []
  const entries: any[] = metadata.reportEntries

  // Assertions
  for (const a of (result.assertions ?? [])) {
    entries.push({
      type:     'assertion',
      message:  a.message || a.condition || 'Script assertion',
      passed:   a.passed,
      actual:   a.actualValue,
      expected: a.expectedValue,
      operator: a.operator,
    })
  }

  // Logs
  for (const log of logs) {
    const message = Array.isArray(log.args)
      ? log.args.map((a: any) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ')
      : String(log.args ?? '')
    if (message) entries.push({ type: 'log', message, level: log.level ?? 'log' })
  }

  // Script errors
  if (result.error) {
    entries.push({ type: 'log', message: `Script error: ${result.error}`, level: 'error' })
  }
}

// ── Runner factory ────────────────────────────────────────────────────────────

const createVoidenScriptingRunner: RunnerFactory = (context: RunnerContext) => {
  return {
    onload() {
      // Everything about the request being run (its document, env, cookie jar,
      // sendRequest helper) lives on that request's own metadata, never in this
      // closure: one loaded plugin serves every concurrent run (e.g. parallel
      // MCP run_request calls), and shared state let one request run another's script.
      type Jar = { list(): any[]; apply(ops: any[], url?: string): void }
      const cookiesFor = (jar: Jar | undefined, url: string) => prepareScriptCookies(jar?.list() ?? [], url)
      // A change the jar rejects (or cannot save) is reported with the script's own logs.
      const applyCookies = (jar: Jar | undefined, result: any, url: string) => {
        if (!result.cookieOps?.length) return
        try { jar?.apply(result.cookieOps, url) } catch (error: any) {
          result.logs = [...(result.logs ?? []), { level: 'error', args: [`voiden.cookies: ${error?.message ?? error}`] }]
        }
      }

      // ── Stage 1: Pre-processing (priority 5) ────────────────────────────────
      // Capture editor document, CLI env, runtime vars, and sendRequest helper injected by the runner.
      context.pipeline.registerHook(
        'pre-processing',
        (ctx: any) => {
          if (!ctx.editor) return
          if (!ctx.requestState.metadata) ctx.requestState.metadata = {}
          const meta = ctx.requestState.metadata
          meta.editorDocument = ctx.editor.getJSON()
          // runner.ts injects env via editor.__cliEnv
          meta._cliEnv = (ctx.editor as any).__cliEnv ?? {}
          // The runner's cookie jar (editor.__cliCookies); absent when cookies are off.
          meta._cliCookies = (ctx.editor as any).__cliCookies
          // runner.ts injects the shared runtimeVars reference via editor.__cliVars
          // Stash it so pre-send and post-processing hooks can read/write it.
          meta._cliVarsRef = (ctx.editor as any).__cliVars ?? {}
          // runner.ts injects the CLI sub-request executor via editor.__cliSendRequest
          meta._cliSendRequest = (ctx.editor as any).__cliSendRequest
          // The current data row (run --data), read by scripts as voiden.iteration.
          meta._cliIteration = (ctx.editor as any).__cliIteration
        },
        5,
      )

      // ── Stage 2: Pre-send (priority 15) ─────────────────────────────────────
      // Execute pre-request script headlessly.
      context.pipeline.registerHook(
        'pre-send',
        async (ctx: any) => {
          const meta = ctx.requestState.metadata ?? {}
          if (!meta.editorDocument) return
          const scriptInfo = extractScript(meta.editorDocument, 'pre_script')
          if (!scriptInfo || !stripComments(scriptInfo.body, scriptInfo.language)) return

          const { executeHeadlessScript } = await import('./lib/headlessScriptEngine.js')
          // Merge persistent vars (~/.voiden/.process.env.json) with in-memory runtime vars.
          // The cliVarsRef is a shared reference — mutations propagate to the run loop.
          const cliVarsRef: Record<string, any> = meta._cliVarsRef ?? {}
          const cliEnv: Record<string, string> = meta._cliEnv ?? {}
          const jar: Jar | undefined = meta._cliCookies
          const variables = currentVariables(cliVarsRef)
          const vdReq = buildVdRequest(ctx.requestState)

          const cookieUrl = resolveCookieUrl(vdReq.url, cliEnv, variables)
          const result = await executeHeadlessScript(
            scriptInfo.body,
            scriptInfo.language as any,
            vdReq,
            null,
            cliEnv,
            variables,
            false,
            meta._cliSendRequest,
            { iteration: meta._cliIteration },
            cookiesFor(jar, cookieUrl),
          )
          applyCookies(jar, result, cookieUrl)

          // Apply request mutations back to pipeline state
          if (result.success && result.modifiedRequest) {
            applyRequestBack(result.modifiedRequest, ctx.requestState)
          }

          // Write script variable mutations back into the shared runtime vars map
          applyScriptVariables(cliVarsRef, result.modifiedVariables, result.removedVariables)

          // Stash logs and assertions for the post-processing reportEntries hook
          if (!ctx.requestState.metadata) ctx.requestState.metadata = {}
          ctx.requestState.metadata.preScriptLogs       = result.logs ?? []
          ctx.requestState.metadata.preScriptAssertions = result.assertions ?? []
          if (result.error) ctx.requestState.metadata.preScriptError = result.error

          // Cancel if script called vd.cancel()
          if (result.cancelled) {
            ctx.requestState.metadata.scriptCancelled = true
            throw new Error('Request cancelled by pre-request script')
          }
        },
        15,
      )

      // ── Stage 3: Post-processing (priority 25) ───────────────────────────────
      // Execute post-response script headlessly.
      context.pipeline.registerHook(
        'post-processing',
        async (ctx: any) => {
          if (!ctx.responseState.metadata) ctx.responseState.metadata = {}
          const rm = ctx.responseState.metadata

          const meta = ctx.requestState?.metadata ?? {}
          if (!meta.editorDocument) return
          const scriptInfo = extractScript(meta.editorDocument, 'post_script')
          if (!scriptInfo || !stripComments(scriptInfo.body, scriptInfo.language)) return

          const { executeHeadlessScript } = await import('./lib/headlessScriptEngine.js')
          const cliVarsRef: Record<string, any> = meta._cliVarsRef ?? {}
          const cliEnv: Record<string, string> = meta._cliEnv ?? {}
          const jar: Jar | undefined = meta._cliCookies
          const variables = currentVariables(cliVarsRef)
          const vdReq = buildVdRequest(ctx.requestState)
          const vdRes = buildVdResponse(ctx.responseState)

          const cookieUrl = resolveCookieUrl(vdReq.url, cliEnv, variables)
          const result = await executeHeadlessScript(
            scriptInfo.body,
            scriptInfo.language as any,
            vdReq,
            vdRes,
            cliEnv,
            variables,
            false,
            meta._cliSendRequest,
            { iteration: meta._cliIteration },
            cookiesFor(jar, cookieUrl),
          )
          applyCookies(jar, result, cookieUrl)

          // Apply response mutations back
          if (result.success && result.modifiedResponse) {
            applyResponseBack(result.modifiedResponse, ctx.responseState)
          }

          // Write script variable mutations back into the shared runtime vars map
          applyScriptVariables(cliVarsRef, result.modifiedVariables, result.removedVariables)

          rm.postScriptLogs       = result.logs ?? []
          rm.postScriptAssertions = result.assertions ?? []
          if (result.error) rm.postScriptError = result.error
        },
        25,
      )

      // ── Stage 4: Post-processing (priority 60) ───────────────────────────────
      // Merge all script results → reportEntries (read by CLI, CSV, mail).
      context.pipeline.registerHook(
        'post-processing',
        (ctx: any) => {
          const rs = ctx.responseState
          if (!rs) return
          if (!rs.metadata) rs.metadata = {}

          const preLogs   = ctx.requestState?.metadata?.preScriptLogs ?? []
          const preAssert = ctx.requestState?.metadata?.preScriptAssertions ?? []
          const postLogs  = rs.metadata.postScriptLogs ?? []
          const postAssert = rs.metadata.postScriptAssertions ?? []
          const preErr    = ctx.requestState?.metadata?.preScriptError
          const postErr   = rs.metadata.postScriptError

          const combinedResult = {
            assertions: [...preAssert, ...postAssert],
            error: postErr ?? preErr,
          }
          const combinedLogs = [...preLogs, ...postLogs]

          pushToReportEntries(rs.metadata, combinedResult, combinedLogs)
        },
        60,
      )
    },
  }
}

export default createVoidenScriptingRunner

