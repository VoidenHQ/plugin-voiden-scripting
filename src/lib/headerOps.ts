/**
 * voiden.request.headers.remove(name) support.
 *
 * `headers` is a plain array of { key, value, enabled? }. `remove` is added as a
 * non-enumerable method so it never shows up when the request is serialised.
 * Scripts may replace the whole list (`voiden.request.headers = [...]`), so the
 * property is wrapped to put `remove` back on whatever array is assigned.
 */

/** Remove every header whose name matches `name` (case-insensitive). */
export function removeHeaderEntries(headers: any, name: string): void {
  if (!Array.isArray(headers)) return;
  const target = String(name).trim().toLowerCase();
  for (let i = headers.length - 1; i >= 0; i--) {
    const h = headers[i];
    if (h && typeof h.key === 'string' && h.key.trim().toLowerCase() === target) headers.splice(i, 1);
  }
}

/**
 * Replay the removals a shell script recorded. `ops` is "name:snapshot," pairs, each
 * base64. A removal only applies to the headers that existed when it was called
 * (the first N entries of the final list), so a header pushed afterwards survives.
 */
export function applyHeaderRemoveOps(headers: any, ops: string): any {
  if (!Array.isArray(headers) || !ops) return headers;
  const decode = (s: string) => Buffer.from(s, 'base64').toString('utf-8');
  const gone = new Set<number>();
  for (const op of ops.split(',').filter(Boolean)) {
    const [nameB64, snapB64] = op.split(':');
    const target = decode(nameB64 ?? '').trim().toLowerCase();
    let existing = headers.length;
    try {
      const snap = JSON.parse(decode(snapB64 ?? ''));
      if (Array.isArray(snap)) existing = snap.length;
    } catch { /* treat as the whole list */ }
    headers.forEach((h: any, i: number) => {
      if (i < existing && h && typeof h.key === 'string' && h.key.trim().toLowerCase() === target) gone.add(i);
    });
  }
  return headers.filter((_: any, i: number) => !gone.has(i));
}

/**
 * Remember a removed header name on the request (`removedHeaders`, lower case). The sender adds
 * headers of its own after the script has run (User-Agent, Accept, ...) and uses this list to
 * leave out the ones the script removed.
 */
export function rememberRemovedHeader(req: any, name: any): void {
  const target = String(name ?? '').trim().toLowerCase();
  if (!target || !req || typeof req !== 'object') return;
  if (!Array.isArray(req.removedHeaders)) req.removedHeaders = [];
  if (!req.removedHeaders.includes(target)) req.removedHeaders.push(target);
}

/** Names from the shell's `headersGone` row: base64 names separated by commas, as lower-case text. */
export function parseRemovedHeaderNames(spec: string): string[] {
  const names: string[] = [];
  for (const part of String(spec || '').split(',').filter(Boolean)) {
    const name = Buffer.from(part, 'base64').toString('utf-8').trim().toLowerCase();
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

export function attachHeaderRemove(req: any): any {
  if (!req || typeof req !== 'object') return req;
  let current = req.headers;
  const put = (arr: any) => {
    if (Array.isArray(arr) && typeof (arr as any).remove !== 'function') {
      Object.defineProperty(arr, 'remove', {
        value: (name: string) => {
          removeHeaderEntries(arr, name);
          rememberRemovedHeader(req, name);
        },
        enumerable: false,
        configurable: true,
      });
    }
    return arr;
  };
  put(current);
  Object.defineProperty(req, 'headers', {
    enumerable: true,
    configurable: true,
    get: () => current,
    set: (value: any) => { current = put(value); },
  });
  return req;
}

/** Same logic as above, as plain source for the worker / Node-host sandbox. */
export const headerRemoveSource = `
  function _attachHeaderRemove(req) {
    if (!req || typeof req !== 'object') return req;
    let current = req.headers;
    const put = function(arr) {
      if (Array.isArray(arr) && typeof arr.remove !== 'function') {
        Object.defineProperty(arr, 'remove', {
          value: function(name) {
            const target = String(name).trim().toLowerCase();
            for (let i = arr.length - 1; i >= 0; i--) {
              const h = arr[i];
              if (h && typeof h.key === 'string' && h.key.trim().toLowerCase() === target) arr.splice(i, 1);
            }
            if (target) {
              if (!Array.isArray(req.removedHeaders)) req.removedHeaders = [];
              if (req.removedHeaders.indexOf(target) < 0) req.removedHeaders.push(target);
            }
          },
          enumerable: false,
          configurable: true,
        });
      }
      return arr;
    };
    put(current);
    Object.defineProperty(req, 'headers', {
      enumerable: true,
      configurable: true,
      get: function() { return current; },
      set: function(value) { current = put(value); },
    });
    return req;
  }
`;
