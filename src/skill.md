## Extension: Voiden Scripting

Provides `pre_script` and `post_script` blocks for JavaScript, Python, or Shell (bash) execution before/after requests. Insert with `/pre-script` and `/post-script` slash commands.

> **Singleton per section:** `pre_script` and `post_script` are each allowed at most once per section (independently of each other) — one pre-script and one post-script per section is the normal, expected shape. Need to run more logic? Add more lines to the existing script, don't insert a second `pre_script` or `post_script` block.

### Block Structure

```yaml
---
type: pre_script          # or post_script
attrs:
  uid: "uid"
  language: javascript    # javascript | python | shell
  body: |
    ...your script here...
---
```

| `language` value | Runtime | Alias available |
|-----------------|---------|-----------------|
| `javascript` | Node.js worker | `voiden` and `vd` both work |
| `python` | Python subprocess | `voiden` and `vd` both work |
| `shell` | bash subprocess | `voiden` only — **`vd` does not exist in bash** |

- **pre_script** — runs before the HTTP request is sent; can modify `voiden.request.*`
- **post_script** — runs after the response arrives; can read `voiden.response.*`

The scripting object is always called `voiden`. In JavaScript and Python `vd` is an alias for the exact same object. In shell scripts there is no `vd` — only `voiden.xxx` bash functions are created.

### Using a `voiden.variables.set()` Value Outside a Script

`voiden.variables.get(key)` / `voiden.variables.set(key, value)` are only for reading/writing a variable **from inside another script**. To use that same value in a *plain* field — a header, URL, query param, JSON body, anywhere in this or a later request — you need `{{}}` template syntax instead, and the prefix matters:

```
{{process.KEY}}      ✅ resolves — matches what voiden.variables.set() actually persisted
{{KEY}}               ❌ never resolves — silently stays as the literal text "{{KEY}}"
```

`voiden.variables.set()` persists to the same `.voiden/.process.env.json` file the `runtime-variables` block (see the base voiden skill) writes to, and both are read back by the exact same resolver, which **only** matches expressions starting with `process.` — a bare `{{KEY}}` is treated as an unrelated/unresolved environment variable, not an error, so this fails silently rather than throwing.

```javascript
// post_script (login request) — sets the value
voiden.variables.set("ACCESS_TOKEN", data.access_token);
```

```yaml
# headers-table on a LATER request — no script needed here at all
row: [Authorization, "Bearer {{process.ACCESS_TOKEN}}", "Set by the login request's post_script"]
```

