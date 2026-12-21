/**
 * Script execution engine.
 * Executes user-authored scripts in an isolated sandbox.
 * JavaScript: Node.js subprocess (worker_threads) with pre-loaded env/vars — no await needed.
 * Python: Electron subprocess via IPC — synchronous by design.
 * Shell: reuses the Node.js IPC bridge; the Node subprocess spawns bash internally.
 *
 * All languages receive env vars and variables pre-loaded, so env/variable
 * access is always synchronous inside scripts.
 */

import type { VdApi, VdIteration, ScriptLog, ScriptExecutionResult, ScriptLanguage, VdResponse, VdSendRequestCallback, VdSendRequestOptions } from './types';
import { hasVarChanges } from './varOps';
import { attachHeaderRemove, headerRemoveSource } from './headerOps';
import { createCookiesApi, prepareScriptCookies, resolveCookieUrl, type ScriptCookie, type ScriptCookieOp } from './cookies';
import { iterationColumnKey } from './iteration';

const SCRIPT_TIMEOUT_MS = 10_000;
const SCRIPT_MAX_TIMEOUT_MS = 600_000;

/** Optional runtime configuration passed to {@link executeScript}. */
export interface ExecuteScriptOptions {
  /** Absolute `.void` file path of the owning request (for folder-level `.env` resolution). */
  requestFilePath?: string;
  /** `false` when the owning request has `cookie_jar: false`: script sub-requests then use no cookies. */
  cookieJar?: boolean;
  /** Override base script timeout in milliseconds (defaults to `10000`). */
  timeoutMs?: number;
  /** Override hard-cap timeout in milliseconds (defaults to `600000`). */
  maxTimeoutMs?: number;
}

/** Save a script's variable changes through the host API. Removals run after sets. */
async function persistVariableChanges(
  vdApi: VdApi,
  modified?: Record<string, any>,
  removed?: string[],
): Promise<void> {
  for (const [key, value] of Object.entries(modified || {})) {
    try { await vdApi.variables.set(key, value); } catch { /* best effort */ }
  }
  for (const key of removed || []) {
    try { await vdApi.variables.unset(key); } catch { /* best effort */ }
  }
}

type WorkerToHostMessage =
  | { type: 'log'; args: any[] }
  | {
      type: 'sendRequest';
      id: number;
      request: any;
      variables?: Record<string, any>;
      modifiedVariables?: Record<string, any>;
    }
  | {
      type: 'done';
      success: boolean;
      cancelled: boolean;
      logs: ScriptLog[];
      assertions?: Array<{
        passed: boolean;
        message: string;
        condition?: string;
        actualValue?: any;
        operator?: string;
        expectedValue?: any;
        reason?: string;
      }>;
      modifiedRequest: any;
      modifiedResponse?: any;
      modifiedVariables?: Record<string, any>;
      removedVariables?: string[];
      error?: string;
    };

// ---------------------------------------------------------------------------
// Worker source — async sendRequest RPC via postMessage; env/vars pre-loaded.
// ---------------------------------------------------------------------------
export const workerSource = `
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  ${headerRemoveSource}

  let requestState = null;
  let responseState = null;
  let _envData = {};
  let _variablesData = {};
  let _cookies = [];
  const _cookieOps = [];
  const _modifiedVariables = {};
  const _removedVariables = [];
  const logs = [];
  const assertions = [];
  let cancelled = false;
  let _rpcSeq = 0;
  const _pendingRpc = new Map();
  const _pendingCallbacks = new Set();

  function _normalizeLevel(value) {
    if (typeof value !== 'string') return null;
    const lowered = value.toLowerCase();
    if (lowered === 'warning') return 'warn';
    if (lowered === 'log' || lowered === 'info' || lowered === 'debug' || lowered === 'warn' || lowered === 'error') return lowered;
    return null;
  }

  function _pushLog(level, args) {
    logs.push({ level, args });
    self.postMessage({ type: 'log', args });
  }

  function _serializeAssertionValue(val) {
    try { return JSON.parse(JSON.stringify(val)); } catch { return String(val); }
  }

  function _toConditionText(val) {
    if (typeof val === 'string') return JSON.stringify(val);
    try { return JSON.stringify(val); } catch { return String(val); }
  }

  function _normalizeOperator(op) {
    if (typeof op !== 'string') return null;
    const key = op.trim().toLowerCase().replace(/\\s+/g, '');
    const map = {
      '==':'==','===':'===','eq':'==','equal':'==',
      '!=':'!=','!==':'!==','neq':'!=','notequal':'!=',
      'greater':'>','greaterthan':'>','gte':'>=',
      'less':'<','lessthan':'<','lte':'<=',
      '>':'>','>=':'>=','<':'<','<=':'<=',
      'contains':'contains','includes':'contains',
      'matches':'matches','regex':'matches',
      'truthy':'truthy','falsy':'falsy',
    };
    return map[key] || null;
  }

  function _evaluateAssertion(actual, operator, expected) {
    switch (operator) {
      case '==': return actual == expected;
      case '===': return actual === expected;
      case '!=': return actual != expected;
      case '!==': return actual !== expected;
      case '>': return actual > expected;
      case '>=': return actual >= expected;
      case '<': return actual < expected;
      case '<=': return actual <= expected;
      case 'contains':
        if (typeof actual === 'string') return actual.includes(String(expected));
        if (Array.isArray(actual)) return actual.includes(expected);
        return false;
      case 'matches':
        try { return new RegExp(String(expected)).test(String(actual)); } catch { return false; }
      case 'truthy': return Boolean(actual);
      case 'falsy': return !actual;
      default: return Boolean(actual);
    }
  }

  function _sendRequestRpc(req) {
    const id = ++_rpcSeq;
    return new Promise(function(resolve, reject) {
      _pendingRpc.set(id, { resolve: resolve, reject: reject });
      self.postMessage({
        type: 'sendRequest',
        id: id,
        request: req,
        variables: Object.assign({}, _variablesData),
        // Removed keys go over as null so the sub-request does not see the stored value.
        modifiedVariables: _removedVariables.reduce(function(acc, k) { acc[k] = null; return acc; }, Object.assign({}, _modifiedVariables)),
      });
    });
  }

  function _invokeSendRequest(req, cb) {
    let promise;
    try {
      promise = _sendRequestRpc(req);
    } catch (syncErr) {
      promise = Promise.reject(syncErr);
    }
    if (typeof cb === 'function') {
      const tracked = promise.then(
        function(res) {
          return Promise.resolve(cb(null, res)).then(function() { return res; });
        },
        function(err) {
          const errObj = err instanceof Error ? err : new Error(String(err || 'Request failed'));
          return Promise.resolve(cb(errObj, undefined)).then(function() { return undefined; });
        }
      );
      _pendingCallbacks.add(tracked);
      const cleanup = function() { _pendingCallbacks.delete(tracked); };
      tracked.then(cleanup, cleanup);
      return tracked;
    }
    return promise;
  }

  function _bareDomain(domain) { return String(domain).replace(/^\\./, '').toLowerCase(); }

  const _cookiesApi = {
    get: function(name, domain) {
      const found = _cookies.filter(function(c) { return domain ? c.domain === _bareDomain(domain) : c.matches; });
      if (name === undefined) return Object.fromEntries(found.map(function(c) { return [c.name, c.value]; }).reverse());
      const hit = found.find(function(c) { return c.name === name; });
      return hit ? hit.value : undefined;
    },
    set: function(name, value, options) {
      const o = options || {};
      _cookieOps.push(Object.assign({}, o, { op: 'set', name: String(name), value: String(value) }));
      _cookies = [{ name: String(name), value: String(value), domain: o.domain ? _bareDomain(o.domain) : '', path: o.path || '/', matches: !o.domain }]
        .concat(_cookies.filter(function(c) { return !(c.name === name && (o.domain ? c.domain === _bareDomain(o.domain) : c.matches)); }));
    },
    clear: function(name, domain) {
      const op = { op: 'clear' };
      if (name) op.name = name;
      if (domain) op.domain = domain;
      _cookieOps.push(op);
      _cookies = _cookies.filter(function(c) { return !((!name || c.name === name) && (!domain || c.domain === _bareDomain(domain))); });
    },
  };

  self.onmessage = async (event) => {
    const data = event.data;
    if (data && data.type === 'sendRequestResult') {
      const entry = _pendingRpc.get(data.id);
      if (entry) {
        _pendingRpc.delete(data.id);
        if (data.ok) entry.resolve(data.response);
        else entry.reject(new Error(data.error || 'Request failed'));
      }
      return;
    }
    if (data && data.type === 'start') {
      requestState = _attachHeaderRemove(data.request);
      responseState = data.response;
      _envData = data.envData || {};
      _variablesData = Object.assign({}, data.variablesData || {});
      _cookies = data.cookies || [];
      var _iteration;
      if (data.iteration) {
        _iteration = Object.assign({}, data.iteration);
        _iteration.data = Object.freeze(Object.assign({}, data.iteration.data));
        Object.freeze(_iteration);
      }
      const scriptBody = data.script;

      const voiden = {
        request: requestState,
        response: responseState,
        env: { get: function(key) { return _envData[key]; } },
        cookies: _cookiesApi,
        iteration: _iteration,
        variables: {
          get: function(key) { return _variablesData[key]; },
          set: function(key, value) {
            _variablesData[key] = value; _modifiedVariables[key] = value;
            const i = _removedVariables.indexOf(String(key)); if (i >= 0) _removedVariables.splice(i, 1);
          },
          unset: function(key) {
            if (key === undefined || key === null) throw new TypeError('voiden.variables.unset(name) needs a variable name');
            key = String(key);
            delete _variablesData[key]; delete _modifiedVariables[key];
            if (_removedVariables.indexOf(key) < 0) _removedVariables.push(key);
          },
          clear: function() {
            Object.keys(_variablesData).forEach(function(k) { voiden.variables.unset(k); });
          },
        },
        log: function(levelOrMessage) {
          const rest = Array.prototype.slice.call(arguments, 1);
          const normalized = _normalizeLevel(levelOrMessage);
          if (normalized) { _pushLog(normalized, rest); return; }
          _pushLog('log', [levelOrMessage].concat(rest));
        },
        assert: function(actual, operator, expected, message) {
          const rawOperator = String(operator);
          const normalizedOperator = _normalizeOperator(operator);
          if (!normalizedOperator) {
            assertions.push({ passed: false, message: message ? String(message) : '', reason: 'Unsupported operator: ' + rawOperator, condition: _toConditionText(actual) + ' ' + rawOperator + ' ' + _toConditionText(expected), actualValue: _serializeAssertionValue(actual), operator: rawOperator, expectedValue: _serializeAssertionValue(expected) });
            return;
          }
          const passed = _evaluateAssertion(actual, normalizedOperator, expected);
          assertions.push({ passed, message: message ? String(message) : '', condition: _toConditionText(actual) + ' ' + normalizedOperator + ' ' + _toConditionText(expected), actualValue: _serializeAssertionValue(actual), operator: normalizedOperator, expectedValue: _serializeAssertionValue(expected) });
        },
        cancel: function() { cancelled = true; },
        sendRequest: function(req, cb) { return _invokeSendRequest(req, cb); },
      };

      try {
        const _require = typeof require !== 'undefined' ? require : undefined;
        const fn = new AsyncFunction('voiden', 'vd', 'require', scriptBody);
        await fn(voiden, voiden, _require);
        while (_pendingCallbacks.size > 0) {
          await Promise.all(Array.from(_pendingCallbacks));
        }
        self.postMessage({ type: 'done', success: true, cancelled, logs, assertions, modifiedRequest: voiden.request, modifiedResponse: voiden.response, modifiedVariables: _modifiedVariables, removedVariables: _removedVariables, cookieOps: _cookieOps });
      } catch (error) {
        self.postMessage({ type: 'done', success: false, cancelled, logs, assertions, modifiedRequest: voiden.request, modifiedResponse: voiden.response, modifiedVariables: _modifiedVariables, removedVariables: _removedVariables, cookieOps: _cookieOps, error: (error && (error.stack || error.message)) ? String(error.stack || error.message) : String(error) });
      }
    }
  };
`;

