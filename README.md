> A plugin for [Voiden](https://github.com/VoidenHQ) — the developer-first API client.

# Voiden Scripting

Add pre-request and post-response scripts to your API requests in **JavaScript**, **Python**, or **Shell (bash)**. All three languages share the same `voiden.*` API.

Insert scripts with the `/pre-script` and `/post-script` slash commands.

---

## Table of Contents

- [JavaScript](#javascript)
- [Python](#python)
- [Shell (bash)](#shell-bash)
- [API Reference](#api-reference)
- [Notes](#notes)

---

## JavaScript

No `await` needed — env vars and variables are pre-loaded synchronously.

```js
// ── Request (pre-script only) ──────────────────────────────────────────
voiden.request.url    = "https://api.example.com/v2/users";
voiden.request.method = "POST";
voiden.request.body   = JSON.stringify({ name: "Alice" });
voiden.request.headers.push("Authorization", "Bearer " + voiden.env.get("TOKEN"));
voiden.request.queryParams.push({ key: "page", value: "1" });

// Read request fields
const currentUrl = voiden.request.url;
const method     = voiden.request.method;

// ── Response (post-script only) ────────────────────────────────────────
const status     = voiden.response.status;       // e.g. 200
const statusText = voiden.response.statusText;   // e.g. "OK"
const body       = voiden.response.body;         // object (JSON auto-parsed) or string
const userId     = voiden.response.body.id;      // direct key access works
const headers    = voiden.response.headers;      // { "content-type": "..." }
const ms         = voiden.response.time;         // duration in ms
const bytes      = voiden.response.size;         // bytes

// ── Environment ────────────────────────────────────────────────────────
const baseUrl = voiden.env.get("BASE_URL");

// ── Variables (persisted to .voiden/.process.env.json) ────────────────
const token = voiden.variables.get("access_token");
voiden.variables.set("access_token", "new-token-value");

// ── Logging ───────────────────────────────────────────────────────────
voiden.log("Request to: " + voiden.request.url);
voiden.log("info",  "Sending request");
voiden.log("warn",  "Token is expiring soon");
voiden.log("error", "Unexpected status: " + voiden.response.status);

// ── Assertions ────────────────────────────────────────────────────────
voiden.assert(voiden.response.status, "==",       200,    "Status should be 200");
voiden.assert(voiden.response.body,   "contains", "Alice","Body should contain name");
voiden.assert(voiden.response.time,   "<=",       1000,   "Should respond in 1s");

// ── Cancel request (pre-script only) ──────────────────────────────────
if (!voiden.env.get("TOKEN")) {
  voiden.cancel();
}
```

---

## Python

```python
# ── Request (pre-script only) ──────────────────────────────────────────
voiden.request.url    = "https://api.example.com/v2/users"
voiden.request.method = "POST"
voiden.request.body   = '{"name": "Alice"}'
voiden.request.headers.push("Authorization", "Bearer " + voiden.env.get("TOKEN"))
voiden.request.queryParams.push({"key": "page", "value": "1"})

# Read request fields
current_url = voiden.request.url
method      = voiden.request.method

# ── Response (post-script only) ────────────────────────────────────────
status      = voiden.response.status
status_text = voiden.response.statusText
body        = voiden.response.body      # object (JSON auto-parsed) or string
user_id     = voiden.response.body.id   # direct key access works
headers     = voiden.response.headers   # dict
ms          = voiden.response.time
bytes_size  = voiden.response.size

# ── Environment ────────────────────────────────────────────────────────
base_url = voiden.env.get("BASE_URL")

# ── Variables ─────────────────────────────────────────────────────────
token = voiden.variables.get("access_token")
voiden.variables.set("access_token", "new-token-value")

# ── Logging ───────────────────────────────────────────────────────────
voiden.log("Request to: " + voiden.request.url)
voiden.log("info",  "Sending request")
voiden.log("warn",  "Token expiring")
voiden.log("error", "Unexpected status")

# ── Assertions ────────────────────────────────────────────────────────
# Note: use assert_() in Python to avoid conflict with the built-in assert keyword
voiden.assert_(voiden.response.status, "==",       200,    "Status should be 200")
voiden.assert_(voiden.response.body,   "contains", "Alice","Body should contain name")
voiden.assert_(voiden.response.time,   "<=",       1000,   "Should respond in 1s")

# ── Cancel (pre-script only) ───────────────────────────────────────────
if not voiden.env.get("TOKEN"):
    voiden.cancel()
```

---

## Shell (bash)

> **Important:** bash does not use parentheses for function calls.
> Use `voiden.log "msg"` — **not** `voiden.log("msg")`.

> **Note:** In shell, `voiden.response.body` is always the raw JSON string.
> Use `jq` to extract keys: `echo "$body" | jq -r '.id'`

```bash
# ── Request (pre-script only) ──────────────────────────────────────────

# Setter — bash style (recommended)
voiden.request.url    "https://api.example.com/v2/users"
voiden.request.method "POST"
voiden.request.body   '{"name":"Alice"}'

# Setter — JS-like style (also supported)
voiden.request.url    = "https://api.example.com/v2/users"
voiden.request.method = "POST"

# Getter — call with no arguments, capture with $()
current_url=$(voiden.request.url)
method=$(voiden.request.method)

# ── Response (post-script only) ────────────────────────────────────────
status=$(voiden.response.status)
body=$(voiden.response.body)         # raw JSON string — use jq to extract keys
user_id=$(echo "$body" | jq -r '.id')
ms=$(voiden.response.time)

# ── Environment ────────────────────────────────────────────────────────
base_url=$(voiden.env.get "BASE_URL")
token=$(voiden.env.get "TOKEN")

# ── Variables ─────────────────────────────────────────────────────────
saved_token=$(voiden.variables.get "access_token")
voiden.variables.set "access_token" "new-token-value"

# ── Logging ───────────────────────────────────────────────────────────
voiden.log "Request to: $(voiden.request.url)"
voiden.log info  "Sending request"
voiden.log warn  "Token is expiring"
voiden.log error "Unexpected status: $(voiden.response.status)"

# ── Assertions ────────────────────────────────────────────────────────
voiden.assert "$(voiden.response.status)"  "=="       "200"   "Status should be 200"
voiden.assert "$(voiden.response.body)"    "contains" "Alice" "Body should contain name"
voiden.assert "$(voiden.response.time)"    "<="       "1000"  "Should respond in 1s"

# ── Cancel (pre-script only) ───────────────────────────────────────────
if [ -z "$(voiden.env.get "TOKEN")" ]; then
  voiden.cancel
fi
```

---

## API Reference

### `voiden.request` — read/write (pre-script only)

| Property | Type | Description |
|---|---|---|
| `url` | string | Full request URL |
| `method` | string | HTTP method (`GET`, `POST`, etc.) |
| `body` | string | Request body |
| `headers` | array | `[{ key, value, enabled }]` |
| `queryParams` | array | `[{ key, value, enabled }]` |
| `pathParams` | array | `[{ key, value, enabled }]` |

### `voiden.response` — read-only (post-script only)

| Property | Type | Description |
|---|---|---|
| `status` | number | HTTP status code |
| `statusText` | string | Status message (e.g. `"OK"`) |
| `body` | string \| object | Response body — JSON responses are auto-parsed, so `voiden.response.body.key` works directly. Non-JSON bodies remain strings. Shell always receives the raw JSON string. |
| `headers` | object | Response headers as `{ key: value }` |
| `time` | number | Response duration in milliseconds |
| `size` | number | Response size in bytes |

### `voiden.env`

| Method | Description |
|---|---|
| `voiden.env.get(key)` | Read a value from the active environment file |

### `voiden.iteration`

The data row the script runs for, in a data-driven run: `voiden-runner run --data users.csv`, or a file with a `data` block. Available in pre-request and post-response scripts, read-only. When the run has no data file it is `undefined` in JavaScript, `None` in Python and empty in shell, so check it before using it in a script that also runs without data.

| Field | Type | Description |
|---|---|---|
| `voiden.iteration.index` | number | The row's position, counting from 1 |
| `voiden.iteration.total` | number | How many rows the run has |
| `voiden.iteration.name` | string | The row's `name` (or `__name__`) column. `undefined` / `None` when the row has none |
| `voiden.iteration.data` | object | The row's values by column, always strings: the same values `{{data.<column>}}` reads |

```javascript
if (voiden.iteration) {
  voiden.log(`row ${voiden.iteration.index} of ${voiden.iteration.total}: ${voiden.iteration.name}`);
  voiden.request.url += "?user=" + encodeURIComponent(voiden.iteration.data.username);
}
```

```python
if voiden.iteration:
    voiden.log(f"row {voiden.iteration.index} of {voiden.iteration.total}: {voiden.iteration.name}")
    voiden.request.url += "?user=" + voiden.iteration.data["username"]
```

In shell the fields are functions, and `voiden.iteration.get` reads a column (empty if the row has none). The same values are in `$VOIDEN_ITERATION_INDEX`, `$VOIDEN_ITERATION_TOTAL` and `$VOIDEN_ITERATION_NAME`.

```bash
voiden.log "row $(voiden.iteration.index) of $(voiden.iteration.total): $(voiden.iteration.name)"
voiden.request.url "$(voiden.request.url)?user=$(voiden.iteration.get username)"
```

Notes:

- It is available when the run comes from `voiden-runner` or the `voiden` CLI. In the desktop app it is empty.
- Requests sent from a script with `voiden.sendRequest()` do not get the row's `{{data.<column>}}` values; build their URL or body from `voiden.iteration.data` instead.
- Changing `voiden.iteration` has no effect on the run. To change the request, set `voiden.request.*`.

### `voiden.variables`

| Method | Description |
|---|---|
| `voiden.variables.get(key)` | Read a runtime variable |
| `voiden.variables.set(key, value)` | Write a runtime variable (persisted to `.voiden/.process.env.json`) |
| `voiden.variables.unset(key)` | Remove one runtime variable. Does nothing if it doesn't exist |
| `voiden.variables.clear()` | Remove **all** runtime variables. Environment files are not touched |

Notes on removing variables:

- `clear()` removes the runtime variables the script can see (the active environment's variables plus global). It never edits environment files and never touches other environments' variables.
- If a name exists in both the global scope and the active environment, `unset` removes it from both. Otherwise the global value would reappear.
- A removed variable stays removed for later requests. A request that still uses `{{process.name}}` is not sent and stops with an "unresolved runtime variable" error.
- Timing: a `{{process.name}}` already used in the *same* request's URL or headers is filled in before the pre-request script runs, so unsetting (or overwriting) that variable in the script only takes effect from the next request.

### `voiden.log`

```
voiden.log(message)
voiden.log(level, message)
```

Levels: `log` · `info` · `debug` · `warn` · `error`

### `voiden.assert`

```
voiden.assert(actual, operator, expected, message?)
```

| Operator | Description |
|---|---|
| `==` | Loose equality |
| `===` | Strict equality |
| `!=` / `!==` | Not equal |
| `>` `>=` `<` `<=` | Numeric comparison |
| `contains` / `includes` | String or array contains |
| `matches` | Regex match |
| `truthy` / `falsy` | Boolean check |

> In Python, use `voiden.assert_()` to avoid shadowing the built-in `assert` keyword.

### `voiden.cancel`

Cancels the outgoing request. Only meaningful in a pre-script.

```js
voiden.cancel()   // JS / Python
voiden.cancel     // Shell
```

---

## Quick Comparison

| | JavaScript | Python | Shell |
|---|---|---|---|
| Set URL | `voiden.request.url = "..."` | `voiden.request.url = "..."` | `voiden.request.url "..."` |
| Get URL | `voiden.request.url` | `voiden.request.url` | `$(voiden.request.url)` |
| Get env | `voiden.env.get("KEY")` | `voiden.env.get("KEY")` | `$(voiden.env.get "KEY")` |
| Row number (data run) | `voiden.iteration.index` | `voiden.iteration.index` | `$(voiden.iteration.index)` |
| Row value (data run) | `voiden.iteration.data.col` | `voiden.iteration.data["col"]` | `$(voiden.iteration.get col)` |
| Get variable | `voiden.variables.get("k")` | `voiden.variables.get("k")` | `$(voiden.variables.get "k")` |
| Set variable | `voiden.variables.set("k", v)` | `voiden.variables.set("k", v)` | `voiden.variables.set "k" "v"` |
| Remove variable | `voiden.variables.unset("k")` | `voiden.variables.unset("k")` | `voiden.variables.unset "k"` |
| Remove all variables | `voiden.variables.clear()` | `voiden.variables.clear()` | `voiden.variables.clear` |
| Remove header | `voiden.request.headers.remove("X")` | `voiden.request.headers.remove("X")` | `voiden.request.headers.remove "X"` |
| Log | `voiden.log("msg")` | `voiden.log("msg")` | `voiden.log "msg"` |
| Assert | `voiden.assert(a, op, b)` | `voiden.assert_(a, op, b)` | `voiden.assert "$a" "op" "$b"` |
| Cancel | `voiden.cancel()` | `voiden.cancel()` | `voiden.cancel` |

---

## Notes

- **Variables** persist between requests. Use them to pass data across scripts (e.g. save an auth token in a login script, read it in subsequent requests).
- **Removing headers** takes a header out of the request. It also works for the headers the app adds by itself, such as `User-Agent`, `Accept`, `Accept-Language`, `Accept-Encoding` and the `Content-Type` that comes from the body. The HTTP client fills in `User-Agent`, `Accept`, `Accept-Language`, `Accept-Encoding` and `Sec-Fetch-Mode` on its own when they are missing, so those are sent with an empty value instead of being left out. Cookies from the cookie jar are not affected: use `cookie_jar: false` for those. If the script adds the header again after removing it, the new header is sent.
- **Environment** values come from the active environment selected in the sidebar. They are read-only from scripts.
- **Pre-scripts** run before the HTTP request is sent. Modifications to `voiden.request.*` affect the outgoing request.
- **Post-scripts** run after the response is received. `voiden.response.*` is available; `voiden.request.*` is read-only.
- **Shell scripts** require bash. Avoid JS-style function call syntax with parentheses — bash will treat it as a syntax error.
- **Response body** is auto-parsed from JSON in JS and Python — access keys directly. In Shell it remains a raw string; use `jq` to extract keys.