Inside a script, keep using `voiden.variables.get("KEY")` directly (no `{{}}`, no `process.` prefix — that's the JS/Python/Shell API, a separate access path from template substitution).

---

### Language Syntax Comparison

The same operations written in each language:

#### Set a request header

```javascript
// JavaScript — assign a single header (replaces all)
voiden.request.headers = { key: "X-Token", value: "abc123" };
// assign multiple
voiden.request.headers = [{ key: "X-Token", value: "abc123" }, { key: "X-Foo", value: "bar" }];
// push appends without replacing existing headers
voiden.request.headers.push({ key: "X-Token", value: "abc123" });
```

```python
# Python — same assignment style
voiden.request.headers = {"key": "X-Token", "value": "abc123"}
# or a list
voiden.request.headers = [{"key": "X-Token", "value": "abc123"}, {"key": "X-Foo", "value": "bar"}]
```

```bash
# Shell — replace all / append
voiden.request.headers "X-Token" "abc123"       # replaces
voiden.request.headers.push "X-Token" "abc123"  # appends
```

#### Read / write the URL

```javascript
// JavaScript — property assignment
const old = voiden.request.url;
voiden.request.url = voiden.env.get("BASE_URL") + "/v2/users";
```

```python
# Python — property assignment
old = voiden.request.url
voiden.request.url = voiden.env.get("BASE_URL") + "/v2/users"
```

```bash
# Shell — function call (no args = getter, args = setter)
OLD_URL=$(voiden.request.url)
voiden.request.url "$(voiden.env.get BASE_URL)/v2/users"
# or via env var:
export VOIDEN_REQUEST_URL="https://new.example.com/api"
```

#### Set request body (JSON)

```javascript
// JavaScript
voiden.request.body = JSON.stringify({ name: "John", ts: Date.now() });
```

```python
# Python
import json
voiden.request.body = json.dumps({"name": "John"})
```

```bash
# Shell
voiden.request.body '{"name":"John"}'
```

#### Read response status + body

```javascript
// JavaScript — plain property access (no method calls)
const status = voiden.response.status;        // number
const body   = voiden.response.body;          // already parsed if JSON
const parsed = JSON.parse(voiden.response.body); // force parse
```

```python
# Python — plain property access
status = voiden.response.status          # number
body   = voiden.response.body            # dict if JSON, str otherwise — already parsed
```

```bash
# Shell — function calls that print to stdout
STATUS=$(voiden.response.status)
BODY=$(voiden.response.body)
# or via env vars:
echo "$VOIDEN_RESPONSE_STATUS"
echo "$VOIDEN_RESPONSE_BODY"
```

#### Get / set a variable

```javascript
// JavaScript
const token = voiden.variables.get("TOKEN");   // synchronous
voiden.variables.set("TOKEN", "new-value");
```

```python
# Python
token = voiden.variables.get("TOKEN")
voiden.variables.set("TOKEN", "new-value")
```

```bash
# Shell — space-separated args, no parentheses
TOKEN=$(voiden.variables.get "TOKEN")
voiden.variables.set "TOKEN" "new-value"
```

#### Cookies

Stored cookies are sent and saved automatically, so a login followed by another request needs no script. Use these only to read or change them. `get` and `set` apply to the request's host unless a domain is given; changes take effect when the script finishes.

```javascript
const sid = voiden.cookies.get("session");        // get(name?, domain?)
voiden.cookies.set("theme", "dark");              // set(name, value, { domain, path, secure, expires })
voiden.cookies.clear("session");                  // clear(name?, domain?) — no arguments clears all
```

```python
sid = voiden.cookies.get("session")
voiden.cookies.set("theme", "dark", domain="example.com")
voiden.cookies.clear("session")
```

```bash
sid=$(voiden.cookies.get session)
voiden.cookies.set theme dark example.com
voiden.cookies.clear session
```

#### Assert

```javascript
// JavaScript — voiden.assert(actual, operator, expected, message?)
voiden.assert(voiden.response.status, "==", 200, "Expect 200 OK");
voiden.assert(voiden.response.time, "<", 500, "Under 500ms");
```

```python
# Python — same spelling as every other language
voiden.assert(voiden.response.status, "==", 200, "Expect 200 OK")
voiden.assert(voiden.response.time, "<", 500, "Under 500ms")
```

```bash
# Shell — positional args: VALUE OPERATOR EXPECTED "message"
voiden.assert "$VOIDEN_RESPONSE_STATUS" "==" "200" "Expect 200 OK"
voiden.assert "$(voiden.response.time)" "<" "500" "Under 500ms"
```

#### Log

```javascript
// JavaScript
voiden.log("hello");               // log level
voiden.log("warn", "rate limit");  // explicit level
```

```python
# Python
voiden.log("hello")
voiden.log("warn", "rate limit")
```

```bash
# Shell
voiden.log "hello"
voiden.log "warn" "rate limit"
```

#### Send an HTTP/HTTPS sub-request (JavaScript)

```javascript
// Promise style (recommended) — honors active env, {{process.VAR}}, proxy, TLS, and client certs
const res = await voiden.sendRequest({
  url: "{{BASE_URL}}/oauth/token",
  method: "POST",
  headers: { Authorization: "Basic {{AUTH_TOKEN}}" },
  body: { grant_type: "client_credentials" },
  timeout: 5000,
});
if (res.ok) {
  voiden.variables.set("ACCESS_TOKEN", res.body.access_token);
}

// Callback style (awaited automatically before script completion)
voiden.sendRequest("{{BASE_URL}}/health", (err, res) => {
  if (err) {
    voiden.log("error", err.message);
    return;
  }
  voiden.assert(res.status, "==", 200, "Health check OK");
});
```

#### Cancel request (pre_script only)

```javascript
voiden.cancel();
```

```python
voiden.cancel()
```

```bash
voiden.cancel
```

---

### JavaScript API Reference

#### voiden.request (pre_script — read/write)

| Property / Call | Type | Description |
|-----------------|------|-------------|
| `voiden.request.url` | `string` | Request URL — read/write via assignment |
| `voiden.request.method` | `string` | HTTP method — read/write |
| `voiden.request.headers` | `{key,value,enabled?}[]` | Headers — assign `{key,value}`, `[{key,value},…]`, or a `{Name:val}` map to replace all |
| `voiden.request.headers.push({key, value, enabled?})` | — | Append one header without replacing existing |
| `voiden.request.headers.remove(name)` | — | Remove every header with this name (case-insensitive). No-op if absent. Also removes the headers the app adds itself (`User-Agent`, `Accept`, `Accept-Language`, `Accept-Encoding`, `Content-Type` from the body); the client re-adds `User-Agent`, `Accept`, `Accept-Language`, `Accept-Encoding` and `Sec-Fetch-Mode` on its own, so those go out empty. Jar cookies are controlled with `cookie_jar: false` |
| `voiden.request.body` | `any` | Body — read/write; must be a string for REST |
| `voiden.request.queryParams` | `{key,value,enabled?}[]` | Query params — assign to replace all |
| `voiden.request.queryParams.push({key, value, enabled?})` | — | Append one query param |
| `voiden.request.pathParams` | `{key,value,enabled?}[]` | Path params — assign to replace all |
| `voiden.request.pathParams.push({key, value, enabled?})` | — | Append one path param |

#### voiden.response (post_script)

`status`, `statusText`, and `body` are writable in post_script. `headers`, `cookies`, `time`, and `size` are read-only.

| Property | Type | Writable | Description |
|----------|------|----------|-------------|
| `voiden.response.status` | `number` | ✅ | HTTP status code |
| `voiden.response.statusText` | `string` | ✅ | HTTP status text (`"OK"`, `"Not Found"`, …) |
| `voiden.response.body` | `any` | ✅ | Response body — JSON object if parseable, otherwise string |
| `voiden.response.headers` | `Record<string,string>` | ❌ | Response headers object |
| `voiden.response.cookies` | `Record<string,{value:string,[key:string]:string\|boolean}>` | ❌ | Parsed response cookies |
| `voiden.response.time` | `number` | ❌ | Response time in ms |
| `voiden.response.size` | `number` | ❌ | Response size in bytes |

#### voiden utilities

| Call | Description |
|------|-------------|
| `voiden.env.get(key)` | Get value from active environment |
| `voiden.iteration` | The current data row in a data-driven run (`voiden-runner run --data`, or a file with a `data` block): `{ index, total, name, data }`, read-only. `undefined` when the run has no data file, so check it first. `index` counts from 1, `name` is the row's `name`/`__name__` column, `data` holds the row's values as strings (the same as `{{data.<column>}}`). Not set in the desktop app. Example: `voiden.request.url += "?u=" + voiden.iteration.data.username` |
| `voiden.variables.get(key)` | Get runtime variable (synchronous) |
| `voiden.variables.unset(key)` | Remove a runtime variable (also deleted from `.voiden/.process.env.json`). No-op if absent |
| `voiden.variables.clear()` | Remove **all** runtime variables. Environment files are not touched |
| `voiden.variables.set(key, value)` | Set runtime variable — persists across requests. To use it outside a script, reference `{{process.key}}`, not `{{key}}` — see "Using a voiden.variables.set() Value Outside a Script" above. |
| `voiden.log(...args)` | Log at `log` level |
| `voiden.log("warn", ...args)` | Log at `log` / `info` / `debug` / `warn` / `error` |
| `voiden.sendRequest(req, cb?)` | Send an HTTP/HTTPS sub-request (JS only). Accepts a URL string or `{ url, method?, headers?, queryParams?, pathParams?, body?, contentType?, timeout?, followRedirects?, clientCertificate?, disableTlsVerification? }`. Resolves to `{ ok, status, statusText, headers, cookies, body, time, size }` (4xx/5xx resolve cleanly with `ok: false`; network/DNS/TLS/timeout/unresolved-variable errors reject or pass `err` to `cb`). Object `body` is auto-stringified with default `Content-Type: application/json`. |
| `voiden.assert(actual, op, expected, msg?)` | Record structured assertion |
| `voiden.cancel()` | Cancel the request — pre_script only |

#### voiden.assert — Operators

| Operator(s) | Description |
|-------------|-------------|
| `"=="` / `"eq"` / `"equal"` | Loose equality |
| `"==="` | Strict equality |
| `"!="` / `"!=="` / `"neq"` / `"notequal"` | Not equal / strict not equal |
| `">"` / `"greater"` / `"greaterthan"` | Numeric greater than |
| `">="` / `"gte"` | Greater than or equal |
| `"<"` / `"less"` / `"lessthan"` | Numeric less than |
| `"<="` / `"lte"` | Less than or equal |
| `"contains"` / `"includes"` | String or array contains |
| `"matches"` / `"regex"` | Regex match |
| `"truthy"` | Value is truthy |
| `"falsy"` | Value is falsy |

### JavaScript Patterns

```javascript
// pre_script: fetch OAuth token before sending main request
const tokenRes = await voiden.sendRequest({
  url: "{{BASE_URL}}/oauth/token",
  method: "POST",
  body: { client_id: "{{CLIENT_ID}}", client_secret: "{{CLIENT_SECRET}}" },
});
if (tokenRes.ok) {
  voiden.variables.set("ACCESS_TOKEN", tokenRes.body.access_token);
  voiden.request.headers.push({ key: "Authorization", value: "Bearer " + tokenRes.body.access_token });
}

// pre_script: set a single header (replaces all headers)
voiden.request.headers = { key: "Authorization", value: "Bearer " + voiden.variables.get("ACCESS_TOKEN") };

// pre_script: append a header without replacing existing ones
voiden.request.headers.push({ key: "X-Request-ID", value: "abc123" });

// pre_script: set JSON body
voiden.request.body = JSON.stringify({ name: "John", ts: Date.now() });

// pre_script: build URL from env
voiden.request.url = voiden.env.get("BASE_URL") + "/users/" + voiden.variables.get("USER_ID");

// post_script: save token from login response
const data = voiden.response.body;  // already parsed if JSON
voiden.variables.set("ACCESS_TOKEN", data.access_token);
voiden.variables.set("REFRESH_TOKEN", data.refresh_token);

// post_script: full assertion suite
voiden.assert(voiden.response.status, "==", 200, "Status 200");
voiden.assert(voiden.response.time, "<", 500, "Under 500ms");
voiden.assert(voiden.response.body.id, "truthy", "", "Has ID");
voiden.assert(voiden.response.headers["content-type"], "contains", "application/json", "JSON response");
```

---

### Python API Reference

Python has the same property names as JavaScript, including `voiden.assert(...)` — the runtime rewrites it internally since `assert` is a reserved keyword in Python, but that's invisible plumbing; write it exactly the same as JavaScript. The one real difference:
- Assign headers/params directly rather than using push

#### voiden.request (pre_script)

```python
voiden.request.url                           # read
voiden.request.url = "https://new.com"       # write

voiden.request.method                        # read
voiden.request.method = "POST"               # write

# Assign a single header (dict with key + value)
voiden.request.headers = {"key": "X-Foo", "value": "bar"}

# Or assign a list to set multiple at once
voiden.request.headers = [
    {"key": "Content-Type", "value": "application/json"},
    {"key": "X-Foo", "value": "bar"},
]

voiden.request.body                          # read
voiden.request.body = json.dumps({...})      # write — must be string

voiden.request.queryParams = {"key": "page", "value": "1"}
voiden.request.pathParams = {"key": "id", "value": "123"}
```

#### voiden.response (post_script)

```python
voiden.response.status       # int (writable)
voiden.response.statusText   # str (writable)
voiden.response.headers      # dict {name: value} (read-only)
voiden.response.body         # dict if JSON, str otherwise — already parsed (writable)
voiden.response.cookies      # dict {name: {value, ...attrs}} (read-only)
voiden.response.time         # int ms (read-only)
voiden.response.size         # int bytes (read-only)
```

#### voiden utilities

```python
voiden.env.get("KEY")
voiden.variables.get("KEY")
voiden.variables.set("KEY", value)
voiden.log("message")
voiden.log("warn", "message")
voiden.assert(actual, "==", expected, "message")
voiden.cancel()
```

To use a value set by `voiden.variables.set()` outside a script (a header, URL, body field, etc.), reference `{{process.KEY}}`, not `{{KEY}}` — see "Using a voiden.variables.set() Value Outside a Script" near the top of this file.

#### voiden.iteration (data-driven runs)

```python
voiden.iteration              # None when the run has no data file
voiden.iteration.index        # int, counting from 1 (read-only)
voiden.iteration.total        # int
voiden.iteration.name         # str or None
voiden.iteration.data         # dict of the row's values, all str
```

### Python Patterns

```python
# pre_script
import json

token = voiden.variables.get("ACCESS_TOKEN")
voiden.request.headers = {"key": "Authorization", "value": f"Bearer {token}"}
voiden.request.body = json.dumps({"name": "John", "role": "admin"})

# post_script
data = voiden.response.body   # already a dict if JSON response
voiden.variables.set("CREATED_ID", str(data["id"]))

voiden.assert(voiden.response.status, "==", 201, "Created")
voiden.assert(voiden.response.time, "<", 1000, "Under 1s")
```

---

### Shell (Bash) API Reference

Shell scripts run in bash. The entire `voiden.*` API is injected as bash functions before your script runs. Call them with **space-separated arguments** and **no parentheses**. There is no `vd` alias — only `voiden.xxx`.

#### voiden.request (pre_script)

Calling a function with **no args returns (prints) the value**; calling with **args sets it**.

| Call | What it does |
|------|-------------|
| `voiden.request.url` | Print current URL |
| `voiden.request.url "https://..."` | Set URL |
| `voiden.request.method` | Print current method |
| `voiden.request.method "POST"` | Set method |
| `voiden.request.body` | Print current body |
| `voiden.request.body '{"k":"v"}'` | Set body |
| `voiden.request.headers` | Print headers as JSON array |
| `voiden.request.headers "Name" "Value"` | **Replace** all headers with one entry |
| `voiden.request.headers.push "Name" "Value"` | **Append** header (keeps existing) |
| `voiden.request.headers.remove "Name"` | **Remove** every header with this name (case-insensitive) |
| `voiden.request.queryParams "key" "val"` | Replace all query params |
| `voiden.request.queryParams.push "key" "val"` | Append query param |
| `voiden.request.pathParams "key" "val"` | Replace all path params |
| `voiden.request.pathParams.push "key" "val"` | Append path param |

Direct env var write (alternative):

```bash
export VOIDEN_REQUEST_URL="https://new.example.com/api"
export VOIDEN_REQUEST_METHOD="DELETE"
export VOIDEN_REQUEST_BODY='{"confirm":true}'
```

#### voiden.response (post_script)

Functions print the value to stdout — capture with `$(...)`:

| Call | Returns |
|------|---------|
| `voiden.response.status` | HTTP status code |
| `voiden.response.statusText` | HTTP status text |
| `voiden.response.body` | Full response body string |
| `voiden.response.headers` | Headers as JSON `{"name":"value"}` |
| `voiden.response.time` | Time in ms |
| `voiden.response.size` | Size in bytes |

Env var equivalents: `$VOIDEN_RESPONSE_STATUS`, `$VOIDEN_RESPONSE_STATUS_TEXT`, `$VOIDEN_RESPONSE_BODY`, `$VOIDEN_RESPONSE_HEADERS`, `$VOIDEN_RESPONSE_TIME`, `$VOIDEN_RESPONSE_SIZE`

#### voiden.env / voiden.variables

| Call | Description |
|------|-------------|
| `voiden.env.get "KEY"` | Print env variable value |
| `voiden.variables.get "KEY"` | Print runtime variable value |
| `voiden.variables.unset "KEY"` | Remove a runtime variable |
| `voiden.variables.clear` | Remove all runtime variables |
| `voiden.variables.set "KEY" "value"` | Set and persist runtime variable. To use it outside a script, reference `{{process.KEY}}`, not `{{KEY}}` — see "Using a voiden.variables.set() Value Outside a Script" near the top of this file. |

Underscore aliases also work: `voiden_env_get "KEY"`, `voiden_variables_get "KEY"`, `voiden_variables_set "KEY" "value"`

#### voiden utilities

| Call | Description |
|------|-------------|
| `voiden.log "message"` | Log at `log` level |
| `voiden.log "warn" "message"` | Log at level: `log` `info` `debug` `warn` `error` |
| `voiden.assert VALUE OP EXPECTED "msg"` | Record assertion |
| `voiden.cancel` | Cancel the pending request |

#### voiden.iteration (data-driven runs)

| Call | Returns |
|------|---------|
| `voiden.iteration.index` | Row number, counting from 1 (empty outside a data run) |
| `voiden.iteration.total` | How many rows the run has |
| `voiden.iteration.name` | The row's `name`/`__name__` column (empty if none) |
| `voiden.iteration.get col` | The row's value for column `col` (empty if none) |

`$VOIDEN_ITERATION_INDEX`, `$VOIDEN_ITERATION_TOTAL` and `$VOIDEN_ITERATION_NAME` hold the same values.

### Shell Patterns

```bash
# pre_script: build auth header from saved token
TOKEN=$(voiden.variables.get "ACCESS_TOKEN")
voiden.request.headers.push "Authorization" "Bearer $TOKEN"

# pre_script: set JSON body
voiden.request.body '{"name":"John","role":"admin"}'

# pre_script: build URL from env + variable
BASE=$(voiden.env.get "BASE_URL")
USER_ID=$(voiden.variables.get "USER_ID")
voiden.request.url "${BASE}/users/${USER_ID}"

# post_script: save token from login response (requires jq)
ACCESS_TOKEN=$(voiden.response.body | jq -r '.access_token')
voiden.variables.set "ACCESS_TOKEN" "$ACCESS_TOKEN"

# post_script: log and assert
STATUS=$(voiden.response.status)
voiden.log "info" "Response status: $STATUS"
voiden.assert "$STATUS" "==" "200" "Expect 200 OK"
voiden.assert "$(voiden.response.time)" "<" "500" "Under 500ms"

# post_script: assert a field from JSON body (requires jq)
USER_NAME=$(voiden.response.body | jq -r '.name')
voiden.assert "$USER_NAME" "==" "John" "Name matches"
```

#### Pre-loaded Shell Variables (full list)

Request (read/write via export or `voiden.request.*` functions):
- `$VOIDEN_REQUEST_URL`
- `$VOIDEN_REQUEST_METHOD`
- `$VOIDEN_REQUEST_BODY`
- `$VOIDEN_REQUEST_HEADERS` — JSON array `[{"key":"…","value":"…","enabled":true}]`
- `$VOIDEN_REQUEST_QUERY_PARAMS` — JSON array
- `$VOIDEN_REQUEST_PATH_PARAMS` — JSON array

Response (read-only, post_script only):
- `$VOIDEN_RESPONSE_STATUS`
- `$VOIDEN_RESPONSE_STATUS_TEXT`
- `$VOIDEN_RESPONSE_BODY`
- `$VOIDEN_RESPONSE_HEADERS` — JSON object `{"header-name":"value"}`
- `$VOIDEN_RESPONSE_TIME`
- `$VOIDEN_RESPONSE_SIZE`

Runtime variables (pre-loaded before script runs):
- Each variable named `KEY` is available as `$_VD_VAR_KEY` (prefer `voiden.variables.get "KEY"`)
- Each env file value named `KEY` is available as `$_VD_ENV_KEY` (prefer `voiden.env.get "KEY"`)
