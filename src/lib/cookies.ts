/**
 * `voiden.cookies` — scripts read a prepared copy of the jar and record changes, which the host
 * applies once the script has finished (the same way `voiden.variables.set` works).
 */

export interface ScriptCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Would this cookie go to the request's host and path? */
  matches: boolean;
}

export type ScriptCookieOp =
  | { op: 'set'; name: string; value: string; domain?: string; path?: string; secure?: boolean; httpOnly?: boolean; expires?: string }
  | { op: 'clear'; name?: string; domain?: string };

/** The request URL with {{VAR}} and {{process.VAR}} filled in, so its host can be matched. */
export function resolveCookieUrl(url: string, env: Record<string, any> = {}, variables: Record<string, any> = {}): string {
  const resolved = String(url ?? '').replace(/\{\{\s*([^}\s]+)\s*\}\}/g, (match, key: string) =>
    (key.startsWith('process.') ? variables[key.slice('process.'.length)] : env[key]) ?? match);
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(resolved) ? resolved : `http://${resolved}`;
}

export function prepareScriptCookies(stored: any[], url: string): ScriptCookie[] {
  let host = '';
  let path = '/';
  let secure = false;
  try {
    const parsed = new URL(url);
    host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    path = parsed.pathname || '/';
    secure = parsed.protocol === 'https:' || ['localhost', '127.0.0.1', '::1'].includes(host) || host.endsWith('.localhost');
  } catch { /* no usable URL: nothing matches */ }

  return (Array.isArray(stored) ? stored : [])
    .map((cookie) => {
      const domainMatches = host === cookie.domain || (!cookie.hostOnly && host.endsWith(`.${cookie.domain}`));
      const base = String(cookie.path || '/');
      const pathMatches = path === base || path.startsWith(base.endsWith('/') ? base : `${base}/`);
      return {
        name: String(cookie.name),
        value: String(cookie.value),
        domain: String(cookie.domain),
        path: base,
        matches: domainMatches && pathMatches && (!cookie.secure || secure),
      };
    })
    .sort((a, b) => b.path.length - a.path.length);
}

export function createCookiesApi(cookies: ScriptCookie[], ops: ScriptCookieOp[]) {
  let current = cookies.map((cookie) => ({ ...cookie }));
  const bare = (domain: string) => domain.replace(/^\./, '').toLowerCase();

  return {
    /** The value of a cookie for the request's URL, or for `domain` when given. */
    get(name?: string, domain?: string): any {
      const found = current.filter((c) => (domain ? c.domain === bare(domain) : c.matches));
      if (name === undefined) return Object.fromEntries(found.map((c) => [c.name, c.value]).reverse());
      return found.find((c) => c.name === name)?.value;
    },
    set(name: string, value: any, options: Record<string, any> = {}): void {
      const { domain, path, secure, httpOnly, expires } = options;
      ops.push({
        op: 'set', name: String(name), value: String(value),
        ...(domain ? { domain: String(domain) } : {}),
        ...(path ? { path: String(path) } : {}),
        ...(secure ? { secure: true } : {}),
        ...(httpOnly ? { httpOnly: true } : {}),
        ...(expires ? { expires: String(expires) } : {}),
      });
      current = [
        { name: String(name), value: String(value), domain: domain ? bare(domain) : '', path: path || '/', matches: !domain },
        ...current.filter((c) => !(c.name === name && (domain ? c.domain === bare(domain) : c.matches))),
      ];
    },
    clear(name?: string, domain?: string): void {
      ops.push({ op: 'clear', ...(name ? { name } : {}), ...(domain ? { domain } : {}) });
      current = current.filter((c) => !((!name || c.name === name) && (!domain || c.domain === bare(domain))));
    },
  };
}
