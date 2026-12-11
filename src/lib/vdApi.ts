/**
 * Builds the `voiden` API object from pipeline state and applies mutations back.
 */

import { parseCookies } from "@voiden/sdk/shared";
import type { VdRequest, VdResponse, VdSendRequestCallback, VdSendRequestOptions } from "./types";
import { attachHeaderRemove } from "./headerOps";

type KeyValueItem = { key: string; value: string; enabled?: boolean };

function isSameJson(a: any, b: any): boolean {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function toEnabledRecord(input: any): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;

  // Preferred pipeline shape: [{ key, value, enabled? }]
  if (Array.isArray(input)) {
    input
      .filter((item: any) => item?.enabled !== false)
      .forEach((item: any) => {
        const key = String(item?.key ?? "").trim();
        if (!key) return;
        out[key] = String(item?.value ?? "");
      });
    return out;
  }

  // Fallback shape: { key: value }
  if (typeof input === "object") {
    Object.entries(input).forEach(([key, value]) => {
      const normalizedKey = String(key ?? "").trim();
      if (!normalizedKey) return;
      out[normalizedKey] = String(value ?? "");
    });
  }

  return out;
}

function normalizeToKeyValueArray(input: any): KeyValueItem[] {
  if (!input) return [];

  // Single item shape: { key, value, enabled? }
  if (
    typeof input === "object" &&
    !Array.isArray(input) &&
    Object.prototype.hasOwnProperty.call(input, "key") &&
    Object.prototype.hasOwnProperty.call(input, "value")
  ) {
    const item = input as any;
    const key = String(item.key ?? "").trim();
    if (!key) return [];
    return [
      {
        key,
        value: String(item.value ?? ""),
        enabled: item.enabled !== false,
      },
    ];
  }

  // Array shape: [{ key, value, enabled? }, ...] (supports push-based construction)
  if (Array.isArray(input)) {
    return input
      .filter((item: any) => item && typeof item === "object")
      .map((item: any) => ({
        key: String(item.key ?? "").trim(),
        value: String(item.value ?? ""),
        enabled: item.enabled !== false,
      }))
      .filter((item) => item.key.length > 0);
  }

  // Record/map shape: { Header: "value", ... }
  if (typeof input === "object") {
    return Object.entries(input)
      .map(([key, value]) => ({
        key: String(key ?? "").trim(),
        value: String(value ?? ""),
        enabled: true,
      }))
      .filter((item) => item.key.length > 0);
  }

  return [];
}

/**
 * Build VdRequest from pipeline's RestApiRequestState.
 * Exposes headers/query/path as arrays of { key, value } so scripts can use push/append flows.
 */
export function buildVdRequest(requestState: any): VdRequest {
  const headers = normalizeToKeyValueArray(requestState.headers);
  const queryParams = normalizeToKeyValueArray(requestState.queryParams);
  const pathParams = normalizeToKeyValueArray(requestState.pathParams);

  return attachHeaderRemove({
    url: requestState.url || "",
    method: requestState.method || "GET",
    headers,
    body: requestState.body,
    queryParams,
    pathParams,
  });
}

/**
 * Apply VdRequest modifications back to the pipeline's RestApiRequestState.
 */
export function applyVdRequestToState(
  vdRequest: VdRequest,
  requestState: any,
): void {
  requestState.url = vdRequest.url;
  requestState.method = vdRequest.method;

  requestState.headers = normalizeToKeyValueArray((vdRequest as any).headers);
  requestState.queryParams = normalizeToKeyValueArray(
    (vdRequest as any).queryParams,
  );
  requestState.pathParams = normalizeToKeyValueArray(
    (vdRequest as any).pathParams,
  );

  // Headers the script removed: the sender also leaves out its own default for them.
  const removedHeaders = (vdRequest as any).removedHeaders;
  if (Array.isArray(removedHeaders) && removedHeaders.length > 0) {
    requestState.metadata = { ...(requestState.metadata ?? {}), suppressedHeaders: removedHeaders.map(String) };
  }

  // Request pipeline expects body to be string for normal REST payloads.
  if (vdRequest.body != null && typeof vdRequest.body === "object") {
    try {
      requestState.body = JSON.stringify(vdRequest.body);
    } catch {
      requestState.body = String(vdRequest.body);
    }
  } else {
    requestState.body = vdRequest.body;
  }
}

