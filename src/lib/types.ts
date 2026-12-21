/**
 * Type definitions for the Voiden Scripting extension
 */

export type ScriptLanguage = "javascript" | "python" | "shell";

export type VdKeyValueCollection =
  | Record<string, string>
  | { key: string; value: string; enabled?: boolean }
  | Array<{ key: string; value: string; enabled?: boolean }>;

export interface VdRequest {
  url: string;
  method: string;
  headers: VdKeyValueCollection;
  body: any;
  queryParams: VdKeyValueCollection;
  pathParams: VdKeyValueCollection;
  /** Lower-case names removed with `headers.remove()`, so the sender also leaves out its own default for them. */
  removedHeaders?: string[];
}

/** HTTP response exposed to scripts as `voiden.response` or returned by `voiden.sendRequest()`. */
export interface VdResponse {
  /** True for 2xx HTTP status codes (`status >= 200 && status < 300`); populated on `voiden.sendRequest()` responses. */
  ok?: boolean;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  /** Parsed Set-Cookie headers, keyed by cookie name. Reliable alternative to headers["set-cookie"] for multi-cookie responses. */
  cookies: Record<string, { value: string; [key: string]: string | boolean }>;
  body: any;
  time: number;
  size: number;
}

/**
 * Request options accepted by `voiden.sendRequest()`.
 *
 * @example
 * const opts: VdSendRequestOptions = {
 *   url: '{{BASE_URL}}/oauth/token',
 *   method: 'POST',
 *   headers: { Authorization: 'Basic abc' },
 *   body: { grant_type: 'client_credentials' },
 *   timeout: 5000,
 * };
 */
export interface VdSendRequestOptions {
  /** Target URL (supports `{{ENV_VAR}}` and `{{process.VAR}}` interpolation). */
  url: string;
  /** HTTP method (defaults to `'GET'`). */
  method?: string;
  /** Request headers as an object map, single `{ key, value }`, or `{ key, value, enabled? }[]`. */
  headers?: VdKeyValueCollection;
  /** Query parameters appended to the URL. */
  queryParams?: VdKeyValueCollection;
  /** Path parameters substituted into `{param}` placeholders in the URL. */
  pathParams?: VdKeyValueCollection;
  /** Request body string or JSON-serializable object (auto-stringified with `application/json`). */
  body?: any;
  /** Explicit `Content-Type` header override. */
  contentType?: string;
  /** Per-request timeout in milliseconds (`0` disables timeout). Overrides settings default when provided. */
  timeout?: number;
  /** Whether HTTP 3xx redirects should be followed automatically. */
  followRedirects?: boolean;
  /** Optional `.voiden/certificates.yaml` profile name, `'auto'`, or `'none'`. */
  clientCertificate?: string;
  /** Per-request TLS certificate verification override (`true` disables verification). */
  disableTlsVerification?: boolean;
}

/** Optional Node-style error-first callback accepted as the second argument to `voiden.sendRequest()`. */
export type VdSendRequestCallback = (err: Error | null, res?: VdResponse) => void;

export interface VdVariables {
  get: (key: string) => Promise<any>;
  set: (key: string, value: any) => Promise<void>;
  /** Remove one variable. */
  unset: (key: string) => void | Promise<void>;
  /** Remove every variable. */
  clear: () => void | Promise<void>;
}

export interface VdEnv {
  get: (key: string) => Promise<any>;
}

export interface VdCookies {
  get: (name?: string, domain?: string) => any;
  set: (name: string, value: any, options?: Record<string, any>) => void;
  clear: (name?: string, domain?: string) => void;
}

/**
 * The data row a script runs for in a data-driven run (`voiden-runner run --data`, or a file's
 * `data` block), as `voiden.iteration`. Absent (`undefined`, `None`) when the run has no data.
 */
export interface VdIteration {
  /** The row's position, counting from 1. */
  index: number;
  /** How many rows the run has. */
  total: number;
  /** The row's label (its `name` or `__name__` column), when it has one. */
  name?: string;
  /** Column → value for this row, the same values `{{data.<column>}}` reads. Always strings. */
  data: Record<string, string>;
}

export interface VdApi {
  cookies?: VdCookies;
  request: VdRequest;
  response?: VdResponse;
  env: VdEnv;
  /** The current data row, in a data-driven run. `undefined` otherwise. */
  iteration?: VdIteration;
  variables: VdVariables;
  log: (levelOrMessage: any, ...args: any[]) => void;
  assert?: (actual: any, operator: string, expectedValue: any, message?: string) => void;
  cancel: () => void;
  /**
   * Send an HTTP/HTTPS sub-request from a pre-request or post-response script (JavaScript).
   * Honors the active environment, folder `.env`, runtime/in-flight variables, proxy settings,
   * TLS verification, client certificates, and configured timeouts.
   *
   * Resolves cleanly for HTTP 4xx/5xx responses (`res.ok === false`); rejects (or passes `err`
   * to `cb`) on network, DNS, TLS, timeout, certificate, or unresolved-variable errors.
   *
   * @param req Target URL string or request options object.
   * @param cb Optional error-first callback `(err, res) => void` (awaited before script exit).
   * @returns Promise resolving to the response object (matching `voiden.response` plus `ok`).
   * @example
   * const res = await voiden.sendRequest({
   *   url: '{{BASE_URL}}/auth/token',
   *   method: 'POST',
   *   body: { grant_type: 'client_credentials' },
   * });
   * if (res.ok) voiden.variables.set('ACCESS_TOKEN', res.body.access_token);
   */
  sendRequest: (req: string | VdSendRequestOptions, cb?: VdSendRequestCallback) => Promise<VdResponse>;
}

export interface ScriptAssertionResult {
  passed: boolean;
  message: string;
  condition?: string;
  actualValue?: any;
  operator?: string;
  expectedValue?: any;
  reason?: string;
}

export interface ScriptLog {
  level: 'info' | 'warn' | 'error' | 'log' | 'debug' | string;
  args: any[];
}

export interface ScriptExecutionResult {
  success: boolean;
  logs: ScriptLog[];
  error?: string;
  cancelled: boolean;
  exitCode?: number;
  assertions?: ScriptAssertionResult[];
  modifiedRequest?: VdRequest;
  modifiedResponse?: VdResponse;
  /** Variables mutated by the script via vd.variables.set() */
  modifiedVariables?: Record<string, any>;
  /** Variables the script removed via vd.variables.unset() / clear() */
  removedVariables?: string[];
  /** Changes made through voiden.cookies, for the host to apply */
  cookieOps?: import('./cookies').ScriptCookieOp[];
}