// ---------------------------------------------------------------------------
// Node host wrapper — forwards sendRequest RPCs to loopback HTTP server and
// pauses the script timeout timer while sub-requests are in flight.
// ---------------------------------------------------------------------------
export const nodeHostWrapperSource = `
'use strict';
var Worker = require('worker_threads').Worker;
var http = require('http');
var https = require('https');
var URL = require('url').URL;
var _chunks = [];
function _writeResult(result, exitCode) {
  process.stdout.write(JSON.stringify(result) + '\\n', function() {
    process.exit(exitCode);
  });
}
function _postRpc(rpcUrl, rpcToken, bodyObj, cb) {
  try {
    var u = new URL(rpcUrl);
    var mod = u.protocol === 'https:' ? https : http;
    var payload = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    var req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': payload.length,
        'Authorization': 'Bearer ' + (rpcToken || '')
      }
    }, function(res) {
      var resChunks = [];
      res.on('data', function(c) { resChunks.push(c); });
      res.on('end', function() {
        var raw = Buffer.concat(resChunks).toString('utf8');
        try {
          var parsed = JSON.parse(raw);
          if (parsed && parsed.ok) cb(null, parsed.response);
          else cb(new Error((parsed && parsed.error) || 'RPC request failed (' + res.statusCode + ')'));
        } catch (parseErr) {
          cb(new Error('Invalid RPC response: ' + raw.slice(0, 200)));
        }
      });
    });
    req.on('error', function(err) { cb(err); });
    req.end(payload);
  } catch (err) {
    cb(err);
  }
}
process.stdin.on('data', function(c) { _chunks.push(c); });
process.stdin.on('end', function() {
  var _input = JSON.parse(Buffer.concat(_chunks).toString('utf-8'));
  var _workerSource = _input.workerSource;
  var _envData = _input.envVars || {};
  var _variablesData = _input.variables || {};
  var _rpcUrl = _input.rpcUrl;
  var _rpcToken = _input.rpcToken;
  var _scriptTimeoutMs = typeof _input.scriptTimeoutMs === 'number' && _input.scriptTimeoutMs > 0 ? _input.scriptTimeoutMs : 10000;
  var _maxTimeoutMs = typeof _input.maxTimeoutMs === 'number' && _input.maxTimeoutMs > 0 ? _input.maxTimeoutMs : 600000;

  var _shim = [
    "var workerThreads = require('worker_threads');",
    "var self = { postMessage: function(data) { workerThreads.parentPort.postMessage(data); } };",
    "workerThreads.parentPort.on('message', function(data) { if (self.onmessage) self.onmessage({ data: data }); });",
    ""
  ].join('\\n');

  var _worker = new Worker(_shim + _workerSource, { eval: true });
  var _settled = false;
  var _remainingMs = _scriptTimeoutMs;
  var _sliceStart = Date.now();
  var _inFlight = 0;
  var _scriptTimer = null;
  var _hardCapTimer = null;

  function _finish(result, exitCode) {
    if (_settled) return;
    _settled = true;
    if (_scriptTimer) clearTimeout(_scriptTimer);
    if (_hardCapTimer) clearTimeout(_hardCapTimer);
    try { _worker.terminate(); } catch {}
    _writeResult(result, exitCode);
  }

  function _armScriptTimer() {
    if (_settled || _inFlight > 0) return;
    if (_scriptTimer) clearTimeout(_scriptTimer);
    _sliceStart = Date.now();
    _scriptTimer = setTimeout(function() {
      _finish({ success: false, logs: [], error: 'Script execution timed out after ' + _scriptTimeoutMs + 'ms', cancelled: false, modifiedVariables: {} }, 1);
    }, _remainingMs);
  }

  function _pauseScriptTimer() {
    if (_inFlight === 0) {
      if (_scriptTimer) { clearTimeout(_scriptTimer); _scriptTimer = null; }
      _remainingMs = Math.max(1, _remainingMs - (Date.now() - _sliceStart));
    }
    _inFlight++;
  }

  function _resumeScriptTimer() {
    _inFlight = Math.max(0, _inFlight - 1);
    if (_inFlight === 0) _armScriptTimer();
  }

  _hardCapTimer = setTimeout(function() {
    _finish({ success: false, logs: [], error: 'Script execution exceeded maximum timeout of ' + _maxTimeoutMs + 'ms', cancelled: false, modifiedVariables: {} }, 1);
  }, _maxTimeoutMs);

  _worker.on('message', function(msg) {
    if (!msg) return;
    if (msg.type === 'sendRequest') {
      if (!_rpcUrl) {
        _worker.postMessage({ type: 'sendRequestResult', id: msg.id, ok: false, error: 'voiden.sendRequest() RPC bridge is unavailable.' });
        return;
      }
      _pauseScriptTimer();
      _postRpc(_rpcUrl, _rpcToken, { request: msg.request, inFlightVariables: msg.modifiedVariables || {} }, function(err, response) {
        _resumeScriptTimer();
        if (_settled) return;
        if (err) {
          _worker.postMessage({ type: 'sendRequestResult', id: msg.id, ok: false, error: err.message || String(err) });
        } else {
          _worker.postMessage({ type: 'sendRequestResult', id: msg.id, ok: true, response: response });
        }
      });
      return;
    }
    if (msg.type === 'done') {
      _finish({ success: msg.success, logs: msg.logs || [], assertions: msg.assertions || [], cancelled: msg.cancelled || false, error: msg.error, modifiedRequest: msg.modifiedRequest, modifiedResponse: msg.modifiedResponse, modifiedVariables: msg.modifiedVariables || {}, removedVariables: msg.removedVariables || [], cookieOps: msg.cookieOps || [] }, msg.success ? 0 : 1);
    }
  });

  _worker.on('error', function(err) {
    _finish({ success: false, logs: [], error: err.stack || err.message || String(err), cancelled: false, modifiedVariables: {} }, 1);
  });

  _armScriptTimer();
  _worker.postMessage({ type: 'start', script: _input.scriptBody, request: _input.request || {}, response: _input.response || null, envData: _envData, variablesData: _variablesData, cookies: _input.cookies || [], iteration: _input.iteration || undefined });
});
`;