/**
 * Build VdResponse from pipeline's RestApiResponseState.
 * JSON response bodies are auto-parsed so scripts can access keys directly
 * (e.g. voiden.response.body.userId). Non-JSON bodies remain strings.
 */
export function buildVdResponse(responseState: any): VdResponse {
  const headerList: Array<{ key: string; value: string }> = responseState.headers || [];
  const headers: Record<string, string> = {};
  const setCookieValues: string[] = [];

  headerList.forEach((h: any) => {
    if (h.key.toLowerCase() === 'set-cookie') {
      setCookieValues.push(h.value);
    } else {
      headers[h.key] = h.value;
    }
  });

  // Expose all set-cookie values joined by \n so scripts can inspect them as a string.
  // Use voiden.response.cookies for reliable per-cookie access.
  if (setCookieValues.length > 0) {
    headers['set-cookie'] = setCookieValues.join('\n');
  }

  const cookies = parseCookies(headerList);

  let body = responseState.body;
  if (typeof body === 'string') {
    try {
      const parsed = JSON.parse(body);
      if (parsed !== null && typeof parsed === 'object') body = parsed;
    } catch { /* keep as string */ }
  }

  return {
    status: responseState.status,
    statusText: responseState.statusText,
    headers,
    cookies,
    body,
    time: responseState.timing?.duration ?? 0,
    size: responseState.bytesContent ?? 0,
  };
}

/**
 * Apply VdResponse modifications back to the pipeline's RestApiResponseState.
 */
export function applyVdResponseToState(
  vdResponse: VdResponse,
  responseState: any,
): void {
  // Apply only changed fields to avoid restructuring response payload unnecessarily.
  const current = buildVdResponse(responseState);

  if (!isSameJson(current.status, vdResponse.status)) {
    responseState.status = vdResponse.status;
  }
  if (!isSameJson(current.statusText, vdResponse.statusText)) {
    responseState.statusText = vdResponse.statusText;
  }
  if (!isSameJson(current.body, vdResponse.body)) {
    // Serialize objects back to string for the pipeline (display layer expects string)
    responseState.body =
      vdResponse.body !== null && typeof vdResponse.body === 'object'
        ? JSON.stringify(vdResponse.body)
        : vdResponse.body;
  }
  // Intentionally do not mutate response headers from scripting.
  // This avoids any structural serialization/reformatting of transport headers.
}

/**
 * Build voiden.variables API using .voiden/.process.env.json.
 * @param activeEnvKey - The active environment key. If provided, uses this instead of calling getActiveEnvKey()
 */
export function buildVariablesApi(activeEnvKey?: string): {
  get: (key: string) => Promise<any>;
  set: (key: string, value: any) => Promise<void>;
  unset: (key: string) => Promise<void>;
  clear: () => Promise<void>;
} {
  const listKeys = async (): Promise<string[]> => {
    try {
      // The variables visible to scripts: the active environment merged over global.
      const keys = await (typeof window !== 'undefined' ? (window as any) : undefined)?.electron?.variables?.getKeys?.();
      return Array.isArray(keys) ? keys : [];
    } catch {
      return [];
    }
  };
  const api = {
    get: async (key: string): Promise<any> => {
      try {
        const ipcValue = await (typeof window !== 'undefined' ? (window as any) : undefined)?.electron?.variables?.get?.(key);
        if (ipcValue !== undefined) return ipcValue;

        const state = await (typeof window !== 'undefined' ? (window as any) : undefined)?.electron?.state?.get();
        const projectPath = state?.activeDirectory || "";
        const fileContent = await (typeof window !== 'undefined' ? (window as any) : undefined)?.electron?.files?.read(
          projectPath + "/.voiden/.process.env.json",
        );
        const vars = fileContent ? JSON.parse(fileContent) : {};
        return vars[key];
      } catch {
        return undefined;
      }
    },
    set: async (key: string, value: any): Promise<void> => {
      try {
        const electron = (typeof window !== 'undefined' ? (window as any) : undefined)?.electron;
        // Use provided activeEnvKey, or fetch it if not provided
        const envKey =
          activeEnvKey ??
          (await electron?.variables?.getActiveEnvKey?.());
        console.log("[vdApi.variables.set]", {
          key,
          envKey,
          activeEnvKeyProvided: Boolean(activeEnvKey),
        });
        await electron?.variables?.mergeVariables?.(
          { [key]: value },
          envKey,
        );
        if (envKey && envKey !== "__global__") {
          await electron?.variables?.deleteKey?.(
            key,
            "__global__",
          );
        }
      } catch (error) {
        console.error("[voiden-scripting] Error setting variable:", error);
        throw error;
      }
    },
    unset: async (key: string): Promise<void> => {
      if (key === undefined || key === null) throw new TypeError('voiden.variables.unset(name) needs a variable name');
      key = String(key);
      try {
        const electron = (typeof window !== 'undefined' ? (window as any) : undefined)?.electron;
        const envKey =
          activeEnvKey ??
          (await electron?.variables?.getActiveEnvKey?.());
        if (envKey) await electron?.variables?.deleteKey?.(key, envKey);
        if (envKey !== "__global__") await electron?.variables?.deleteKey?.(key, "__global__");
      } catch (error) {
        console.error("[voiden-scripting] Error removing variable:", error);
        throw error;
      }
    },
    clear: async (): Promise<void> => {
      for (const key of await listKeys()) await api.unset(key);
    },
  };
  return api;
}

/**
 * Build voiden.env API from the active environment file.
 */
export function buildEnvApi(): { get: (key: string) => Promise<any> } {
  return {
    get: async (key: string): Promise<any> => {
      try {
        const envLoad = await (typeof window !== 'undefined' ? (window as any) : undefined)?.electron?.env?.load?.();
        const activeEnvPath = envLoad?.activeEnv;
        const envData = envLoad?.data;
        if (!activeEnvPath || !envData || typeof envData !== "object") {
          return undefined;
        }
        const activeEnv = envData[activeEnvPath];
        if (!activeEnv || typeof activeEnv !== "object") {
          return undefined;
        }
        return activeEnv[key];
      } catch {
        return undefined;
      }
    },
  };
}

/**
 * Create a `voiden.sendRequest` function backed by the main-process plugin IPC handler
 * (for direct/in-process/Web Worker fallbacks inside the Electron renderer).
 *
 * @param options Optional request file scoping and live variables reference.
 * @returns `sendRequest` helper compatible with `VdApi['sendRequest']`.
 * @example
 * const sendRequest = buildSendRequestApi({ requestFilePath });
 * const res = await sendRequest('https://api.example.com/health');
 */
export function buildSendRequestApi(options?: {
  requestFilePath?: string;
  /** `false` when the owning request has `cookie_jar: false`: sub-requests then use no cookies. */
  cookieJar?: boolean;
  getVariables?: () => Record<string, any>;
}): (req: string | VdSendRequestOptions, cb?: VdSendRequestCallback) => Promise<VdResponse> {
  const sendWithVars = async (
    req: string | VdSendRequestOptions,
    variablesOverride?: Record<string, any>,
  ): Promise<VdResponse> => {
    const ipcInvoke = (typeof window !== 'undefined' ? (window as any) : undefined)?.electron?.ipc?.invoke;
    if (!ipcInvoke) {
      throw new Error('voiden.sendRequest() is not available in this execution environment.');
    }
    const baseVars = options?.getVariables?.();
    const variables = variablesOverride
      ? { ...(baseVars || {}), ...variablesOverride }
      : baseVars;
    const rpcResult = await ipcInvoke('ext:voiden-scripting:script:sendRequest', {
      request: req,
      requestFilePath: options?.requestFilePath,
      cookieJar: options?.cookieJar,
      variables,
    });
    if (!rpcResult || rpcResult.ok === false) {
      throw new Error(rpcResult?.error || 'Request failed');
    }
    return rpcResult.response as VdResponse;
  };

  const fn = (req: string | VdSendRequestOptions, cb?: VdSendRequestCallback): Promise<VdResponse> => {
    if (typeof cb === 'function') {
      return sendWithVars(req).then(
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
    }

    return sendWithVars(req);
  };

  (fn as any).__sendWithVars = sendWithVars;
  return fn;
}