// ---------------------------------------------------------------------------
// Python wrapper source (unchanged)
// ---------------------------------------------------------------------------
export const pythonWrapperSource = `
import sys, json
import traceback

def main():
    input_data = json.loads(sys.stdin.buffer.read().decode("utf-8"))  # Windows defaults to a legacy code page

    script_body = input_data["scriptBody"]

    request_data = input_data.get("request", {})
    response_data = input_data.get("response", None)
    env_data = input_data.get("envVars", {})
    variables_data = input_data.get("variables", {})

    logs = []
    assertions = []
    cancelled = False
    modified_variables = {}
    removed_variables = []
    removed_headers = []
    cookie_ops = []

    class _List:
        def __init__(self, values=None):
            self._items = []
            if values:
                for v in values:
                    self._items.append(_wrap(v))

        def push(self, *values):
            if len(values) == 2 and isinstance(values[0], str) and not isinstance(values[1], (dict, list, tuple)):
                key = values[0].strip()
                if key:
                    self._items.append(_wrap({"key": key, "value": str(values[1]), "enabled": True}))
                return len(self._items)
            for v in values:
                if isinstance(v, dict) and "key" in v and "value" in v:
                    key = str(v.get("key", "")).strip()
                    if not key: continue
                    self._items.append(_wrap({"key": key, "value": str(v.get("value", "")), "enabled": v.get("enabled", True) is not False}))
                    continue
                if isinstance(v, dict):
                    for mk, mv in v.items():
                        mkey = str(mk).strip()
                        if not mkey: continue
                        self._items.append(_wrap({"key": mkey, "value": str(mv), "enabled": True}))
                    continue
                self._items.append(_wrap(v))
            return len(self._items)

        def remove(self, name):
            target = str(name).strip().lower()
            def _matches(item):
                key = getattr(item, "key", None) if not isinstance(item, dict) else item.get("key")
                return isinstance(key, str) and key.strip().lower() == target
            self._items = [item for item in self._items if not _matches(item)]
            if target and target not in removed_headers: removed_headers.append(target)

        def append(self, value): self._items.append(_wrap(value))
        def extend(self, values):
            for v in values: self._items.append(_wrap(v))
        def __iter__(self): return iter(self._items)
        def __len__(self): return len(self._items)
        def __getitem__(self, index): return self._items[index]
        def __setitem__(self, index, value): self._items[index] = _wrap(value)
        def __repr__(self): return repr(self._items)

    def _wrap(val):
        if isinstance(val, dict): return _Obj(val)
        if isinstance(val, list): return _List(val)
        if isinstance(val, tuple): return tuple(_wrap(v) for v in val)
        return val

    _REQUEST_COLLECTION_FIELDS = {"headers", "queryParams", "pathParams"}

    class _Obj:
        def __init__(self, data, normalize_collections=False):
            object.__setattr__(self, '_normalize_collections', normalize_collections)
            for k, v in data.items(): setattr(self, k, v)

        def __setattr__(self, key, value):
            if key == '_normalize_collections':
                object.__setattr__(self, key, value)
                return
            if object.__getattribute__(self, '_normalize_collections') and key in _REQUEST_COLLECTION_FIELDS:
                object.__setattr__(self, key, _List(_normalize_kv_collection(value)))
                return
            object.__setattr__(self, key, _wrap(value))

        def __getitem__(self, key): return getattr(self, key)
        def __setitem__(self, key, value): setattr(self, key, value)
        def get(self, key, default=None): return getattr(self, key, default)
        def items(self): return ((k, v) for k, v in self.__dict__.items() if k != '_normalize_collections')

    def _normalize_kv_collection(value):
        items = []
        if isinstance(value, list):
            for item in value:
                if isinstance(item, dict) and "key" in item and "value" in item:
                    key = str(item.get("key", "")).strip()
                    if not key: continue
                    items.append({"key": key, "value": str(item.get("value", "")), "enabled": item.get("enabled", True) is not False})
                elif isinstance(item, dict):
                    for mk, mv in item.items():
                        mkey = str(mk).strip()
                        if not mkey: continue
                        items.append({"key": mkey, "value": str(mv), "enabled": True})
            return items
        if isinstance(value, dict):
            if "key" in value and "value" in value:
                key = str(value.get("key", "")).strip()
                if not key: return []
                return [{"key": key, "value": str(value.get("value", "")), "enabled": value.get("enabled", True) is not False}]
            for mk, mv in value.items():
                mkey = str(mk).strip()
                if not mkey: continue
                items.append({"key": mkey, "value": str(mv), "enabled": True})
            return items
        return []

    class _Variables:
        def get(self, key): return variables_data.get(key)
        def set(self, key, value):
            serialized = _serialize(value)
            variables_data[key] = serialized
            modified_variables[key] = serialized
            if str(key) in removed_variables: removed_variables.remove(str(key))
        def unset(self, key):
            if key is None: raise TypeError('voiden.variables.unset(name) needs a variable name')
            key = str(key)
            variables_data.pop(key, None)
            modified_variables.pop(key, None)
            if key not in removed_variables: removed_variables.append(key)
        def clear(self):
            for k in list(variables_data.keys()): self.unset(k)

    class _Env:
        def get(self, key): return env_data.get(key)

    def _read_only(self, *args, **kwargs):
        raise TypeError("voiden.iteration is read-only")

    class _RowData(dict):
        # A dict (so json.dumps and ** work) that refuses changes.
        __setitem__ = __delitem__ = update = pop = popitem = clear = setdefault = __ior__ = _read_only

    class _Iteration:
        # The current data row of a data-driven run; voiden.iteration is None otherwise.
        __slots__ = ("index", "total", "name", "data")
        def __init__(self, raw):
            for key, value in (("index", raw.get("index")), ("total", raw.get("total")), ("name", raw.get("name")), ("data", _RowData(raw.get("data") or {}))):
                object.__setattr__(self, key, value)
        __setattr__ = __delattr__ = _read_only

    class _Cookies:
        def __init__(self):
            self._items = list(input_data.get("cookies") or [])

        def _bare(self, domain): return str(domain).lstrip(".").lower()

        def get(self, name=None, domain=None):
            found = [c for c in self._items if (c.get("domain") == self._bare(domain) if domain else c.get("matches"))]
            if name is None: return {c["name"]: c["value"] for c in reversed(found)}
            for c in found:
                if c["name"] == name: return c["value"]
            return None

        def set(self, name, value, domain=None, path=None, secure=False, httpOnly=False, expires=None):
            op = {"op": "set", "name": str(name), "value": str(value)}
            if domain: op["domain"] = str(domain)
            if path: op["path"] = str(path)
            if secure: op["secure"] = True
            if httpOnly: op["httpOnly"] = True
            if expires: op["expires"] = str(expires)
            cookie_ops.append(op)
            wanted = self._bare(domain) if domain else None
            self._items = [c for c in self._items if not (c["name"] == name and (c.get("domain") == wanted if wanted else c.get("matches")))]
            self._items.insert(0, {"name": str(name), "value": str(value), "domain": wanted or "", "matches": not wanted})

        def clear(self, name=None, domain=None):
            op = {"op": "clear"}
            if name: op["name"] = name
            if domain: op["domain"] = domain
            cookie_ops.append(op)
            self._items = [c for c in self._items if not ((not name or c["name"] == name) and (not domain or c.get("domain") == self._bare(domain)))]

    class _Vd:
        def __init__(self):
            self.request = _Obj(request_data, normalize_collections=True)
            self.response = _Obj(response_data) if response_data else None
            self.env = _Env()
            self.variables = _Variables()
            self.cookies = _Cookies()
            self.iteration = _Iteration(input_data["iteration"]) if input_data.get("iteration") else None

        def log(self, *args):
            level = "log"
            payload = args
            if len(args) >= 1 and isinstance(args[0], str):
                lowered = args[0].lower()
                if lowered == "warning": lowered = "warn"
                if lowered in ("log", "info", "debug", "warn", "error"):
                    level = lowered
                    payload = args[1:]
            logs.append({"level": level, "args": [_serialize(a) for a in payload]})

        def assert_(self, actual, operator, expected, message=""):
            normalized_operator = _normalize_operator(operator)
            if normalized_operator is None:
                raw_operator = str(operator)
                assertions.append({"passed": False, "message": str(message), "reason": "Unsupported operator: " + raw_operator, "condition": _to_condition_text(actual) + " " + raw_operator + " " + _to_condition_text(expected), "actualValue": _serialize(actual), "operator": raw_operator, "expectedValue": _serialize(expected)})
                return
            passed = _evaluate_assertion(actual, normalized_operator, expected)
            assertions.append({"passed": bool(passed), "message": str(message), "condition": _to_condition_text(actual) + " " + str(normalized_operator) + " " + _to_condition_text(expected), "actualValue": _serialize(actual), "operator": str(normalized_operator), "expectedValue": _serialize(expected)})

        def cancel(self):
            nonlocal cancelled
            cancelled = True

    def _serialize(val):
        if isinstance(val, _List): return [_serialize(v) for v in val]
        if isinstance(val, _Obj): return {k: _serialize(v) for k, v in val.__dict__.items() if k != '_normalize_collections'}
        if isinstance(val, dict): return {k: _serialize(v) for k, v in val.items()}
        if isinstance(val, (list, tuple)): return [_serialize(v) for v in val]
        try:
            json.dumps(val)
            return val
        except (TypeError, ValueError): return str(val)

    def _extract(obj, keys):
        result = {}
        for k in keys:
            if hasattr(obj, k): result[k] = _serialize(getattr(obj, k))
        return result

    def _json_equal(a, b):
        try: return json.dumps(a, sort_keys=True) == json.dumps(b, sort_keys=True)
        except Exception: return False

    def _normalize_operator(op):
        if not isinstance(op, str): return None
        key = "".join(op.strip().lower().split())
        mapping = {"==":"==","===":"===","eq":"==","equal":"==","!=":"!=","!==":"!==","neq":"!=","notequal":"!=","greater":">","greaterthan":">","gte":">=","less":"<","lessthan":"<","lte":"<=",">":">",">=":">=","<":"<","<=":"<=","contains":"contains","includes":"contains","matches":"matches","regex":"matches","truthy":"truthy","falsy":"falsy"}
        return mapping.get(key)

    def _to_condition_text(value):
        if isinstance(value, str): return json.dumps(value)
        try: return json.dumps(value)
        except Exception: return str(value)

    def _evaluate_assertion(actual, operator, expected):
        try:
            if operator == "==": return actual == expected
            if operator == "===": return type(actual) == type(expected) and actual == expected
            if operator == "!=": return actual != expected
            if operator == "!==": return not (type(actual) == type(expected) and actual == expected)
            if operator == ">": return actual > expected
            if operator == ">=": return actual >= expected
            if operator == "<": return actual < expected
            if operator == "<=": return actual <= expected
            if operator == "contains":
                if isinstance(actual, str): return str(expected) in actual
                if isinstance(actual, (list, tuple)): return expected in actual
                return False
            if operator == "matches":
                import re
                return re.search(str(expected), str(actual)) is not None
            if operator == "truthy": return bool(actual)
            if operator == "falsy": return not bool(actual)
        except Exception: return False
        return bool(actual)

    voiden = _Vd()

    try:
        script_body = script_body.replace('voiden.assert(', 'voiden.assert_(')
        script_body = script_body.replace('vd.assert(', 'vd.assert_(')
        exec(script_body, {"voiden": voiden, "vd": voiden, "__builtins__": __builtins__})

        mod_request = _extract(voiden.request, ["url", "method", "headers", "body", "queryParams", "pathParams"])
        if removed_headers: mod_request["removedHeaders"] = list(removed_headers)
        mod_response = None
        if voiden.response is not None:
            candidate_response = _extract(voiden.response, ["status", "statusText", "headers", "body", "time", "size"])
            original_response = _serialize(response_data) if response_data is not None else None
            if original_response is None or not _json_equal(candidate_response, original_response):
                mod_response = candidate_response

        result = {"success": True, "logs": logs, "assertions": assertions, "cancelled": cancelled, "modifiedRequest": mod_request, "modifiedResponse": mod_response, "modifiedVariables": modified_variables, "removedVariables": removed_variables, "cookieOps": cookie_ops}
    except Exception as e:
        result = {"success": False, "logs": logs, "assertions": assertions, "cancelled": cancelled, "error": traceback.format_exc(), "modifiedVariables": _serialize(modified_variables), "removedVariables": removed_variables, "cookieOps": cookie_ops}

    print(json.dumps(result))
    sys.exit(0 if result.get("success") else 1)

main()
`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Pre-load env vars and variables from the renderer IPC bridge. */
async function preloadEnvAndVariables(): Promise<{
  envVars: Record<string, string>;
  variables: Record<string, any>;
}> {
  let envVars: Record<string, string> = {};
  let variables: Record<string, any> = {};

  try {
    const envLoad = await (window as any).electron?.env?.load?.();
    const activeEnvPath = envLoad?.activeEnv;
    const allEnvData = envLoad?.data;
    if (activeEnvPath && allEnvData && typeof allEnvData === 'object') {
      const activeEnv = allEnvData[activeEnvPath];
      if (activeEnv && typeof activeEnv === 'object') envVars = activeEnv;
    }
  } catch { /* env unavailable */ }

  try {
    const readResult = await (window as any).electron?.variables?.read?.();
    if (readResult && typeof readResult === 'object') {
      variables = readResult;
    } else {
      const state = await (window as any).electron?.state?.get();
      const projectPath = state?.activeDirectory || '';
      const fileContent = await (window as any).electron?.files?.read(
        projectPath + '/.voiden/.process.env.json'
      );
      if (fileContent) Object.assign(variables, JSON.parse(fileContent));
    }
  } catch { /* variables unavailable */ }

  return { envVars, variables };
}

/** Escape a value for single-quoted bash strings. */
function shSingleQuote(val: string): string {
  return "'" + String(val).replace(/'/g, "'\\''") + "'";
}

/**
 * Build the complete bash wrapper script that exposes the voiden_* shell API.
 * This runs in TypeScript so template literals work freely.
 */
export function buildBashScript(params: {
  request: any;
  response: any;
  envVars: Record<string, string>;
  variables: Record<string, any>;
  logFile: string;
  varFile: string;
  assertFile: string;
  cancelFile: string;
  reqFile: string;
  respFile: string;
  userScriptFile: string;
  cookies?: ScriptCookie[];
  cookieFile?: string;
  /** The current data row, read as voiden.iteration.* */
  iteration?: VdIteration;
}): string {
  const { cookies = [], cookieFile = '/dev/null', request, response, envVars, variables, logFile, varFile, assertFile, cancelFile, reqFile, respFile, userScriptFile } = params;

  const iterationLines = params.iteration
    ? [
        `export VOIDEN_ITERATION_INDEX=${shSingleQuote(String(params.iteration.index))}`,
        `export VOIDEN_ITERATION_TOTAL=${shSingleQuote(String(params.iteration.total))}`,
        `export VOIDEN_ITERATION_NAME=${shSingleQuote(params.iteration.name ?? '')}`,
        ...Object.entries(params.iteration.data).map(([k, v]) => `_VD_ITER_${iterationColumnKey(k)}=${shSingleQuote(String(v))}`),
      ].join('\n')
    : '# (not a data run)';

  const envLines = Object.entries(envVars)
    .map(([k, v]) => `_VD_ENV_${k.replace(/[^A-Za-z0-9_]/g, '_')}=${shSingleQuote(String(v))}`)
    .join('\n') || '# (no env vars)';

  const varLines = Object.entries(variables)
    .map(([k, v]) => `_VD_VAR_${k.replace(/[^A-Za-z0-9_]/g, '_')}=${shSingleQuote(String(v))}`)
    .join('\n') || '# (no variables)';

  const has = !!response;
  const q = shSingleQuote;

  // Shell has no objects, so each cookie becomes variables:
  //   _VD_COOKIE_<name>              the cookie sent to the request's URL
  //   _VD_FROM_<name>                the domain that cookie belongs to
  //   _VD_DCOOKIE_<length>_<domain>_<name>  every cookie, looked up by domain
  // The domain's length is there because both parts may contain underscores.
  // Longest path comes first, so the first assignment of a name wins.
  const word = (text: string) => text.replace(/[^A-Za-z0-9_]/g, '_');
  const assigned = new Map<string, string>();
  const assign = (variable: string, value: string) => {
    if (!assigned.has(variable)) assigned.set(variable, `${variable}=${q(value)}`);
  };
  for (const c of cookies) {
    const domain = word(c.domain.toLowerCase());
    assign(`_VD_DCOOKIE_${domain.length}_${domain}_${word(c.name)}`, c.value);
    if (c.matches) {
      assign(`_VD_COOKIE_${word(c.name)}`, c.value);
      assign(`_VD_FROM_${word(c.name)}`, domain);
    }
  }
  const cookieLines = [...assigned.values()].join('\n') || '# (no cookies)';

  return [
    '#!/bin/bash',
    'set +e',
    `_VD_LOG_FILE=${q(logFile)}`,
    `_VD_VARSFILE=${q(varFile)}`,
    `_VD_ASSERT_FILE=${q(assertFile)}`,
    `_VD_CANCEL_FILE=${q(cancelFile)}`,
    `_VD_REQUEST_FILE=${q(reqFile)}`,
    `_VD_RESPONSE_FILE=${q(respFile)}`,
    `_VD_USERSCRIPT_FILE=${q(userScriptFile)}`,
    'touch "$_VD_LOG_FILE" "$_VD_VARSFILE" "$_VD_ASSERT_FILE" "$_VD_REQUEST_FILE" "$_VD_RESPONSE_FILE"',
    '_vd_b64() { printf "%s" "$1" | base64 | tr -d "\\n"; }',
    'voiden_log() {',
    '  local _level="log"',
    '  case "$1" in log|info|debug|warn|warning|error) _level="$1"; shift;; esac',
    '  [ "$_level" = "warning" ] && _level="warn"',
    '  printf "%s\\t%s\\n" "$(_vd_b64 "$_level")" "$(_vd_b64 "$*")" >> "$_VD_LOG_FILE"',
    '}',
    'voiden_env_get() { local _k="_VD_ENV_${1//[^A-Za-z0-9_]/_}"; printf "%s" "${!_k}"; }',
    'voiden_variables_get() { local _k="_VD_VAR_${1//[^A-Za-z0-9_]/_}"; printf "%s" "${!_k}"; }',
    'voiden_variables_set() {',
    '  local _key="$1" _val="$2"',
    '  local _k="_VD_VAR_${_key//[^A-Za-z0-9_]/_}"',
    '  export "${_k}=${_val}"',
    '  printf "%s\\t%s\\t\\n" "$(_vd_b64 "$_key")" "$(_vd_b64 "$_val")" >> "$_VD_VARSFILE"',
    '}',
    'voiden_variables_unset() {',
    '  unset "_VD_VAR_${1//[^A-Za-z0-9_]/_}"',
    '  printf "%s\\t\\t%s\\n" "$(_vd_b64 "$1")" "$(_vd_b64 unset)" >> "$_VD_VARSFILE"',
    '}',
    'voiden_variables_clear() {',
    '  local _v',
    '  for _v in ${!_VD_VAR_@}; do unset "$_v"; done',
    '  printf "%s\\t\\t%s\\n" "$(_vd_b64 -)" "$(_vd_b64 clear)" >> "$_VD_VARSFILE"',
    '}',
    'voiden_cancel() { touch "$_VD_CANCEL_FILE"; }',
    `_VD_OPS_FILE=${q(cookieFile)}`,
    '_vd_cookie_op() { printf "%s\\t%s\\t%s\\t%s\\n" "$(_vd_b64 "$1")" "$(_vd_b64 "$2")" "$(_vd_b64 "$3")" "$(_vd_b64 "$4")" >> "$_VD_OPS_FILE"; }',
    '_vd_word() { printf "%s" "${1//[^A-Za-z0-9_]/_}"; }',
    '_vd_domain() { local _d; _d=$(printf "%s" "${1#.}" | tr "A-Z" "a-z"); _vd_word "$_d"; }',
    '_vd_dkey() { local _d; _d=$(_vd_domain "$1"); printf "%s" "_VD_DCOOKIE_${#_d}_${_d}_$(_vd_word "$2")"; }',
    'voiden_cookies_get() {',
    '  local _k="_VD_COOKIE_$(_vd_word "$1")"',
    '  [ -n "${2:-}" ] && _k=$(_vd_dkey "$2" "$1")',
    '  printf "%s" "${!_k:-}"',
    '}',
    'voiden_cookies_set() {',
    '  if [ -n "${3:-}" ]; then export "$(_vd_dkey "$3" "$1")=$2"; else export "_VD_COOKIE_$(_vd_word "$1")=$2"; fi',
    '  _vd_cookie_op set "$1" "$2" "${3:-}"',
    '}',
    'voiden_cookies_clear() {',
    '  local _n="" _d="" _v _from _rest _len',
    '  [ -n "${1:-}" ] && _n=$(_vd_word "$1")',
    '  [ -n "${2:-}" ] && _d=$(_vd_domain "$2")',
    '  for _v in ${!_VD_DCOOKIE_@}; do',
    '    _rest="${_v#_VD_DCOOKIE_}"; _len="${_rest%%_*}"; _rest="${_rest#*_}"',
    '    [ -n "$_n" ] && [ "${_rest:$((_len + 1))}" != "$_n" ] && continue',
    '    [ -n "$_d" ] && [ "${_rest:0:$_len}" != "$_d" ] && continue',
    '    unset "$_v"',
    '  done',
    '  for _v in ${!_VD_COOKIE_@}; do',
    '    [ -n "$_n" ] && [ "$_v" != "_VD_COOKIE_$_n" ] && continue',
    '    _from="_VD_FROM_${_v#_VD_COOKIE_}"',
    '    [ -n "$_d" ] && [ "${!_from:-}" != "$_d" ] && continue',
    '    unset "$_v"',
    '  done',
    '  _vd_cookie_op clear "${1:-}" "" "${2:-}"',
    '}',
    '',
    '# voiden.* dot-notation aliases (same API as JS / Python)',
    'voiden.log() { voiden_log "$@"; }',
    'voiden.env.get() { voiden_env_get "$@"; }',
    'voiden.iteration.index() { printf "%s" "$VOIDEN_ITERATION_INDEX"; }',
    'voiden.iteration.total() { printf "%s" "$VOIDEN_ITERATION_TOTAL"; }',
    'voiden.iteration.name()  { printf "%s" "$VOIDEN_ITERATION_NAME"; }',
    'voiden.iteration.get()   { local _h _k; _h="$(printf "%s" "$1" | od -An -v -tx1 | tr -d " \\n")"; _k="_VD_ITER_${_h}"; printf "%s" "${!_k}"; }',
    'voiden.variables.get() { voiden_variables_get "$@"; }',
    'voiden.variables.set() { voiden_variables_set "$@"; }',
    'voiden.variables.unset() { voiden_variables_unset "$@"; }',
    'voiden.variables.clear() { voiden_variables_clear; }',
    'voiden.cookies.get() { voiden_cookies_get "$@"; }',
    'voiden.cookies.set() { voiden_cookies_set "$@"; }',
    'voiden.cookies.clear() { voiden_cookies_clear "$@"; }',
    'voiden.assert() { voiden_assert "$@"; }',
    'voiden.cancel() { voiden_cancel; }',
    '# request getters / setters',
    '# Supports both call styles:',
    '#   voiden.request.url "https://new.com"   (bash style)',
    '#   voiden.request.url = "https://new.com" (JS-like style — = is treated as separator)',
    '_vd_val() { [ "$1" = "=" ] && printf "%s" "$2" || printf "%s" "$1"; }',
    'voiden.request.url()         { [ $# -gt 0 ] && export VOIDEN_REQUEST_URL="$(_vd_val "$@")"          || printf "%s" "$VOIDEN_REQUEST_URL"; }',
    'voiden.request.method()      { [ $# -gt 0 ] && export VOIDEN_REQUEST_METHOD="$(_vd_val "$@")"       || printf "%s" "$VOIDEN_REQUEST_METHOD"; }',
    'voiden.request.body()        { [ $# -gt 0 ] && export VOIDEN_REQUEST_BODY="$(_vd_val "$@")"         || printf "%s" "$VOIDEN_REQUEST_BODY"; }',
    '# shared entry builder — stores result in $_VD_KV_ENTRY',
    '_vd_build_kv_entry() {',
    '  local _Q=\'"\' _k _v',
    '  _k="${1//$_Q/\\\\$_Q}"',
    '  _v="${2//$_Q/\\\\$_Q}"',
    '  printf -v _VD_KV_ENTRY \'{"key":"%s","value":"%s","enabled":true}\' "$_k" "$_v"',
    '}',
    '# _vd_set_kv: replace the array with a single entry',
    '_vd_set_kv() {',
    '  local _var="$1"',
    '  _vd_build_kv_entry "$2" "$3"',
    '  printf -v "$_var" \'[%s]\' "$_VD_KV_ENTRY"',
    '  export "$_var"',
    '}',
    '# _vd_push_kv: append an entry to the existing array',
    '_vd_push_kv() {',
    '  local _var="$1" _cur',
    '  _vd_build_kv_entry "$2" "$3"',
    '  _cur="${!_var}"',
    '  if [ -z "$_cur" ] || [ "$_cur" = "[]" ]; then',
    '    printf -v "$_var" \'[%s]\' "$_VD_KV_ENTRY"',
    '  else',
    '    printf -v "$_var" \'%s,%s]\' "${_cur%]}" "$_VD_KV_ENTRY"',
    '  fi',
    '  export "$_var"',
    '}',
    '# collection setters: 2 args = set as single {key,value}; 1 arg = raw JSON; 0 args = getter',
    'voiden.request.headers()     { if [ $# -ge 2 ]; then _VD_HDR_OPS=""; _vd_set_kv VOIDEN_REQUEST_HEADERS "$1" "$2"; elif [ $# -gt 0 ]; then _VD_HDR_OPS=""; export VOIDEN_REQUEST_HEADERS="$(_vd_val "$@")"; else printf "%s" "$VOIDEN_REQUEST_HEADERS"; fi; }',
    'voiden.request.queryParams() { if [ $# -ge 2 ]; then _vd_set_kv VOIDEN_REQUEST_QUERY_PARAMS "$1" "$2"; elif [ $# -gt 0 ]; then export VOIDEN_REQUEST_QUERY_PARAMS="$(_vd_val "$@")"; else printf "%s" "$VOIDEN_REQUEST_QUERY_PARAMS"; fi; }',
    'voiden.request.pathParams()  { if [ $# -ge 2 ]; then _vd_set_kv VOIDEN_REQUEST_PATH_PARAMS "$1" "$2"; elif [ $# -gt 0 ]; then export VOIDEN_REQUEST_PATH_PARAMS="$(_vd_val "$@")"; else printf "%s" "$VOIDEN_REQUEST_PATH_PARAMS"; fi; }',
    'voiden.request.headers.push()     { _vd_push_kv VOIDEN_REQUEST_HEADERS "$1" "$2"; }',
    '# headers.remove: each call records the name and a snapshot of the header list. The host',
    '# replays them after the script ends, so a header pushed after a remove is kept.',
    '_VD_HDR_OPS=""',
    '_VD_HDR_GONE=""',
    'voiden.request.headers.remove() { _VD_HDR_OPS="${_VD_HDR_OPS}$(_vd_b64 "$1"):$(_vd_b64 "$VOIDEN_REQUEST_HEADERS"),"; _VD_HDR_GONE="${_VD_HDR_GONE}$(_vd_b64 "$1"),"; }',
    'voiden.request.queryParams.push() { _vd_push_kv VOIDEN_REQUEST_QUERY_PARAMS "$1" "$2"; }',
    'voiden.request.pathParams.push()  { _vd_push_kv VOIDEN_REQUEST_PATH_PARAMS "$1" "$2"; }',
    '# response getters and writable setters (status, statusText, body)',
    'voiden.response.status()     { [ $# -gt 0 ] && export VOIDEN_RESPONSE_STATUS="$(_vd_val "$@")"      || printf "%s" "$VOIDEN_RESPONSE_STATUS"; }',
    'voiden.response.statusText() { [ $# -gt 0 ] && export VOIDEN_RESPONSE_STATUS_TEXT="$(_vd_val "$@")" || printf "%s" "$VOIDEN_RESPONSE_STATUS_TEXT"; }',
    'voiden.response.body()       { [ $# -gt 0 ] && export VOIDEN_RESPONSE_BODY="$(_vd_val "$@")"        || printf "%s" "$VOIDEN_RESPONSE_BODY"; }',
    '# response read-only fields',
    'voiden.response.headers()    { printf "%s" "$VOIDEN_RESPONSE_HEADERS"; }',
    'voiden.response.time()       { printf "%s" "$VOIDEN_RESPONSE_TIME"; }',
    'voiden.response.size()       { printf "%s" "$VOIDEN_RESPONSE_SIZE"; }',
    '',
    'voiden_assert() {',
    '  local _actual="$1" _op="$2" _expected="$3" _msg="${4:-}" _passed="false"',
    '  case "$_op" in',
    '    "=="|eq|equal)           [ "$_actual" = "$_expected" ] && _passed="true" ;;',
    '    "===")                   [ "$_actual" = "$_expected" ] && _passed="true" ;;',
    '    "!="|neq|notequal)       [ "$_actual" != "$_expected" ] && _passed="true" ;;',
    '    "!==")                   [ "$_actual" != "$_expected" ] && _passed="true" ;;',
    '    contains|includes)       case "$_actual" in *"$_expected"*) _passed="true";; esac ;;',
    '    matches|regex)           printf "%s" "$_actual" | grep -qE "$_expected" 2>/dev/null && _passed="true"; true ;;',
    '    truthy)                  [ -n "$_actual" ] && _passed="true" ;;',
    '    falsy)                   [ -z "$_actual" ] && _passed="true" ;;',
    '    ">"|greater|greaterthan) (( _actual > _expected )) 2>/dev/null && _passed="true"; true ;;',
    '    ">="|gte)                (( _actual >= _expected )) 2>/dev/null && _passed="true"; true ;;',
    '    "<"|less|lessthan)       (( _actual < _expected )) 2>/dev/null && _passed="true"; true ;;',
    '    "<="|lte)                (( _actual <= _expected )) 2>/dev/null && _passed="true"; true ;;',
    '  esac',
    '  printf "%s\\t%s\\t%s\\t%s\\t%s\\n" "$(_vd_b64 "$_passed")" "$(_vd_b64 "$_actual")" "$(_vd_b64 "$_op")" "$(_vd_b64 "$_expected")" "$(_vd_b64 "$_msg")" >> "$_VD_ASSERT_FILE"',
    '}',
    '',
    '# The current data row (data-driven runs)',
    iterationLines,
    '',
    '# Pre-loaded env vars',
    envLines,
    '',
    '# Pre-loaded variables',
    varLines,
    '',
    '# Cookies for the request URL',
    cookieLines,
    '',
    `export VOIDEN_REQUEST_URL=${q(request?.url ?? '')}`,
    `export VOIDEN_REQUEST_METHOD=${q(request?.method ?? 'GET')}`,
    `export VOIDEN_REQUEST_BODY=${q(request?.body != null ? (typeof request.body === 'object' ? JSON.stringify(request.body) : String(request.body)) : '')}`,
    `export VOIDEN_REQUEST_HEADERS=${q(JSON.stringify(request?.headers ?? []))}`,
    `export VOIDEN_REQUEST_QUERY_PARAMS=${q(JSON.stringify(request?.queryParams ?? []))}`,
    `export VOIDEN_REQUEST_PATH_PARAMS=${q(JSON.stringify(request?.pathParams ?? []))}`,
    `export VOIDEN_RESPONSE_STATUS=${q(has ? String(response?.status ?? '') : '')}`,
    `export VOIDEN_RESPONSE_STATUS_TEXT=${q(has ? String(response?.statusText ?? '') : '')}`,
    `export VOIDEN_RESPONSE_BODY=${q(has && response?.body != null ? (typeof response.body === 'object' ? JSON.stringify(response.body) : String(response.body)) : '')}`,
    `export VOIDEN_RESPONSE_HEADERS=${q(has ? JSON.stringify(response?.headers ?? {}) : '{}')}`,
    `export VOIDEN_RESPONSE_TIME=${q(has ? String(response?.time ?? 0) : '0')}`,
    `export VOIDEN_RESPONSE_SIZE=${q(has ? String(response?.size ?? 0) : '0')}`,
    '',
    '# --- User Script (sourced from separate file; errors are caught) ---',
    '. "$_VD_USERSCRIPT_FILE" || true',
    '# --- End User Script ---',
    '',
    'printf "%s\\t%s\\n" "$(_vd_b64 "url")"         "$(_vd_b64 "$VOIDEN_REQUEST_URL")"          >> "$_VD_REQUEST_FILE"',
    'printf "%s\\t%s\\n" "$(_vd_b64 "method")"      "$(_vd_b64 "$VOIDEN_REQUEST_METHOD")"       >> "$_VD_REQUEST_FILE"',
    'printf "%s\\t%s\\n" "$(_vd_b64 "body")"        "$(_vd_b64 "$VOIDEN_REQUEST_BODY")"         >> "$_VD_REQUEST_FILE"',
    'printf "%s\\t%s\\n" "$(_vd_b64 "headers")"     "$(_vd_b64 "$VOIDEN_REQUEST_HEADERS")"      >> "$_VD_REQUEST_FILE"',
    'printf "%s\\t%s\\n" "$(_vd_b64 "headersRemove")" "$(_vd_b64 "$_VD_HDR_OPS")"          >> "$_VD_REQUEST_FILE"',
    'printf "%s\\t%s\\n" "$(_vd_b64 "headersGone")"   "$(_vd_b64 "$_VD_HDR_GONE")"         >> "$_VD_REQUEST_FILE"',
    'printf "%s\\t%s\\n" "$(_vd_b64 "queryParams")" "$(_vd_b64 "$VOIDEN_REQUEST_QUERY_PARAMS")" >> "$_VD_REQUEST_FILE"',
    'printf "%s\\t%s\\n" "$(_vd_b64 "pathParams")"  "$(_vd_b64 "$VOIDEN_REQUEST_PATH_PARAMS")"  >> "$_VD_REQUEST_FILE"',
    '# Write modified response fields (only when a response exists)',
    `[ -n ${q(has ? '1' : '')} ] && {`,
    'printf "%s\\t%s\\n" "$(_vd_b64 "status")"     "$(_vd_b64 "$VOIDEN_RESPONSE_STATUS")"      >> "$_VD_RESPONSE_FILE"',
    'printf "%s\\t%s\\n" "$(_vd_b64 "statusText")" "$(_vd_b64 "$VOIDEN_RESPONSE_STATUS_TEXT")" >> "$_VD_RESPONSE_FILE"',
    'printf "%s\\t%s\\n" "$(_vd_b64 "body")"       "$(_vd_b64 "$VOIDEN_RESPONSE_BODY")"        >> "$_VD_RESPONSE_FILE"',
    '}',
    'true',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// In-process JS fallback
// ---------------------------------------------------------------------------
async function executeScriptInProcess(scriptBody: string, vdApi: VdApi): Promise<ScriptExecutionResult> {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const logs: ScriptLog[] = [];
  const assertions: Array<{ passed: boolean; message: string; condition?: string; actualValue?: any; operator?: string; expectedValue?: any; reason?: string }> = [];
  let cancelled = false;

  const { envVars, variables: variablesData } = await preloadEnvAndVariables();
  const modifiedVariables: Record<string, any> = {};
  const removedVariables: string[] = [];
  const pendingCallbacks = new Set<Promise<any>>();
  const cookieOps: ScriptCookieOp[] = [];

  const normalizeLevel = (value: any): ScriptLog['level'] | null => {
    if (typeof value !== 'string') return null;
    const lowered = value.toLowerCase();
    if (lowered === 'warning') return 'warn';
    if (['log', 'info', 'debug', 'warn', 'error'].includes(lowered)) return lowered as ScriptLog['level'];
    return null;
  };
  const pushLog = (level: ScriptLog['level'], args: any[]) => logs.push({ level, args });
  const toConditionText = (value: any): string => {
    if (typeof value === 'string') return JSON.stringify(value);
    try { return JSON.stringify(value); } catch { return String(value); }
  };
  const normalizeOperator = (op: any): string | null => {
    if (typeof op !== 'string') return null;
    const key = op.trim().toLowerCase().replace(/\s+/g, '');
    const map: Record<string, string> = { '==':'==','===':'===',eq:'==',equal:'==','!=':'!=','!==':'!==',neq:'!=',notequal:'!=',greater:'>',greaterthan:'>',gte:'>=',less:'<',lessthan:'<',lte:'<=','>':'>','>=':'>=','<':'<','<=':'<=',contains:'contains',includes:'contains',matches:'matches',regex:'matches',truthy:'truthy',falsy:'falsy' };
    return map[key] || null;
  };
  const evaluateAssertion = (actual: any, operator: string, expected: any): boolean => {
    try {
      switch (operator) {
        case '==': return actual == expected;
        case '===': return actual === expected;
        case '!=': return actual != expected;
        case '!==': return actual !== expected;
        case '>': return actual > expected;
        case '>=': return actual >= expected;
        case '<': return actual < expected;
        case '<=': return actual <= expected;
        case 'contains':
          if (typeof actual === 'string') return actual.includes(String(expected));
          if (Array.isArray(actual)) return actual.includes(expected);
          return false;
        case 'matches': return new RegExp(String(expected)).test(String(actual));
        case 'truthy': return Boolean(actual);
        case 'falsy': return !actual;
        default: return Boolean(actual);
      }
    } catch { return false; }
  };

  const voiden: VdApi = {
    request: vdApi.request,
    response: vdApi.response,
    env: { get: (key: string) => envVars[key] } as any,
    cookies: createCookiesApi((vdApi as any).cookieView ?? [], cookieOps),
    variables: {
      get: (key: string) => variablesData[key],
      set: (key: string, value: any) => {
        variablesData[key] = value; modifiedVariables[key] = value;
        const i = removedVariables.indexOf(String(key)); if (i >= 0) removedVariables.splice(i, 1);
      },
      unset: (key: string) => {
        if (key === undefined || key === null) throw new TypeError('voiden.variables.unset(name) needs a variable name');
        key = String(key);
        delete variablesData[key]; delete modifiedVariables[key];
        if (!removedVariables.includes(key)) removedVariables.push(key);
      },
      clear: () => { for (const k of Object.keys(variablesData)) voiden.variables.unset(k); },
    } as any,
    log: (levelOrMessage: any, ...args: any[]) => {
      const normalized = normalizeLevel(levelOrMessage);
      if (normalized) { pushLog(normalized, args); return; }
      pushLog('log', [levelOrMessage, ...args]);
    },
    assert: (actual: any, operator: string, expected: any, message?: string) => {
      const rawOperator = String(operator);
      const normalizedOperator = normalizeOperator(operator);
      if (!normalizedOperator) {
        assertions.push({ passed: false, message: message ? String(message) : '', reason: `Unsupported operator: ${rawOperator}`, condition: `${toConditionText(actual)} ${rawOperator} ${toConditionText(expected)}`, actualValue: actual, operator: rawOperator, expectedValue: expected });
        return;
      }
      assertions.push({ passed: evaluateAssertion(actual, normalizedOperator, expected), message: message ? String(message) : '', condition: `${toConditionText(actual)} ${normalizedOperator} ${toConditionText(expected)}`, actualValue: actual, operator: normalizedOperator, expectedValue: expected });
    },
    cancel: () => { cancelled = true; },
    sendRequest: (req: string | VdSendRequestOptions, cb?: VdSendRequestCallback): Promise<VdResponse> => {
      const sendWithVars = (vdApi.sendRequest as any)?.__sendWithVars;
      let promise: Promise<VdResponse>;
      if (typeof sendWithVars === 'function') {
        promise = sendWithVars(req, { ...modifiedVariables, ...Object.fromEntries(removedVariables.map((k) => [k, null])) });
      } else if (typeof vdApi.sendRequest === 'function') {
        promise = vdApi.sendRequest(req);
      } else {
        promise = Promise.reject(new Error('voiden.sendRequest() is not available in this execution environment.'));
      }

      if (typeof cb === 'function') {
        const tracked = promise.then(
          async (res) => {
            await cb(null, res);
            return res;
          },
          async (err: any) => {
            const errorObj = err instanceof Error ? err : new Error(String(err || 'Request failed'));
            await cb(errorObj, undefined);
            return undefined as unknown as VdResponse;
          },
        );
        pendingCallbacks.add(tracked);
        const cleanup = () => pendingCallbacks.delete(tracked);
        tracked.then(cleanup, cleanup);
        return tracked;
      }

      return promise;
    },
  };

  try {
    const scriptFn = new AsyncFunction('voiden', 'vd', scriptBody);
    await scriptFn(voiden, voiden);
    while (pendingCallbacks.size > 0) {
      await Promise.all(Array.from(pendingCallbacks));
    }
    await persistVariableChanges(vdApi, modifiedVariables, removedVariables);
    return { success: true, logs, assertions, cancelled, exitCode: 0, modifiedRequest: voiden.request, modifiedResponse: voiden.response, cookieOps };
  } catch (error: any) {
    return { success: false, logs, assertions, error: String(error?.stack || error?.message || error), cancelled, exitCode: 1, modifiedResponse: voiden.response, cookieOps };
  }
}

// ---------------------------------------------------------------------------
// Python execution
// ---------------------------------------------------------------------------
async function executePythonScript(scriptBody: string, vdApi: VdApi): Promise<ScriptExecutionResult> {
  const { envVars, variables } = await preloadEnvAndVariables();

  try {
    const result = await (window as any).electron?.ipc?.invoke(
      'ext:voiden-scripting:script:executePython',
      { scriptBody, pythonWrapper: pythonWrapperSource,
        request: vdApi.request, response: vdApi.response, envVars, variables, cookies: (vdApi as any).cookieView ?? [] },
    );

    if (!result) return { success: false, logs: [], error: 'Python execution bridge unavailable', cancelled: false, exitCode: -1 };
    if (result.error) return { success: false, logs: result.logs || [], assertions: result.assertions || [], error: `Python execution failed: ${result.error}`, cancelled: result.cancelled || false, exitCode: result.exitCode ?? 1 };

    if (hasVarChanges(result.modifiedVariables, result.removedVariables)) {
      await persistVariableChanges(vdApi, result.modifiedVariables, result.removedVariables);
    }
    return { success: Boolean(result.success), logs: result.logs || [], assertions: result.assertions || [], error: result.success === false ? 'Python execution failed' : result.error, cancelled: result.cancelled || false, exitCode: result.exitCode ?? (result.success ? 0 : 1), modifiedRequest: result.modifiedRequest, modifiedResponse: result.modifiedResponse, cookieOps: result.cookieOps };
  } catch (error: any) {
    return { success: false, logs: [], error: `Python execution failed: ${error.message || String(error)}`, cancelled: false, exitCode: -1 };
  }
}

// ---------------------------------------------------------------------------
// Node.js execution  →  ext:voiden-scripting:script:executeNode
// ---------------------------------------------------------------------------
async function executeNodeScript(
  scriptBody: string,
  vdApi: VdApi,
  options?: ExecuteScriptOptions,
): Promise<ScriptExecutionResult> {
  const { envVars, variables } = await preloadEnvAndVariables();

  try {
    const result = await (window as any).electron?.ipc?.invoke(
      'ext:voiden-scripting:script:executeNode',
      {
        scriptBody,
        nodeHostWrapper: nodeHostWrapperSource,
        workerSource,
        request: vdApi.request,
        response: vdApi.response,
        envVars,
        variables,
        requestFilePath: options?.requestFilePath,
        cookieJar: options?.cookieJar,
        scriptTimeoutMs: options?.timeoutMs,
        maxTimeoutMs: options?.maxTimeoutMs,
        cookies: (vdApi as any).cookieView ?? [],
      },
    );

    if (!result) return { success: false, logs: [], error: 'Node.js execution bridge unavailable', cancelled: false, exitCode: -1 };
    if (result.error) return { success: false, logs: result.logs || [], assertions: result.assertions || [], error: `Script execution failed: ${result.error}`, cancelled: result.cancelled || false, exitCode: result.exitCode ?? 1 };

    if (hasVarChanges(result.modifiedVariables, result.removedVariables)) {
      await persistVariableChanges(vdApi, result.modifiedVariables, result.removedVariables);
    }
    return { success: Boolean(result.success), logs: result.logs || [], assertions: result.assertions || [], error: result.success === false ? 'Script execution failed' : result.error, cancelled: result.cancelled || false, exitCode: result.exitCode ?? (result.success ? 0 : 1), modifiedRequest: result.modifiedRequest, modifiedResponse: result.modifiedResponse, cookieOps: result.cookieOps };
  } catch (error: any) {
    return { success: false, logs: [], error: `Script execution failed: ${error.message || String(error)}`, cancelled: false, exitCode: -1 };
  }
}

// ---------------------------------------------------------------------------
// Shell execution  →  ext:voiden-scripting:script:executeShell
// Builds the bash script here (template literals work freely in TS), then
// sends it to the dedicated main-process shell runner via plugin IPC.
// ---------------------------------------------------------------------------
async function executeShellScript(scriptBody: string, vdApi: VdApi): Promise<ScriptExecutionResult> {
  const { envVars, variables } = await preloadEnvAndVariables();

  // Placeholder paths are replaced by the main-process runner with real tmpDir paths.
  // scriptBody is passed separately so the main-process writes it to its own file
  // and sources it — this way bash syntax errors in user code don't abort the wrapper.
  const bashScript = buildBashScript({
    request: vdApi.request,
    response: vdApi.response,
    envVars,
    variables,
    logFile: '__VD_LOG__',
    varFile: '__VD_VAR__',
    assertFile: '__VD_ASSERT__',
    cancelFile: '__VD_CANCEL__',
    reqFile: '__VD_REQUEST__',
    respFile: '__VD_RESPONSE__',
    userScriptFile: '__VD_USERSCRIPT__',
    cookies: (vdApi as any).cookieView ?? [],
    cookieFile: '__VD_COOKIE__',
  });

  try {
    const result = await (window as any).electron?.ipc?.invoke(
      'ext:voiden-scripting:script:executeShell',
      { bashScript, scriptBody, variableKeys: Object.keys(variables) },
    );

    if (!result) return { success: false, logs: [], error: 'Shell execution bridge unavailable', cancelled: false, exitCode: -1 };
    if (result.error) return { success: false, logs: result.logs || [], assertions: result.assertions || [], error: result.error, cancelled: result.cancelled || false, exitCode: result.exitCode ?? 1 };

    if (hasVarChanges(result.modifiedVariables, result.removedVariables)) {
      await persistVariableChanges(vdApi, result.modifiedVariables, result.removedVariables);
    }
    return { success: Boolean(result.success), logs: result.logs || [], assertions: result.assertions || [], error: result.success === false ? 'Shell execution failed' : result.error, cancelled: result.cancelled || false, exitCode: result.exitCode ?? (result.success ? 0 : 1), modifiedRequest: result.modifiedRequest, modifiedResponse: result.modifiedResponse, cookieOps: result.cookieOps };
  } catch (error: any) {
    return { success: false, logs: [], error: `Shell execution failed: ${error.message || String(error)}`, cancelled: false, exitCode: -1 };
  }
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------
/**
 * Execute a script string with the voiden API available as `voiden` / `vd`.
 * JavaScript: ext:voiden-scripting:script:executeNode (Worker/in-process fallback if unavailable).
 * Python: ext:voiden-scripting:script:executePython
 * Shell: ext:voiden-scripting:script:executeShell (dedicated bash runner, no intermediate Node)
 *
 * All languages pre-load env vars and variables — no await needed inside scripts.
 *
 * @param scriptBody User script source code.
 * @param vdApi Pre-populated Voiden scripting API surface.
 * @param language Script language (`'javascript' | 'python' | 'shell'`).
 * @param options Optional execution configuration (request file path, timeouts).
 * @returns Script execution outcome including logs, assertions, cancelled flag, and mutations.
 * @example
 * const result = await executeScript(body, vdApi, 'javascript', { requestFilePath });
 */
export async function executeScript(
  scriptBody: string,
  vdApi: VdApi,
  language: ScriptLanguage = 'javascript',
  options?: ExecuteScriptOptions,
): Promise<ScriptExecutionResult> {
  const jar = (window as any).electron?.cookies;
  let url = '';
  let cookieView: ScriptCookie[] = [];
  try {
    const { envVars, variables } = await preloadEnvAndVariables();
    url = resolveCookieUrl((vdApi.request as any)?.url, envVars, variables);
    cookieView = prepareScriptCookies((await jar?.list?.()) ?? [], url);
  } catch { /* cookies unavailable */ }

  const result = await runScript(scriptBody, { ...vdApi, cookieView } as any, language, options);
  if (result.cookieOps?.length) {
    try {
      await jar?.apply?.(result.cookieOps, url);
    } catch (error: any) {
      result.logs = [...result.logs, { level: 'error', args: [`voiden.cookies: ${error?.message || error}`] }];
    }
  }
  return result;
}

async function runScript(
  scriptBody: string,
  vdApi: VdApi,
  language: ScriptLanguage,
  options?: ExecuteScriptOptions,
): Promise<ScriptExecutionResult> {
  if (language === 'python') return executePythonScript(scriptBody, vdApi);
  if (language === 'shell') return executeShellScript(scriptBody, vdApi);

  // JavaScript — try Node.js subprocess first (enables require/import)
  if ((window as any).electron?.ipc?.invoke) return executeNodeScript(scriptBody, vdApi, options);

  // Fallback: Web Worker (no require support)
  if (typeof Worker === 'undefined') return executeScriptInProcess(scriptBody, vdApi);

  const { envVars: envData, variables: variablesData } = await preloadEnvAndVariables();
  const logs: ScriptLog[] = [];
  const blob = new Blob([workerSource], { type: 'application/javascript' });
  const workerUrl = URL.createObjectURL(blob);
  const worker = new Worker(workerUrl);
  URL.revokeObjectURL(workerUrl);
  const scriptTimeoutMs = typeof options?.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : SCRIPT_TIMEOUT_MS;
  const maxTimeoutMs = typeof options?.maxTimeoutMs === 'number' && options.maxTimeoutMs > 0 ? options.maxTimeoutMs : SCRIPT_MAX_TIMEOUT_MS;

  return new Promise<ScriptExecutionResult>((resolve) => {
    let settled = false;
    let remainingMs = scriptTimeoutMs;
    let sliceStart = Date.now();
    let inFlight = 0;
    let scriptTimer: ReturnType<typeof setTimeout> | undefined;
    let hardCapTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: ScriptExecutionResult) => {
      if (settled) return;
      settled = true;
      if (scriptTimer) clearTimeout(scriptTimer);
      if (hardCapTimer) clearTimeout(hardCapTimer);
      worker.terminate();
      resolve(result);
    };

    const armScriptTimer = () => {
      if (settled || inFlight > 0) return;
      if (scriptTimer) clearTimeout(scriptTimer);
      sliceStart = Date.now();
      scriptTimer = setTimeout(() => {
        finish({ success: false, logs, error: `Script execution timed out after ${scriptTimeoutMs}ms`, cancelled: false, exitCode: -1 });
      }, remainingMs);
    };

    const pauseScriptTimer = () => {
      if (inFlight === 0) {
        if (scriptTimer) {
          clearTimeout(scriptTimer);
          scriptTimer = undefined;
        }
        remainingMs = Math.max(1, remainingMs - (Date.now() - sliceStart));
      }
      inFlight++;
    };

    const resumeScriptTimer = () => {
      inFlight = Math.max(0, inFlight - 1);
      if (inFlight === 0) armScriptTimer();
    };

    hardCapTimer = setTimeout(() => {
      finish({ success: false, logs, error: `Script execution exceeded maximum timeout of ${maxTimeoutMs}ms`, cancelled: false, exitCode: -1 });
    }, maxTimeoutMs);

    worker.onmessage = async (event: MessageEvent<WorkerToHostMessage>) => {
      const message = event.data;
      if (message.type === 'log') { logs.push({ level: 'log', args: message.args }); return; }
      if (message.type === 'sendRequest') {
        pauseScriptTimer();
        try {
          const sendWithVars = (vdApi.sendRequest as any)?.__sendWithVars;
          const response = typeof sendWithVars === 'function'
            ? await sendWithVars(message.request, message.modifiedVariables)
            : typeof vdApi.sendRequest === 'function'
              ? await vdApi.sendRequest(message.request)
              : await Promise.reject(new Error('voiden.sendRequest() is not available in this execution environment.'));
          if (!settled) {
            worker.postMessage({ type: 'sendRequestResult', id: message.id, ok: true, response });
          }
        } catch (err: any) {
          if (!settled) {
            worker.postMessage({ type: 'sendRequestResult', id: message.id, ok: false, error: err?.message || String(err || 'Request failed') });
          }
        } finally {
          resumeScriptTimer();
        }
        return;
      }
      if (message.type === 'done') {
        await persistVariableChanges(vdApi, (message as any).modifiedVariables, (message as any).removedVariables);
        finish({ success: message.success, logs: message.logs ?? logs, assertions: message.assertions || [], cancelled: message.cancelled, error: message.error, exitCode: message.success ? 0 : 1, modifiedRequest: message.modifiedRequest, modifiedResponse: message.modifiedResponse, cookieOps: (message as any).cookieOps });
      }
    };

    worker.onerror = (error) => {
      finish({ success: false, logs, error: error.message || 'Worker execution failed', cancelled: false, exitCode: -1 });
    };

    armScriptTimer();
    worker.postMessage({ type: 'start', script: scriptBody, request: vdApi.request, response: vdApi.response, envData, variablesData, cookies: (vdApi as any).cookieView ?? [] });
  });
}
