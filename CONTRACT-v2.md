# Contract v2 — Multi-Key Rotation + Per-Startup Menu + Runtime Switching

This extends `CONTRACT-ADDENDUM.md` for the v2 upgrade. New modules + changed modules listed below.

## Goals
1. **Multi-key support**: a provider can have multiple API keys. When one hits 429/503/504 (or any 5xx), the bridge retries up to 2 times on the current key, then rotates to the next key. Continues rotating until one works (or all keys exhausted).
2. **Per-startup menu**: every time the user runs the launcher, show a menu:
   - "Use last model: `<name>` (default)"
   - "Change model"
   - "Add another API key"
   - "Re-run full setup"
3. **Runtime model switching**: while Claude Code is running, user can change the active model via a tiny admin web UI at `http://127.0.0.1:<port>/admin` OR via a watcher script. No need to restart.
4. **Last-used model persistence**: every successful request updates `config.json`'s `lastUsedModel` field. On next launch, that's the default.

## config.json shape (v2)

```json
{
  "provider": "nim",
  "apiKeys": ["nvapi-key1...", "nvapi-key2...", "nvapi-key3..."],
  "model": "meta/llama-3.3-70b-instruct",
  "displayName": "Llama 3.3 70B Instruct",
  "providerName": "NVIDIA NIM",
  "lastUsedModel": "meta/llama-3.3-70b-instruct",
  "lastUsedDisplayName": "Llama 3.3 70B Instruct",
  "createdAt": "...",
  "updatedAt": "..."
}
```

**Backward compat**: if `apiKeys` is missing but `apiKey` exists (v1 config), treat as a single-element array.

## File: src/key_rotator.js — Subagent I (NEW)

Pure ES module. Zero deps. Manages a pool of API keys, rotates on errors.

Export:
- `class KeyRotator` with:
  - `constructor(keys: string[], options?)` — `options.maxRetriesPerKey` default 2, `options.retryDelayMs` default 500
  - `async callWithRotation(fn: (key, attempt) => Promise<T>)` — calls `fn` with the current key. If `fn` throws a `RotationError` OR returns a response with status in `{429, 503, 504}` (or any 5xx), retry up to `maxRetriesPerKey` times on the same key, then rotate to the next key. Resolves with the successful result. Throws `AllKeysExhaustedError` if every key fails.
  - `getCurrentKey()` — returns the current key (for logging)
  - `getKeyCount()` — returns total keys
  - `getStats()` — returns `{ currentKeyIndex, attemptsPerKey: {0: 2, 1: 1, ...}, rotations: 2, totalCalls: 7 }`

- `class RotationError extends Error` — thrown by `fn` when it wants the rotator to rotate. Auto-set when status is in the retry set.
- `class AllKeysExhaustedError extends Error` — thrown when all keys fail.

How `callWithRotation` decides to rotate:
1. `fn` returns an object with `.status` (number) → if status is 429/503/504/5xx → retry/rotate
2. `fn` throws `RotationError` → retry/rotate
3. `fn` throws any other error → propagate (don't rotate — could be a bug)
4. `fn` returns anything else → success, return it

Retry flow:
```
attempt 1, key 0 → fail (429)
attempt 2, key 0 → fail (429)  [maxRetriesPerKey reached]
attempt 1, key 1 → fail (504)
attempt 2, key 1 → fail (504)  [maxRetriesPerKey reached]
attempt 1, key 2 → success → return result
```

After `maxRetriesPerKey` failures on the last key, throw `AllKeysExhaustedError`.

Sleep `retryDelayMs` between retries (linear backoff is fine for v2).

## File: src/setup.js — Subagent H (UPGRADE)

Changes to the wizard flow:
1. After entering the first API key, ask: **"Add another API key? (y/N): "**
   - If yes: prompt for the key, append to list, ask again. Loop until user says no.
   - Save as `apiKeys: [...]` (array).
2. The connection test should use the FIRST key. If it fails, ask "Try next key? (Y/n):" if there are more keys.
3. Save `config.json` with the v2 shape (apiKeys array, plus `lastUsedModel` initially set to the chosen model).
4. Preserve `lastUsedModel` + `lastUsedDisplayName` from existing config when re-running setup (don't blow them away).
5. Update the banner / next-steps text to mention "you can add more keys later via the launcher menu".

## File: src/startup_menu.js — Subagent K (NEW)

Pure ES module. Zero deps. Interactive menu shown on every launcher start.

Export:
- `async function runStartupMenu(config)` — shows the menu, returns the (possibly modified) config object. May write to `config.json` if user changes anything.

Flow:
1. Load existing config (or run full setup if none).
2. Print:
   ```
   ╔══════════════════════════════════════════════╗
   ║   Claude Tamer                               ║
   ║   Last used: Llama 3.3 70B Instruct           ║
   ║   Provider:  NVIDIA NIM                        ║
   ║   Keys:      3 keys loaded                    ║
   ╚══════════════════════════════════════════════╝

   What do you want to do?
     1) Start with last model: Llama 3.3 70B Instruct   [default]
     2) Change model
     3) Add another API key
     4) Re-run full setup
     5) Exit
   Enter 1-5: 
   ```
3. Handle each choice:
   - **1 (default, also just Enter)**: keep `config.lastUsedModel`, proceed.
   - **2**: show the model list for the current provider, pick one, update `config.lastUsedModel` + `lastUsedDisplayName`, save `config.json`, proceed.
   - **3**: prompt for new API key, append to `config.apiKeys`, save `config.json`, return to menu.
   - **4**: call `runSetup({ force: true })`, reload config, return to menu.
   - **5**: exit (return `null` to signal launcher to abort).
4. Return the updated config (or `null` if user exited).

Edge cases:
- If `config.lastUsedModel` is missing (v1 config or first run), default to `config.model`.
- If `config.apiKeys` is missing, treat as `[config.apiKey]`.

## File: src/nim_client.js — Subagent J (UPGRADE)

Change `callNim(pathSuffix, body, { stream })` to accept a `key` parameter:
- `callNim(pathSuffix, body, { stream, key })` — uses the provided `key` for the `Authorization: Bearer` header. If `key` is undefined, fall back to `settings.nimApiKey` (legacy).
- Return the raw `fetch` Response.

The retry/rotation logic moves to a new function `callNimWithRotation(pathSuffix, body, { stream, rotator })`:
- Uses the provided `KeyRotator` instance.
- Calls `rotator.callWithRotation(async (key) => callNim(pathSuffix, body, { stream, key }))`.
- Returns the Response.

## File: src/server.js — Subagent J (UPGRADE)

Changes:
1. On startup, build a `KeyRotator` from `settings.nimApiKey` (split on `||` if multiple) OR from the multi-key array in config.
2. Replace `callNim(url, openaiBody, { stream })` calls with `callNimWithRotation(url, openaiBody, { stream, rotator })`.
3. Add a module-level `currentModel` variable (defaults to `settings.nimDefaultModel`).
4. New endpoints:
   - `GET /admin` — tiny HTML page with:
     - Current model + provider + key count
     - A dropdown to change model (lists all models for current provider)
     - A "Switch model" button → POSTs to `/admin/model`
     - A "Add API key" form → POSTs to `/admin/key`
     - Auto-refresh every 5s
   - `POST /admin/model` with body `{model}` — updates `currentModel` + persists to `config.json`'s `lastUsedModel` + `lastUsedDisplayName`. Returns `{ok:true, model, displayName}`.
   - `POST /admin/key` with body `{key}` — appends to the rotator's key list + persists to `config.json`'s `apiKeys`. Returns `{ok:true, keyCount}`.
   - `GET /admin/state` — returns JSON `{model, displayName, provider, keyCount, rotatorStats}`.
5. `resolveModel()` should now return `currentModel` instead of `settings.nimDefaultModel`.
6. After a successful (non-error) response from NIM, update `config.json`'s `lastUsedModel` field (debounced — don't write on every request, just track in-memory and write on shutdown).

## File: src/launch.js — Subagent L (UPGRADE)

Changes:
1. Before starting the server, call `runStartupMenu(config)` (instead of skipping straight to server start when config exists).
2. If `runStartupMenu` returns `null` (user picked Exit), abort.
3. The startup menu may have updated `config.json` — re-read it before building the server env.
4. Pass the (possibly updated) `apiKeys` array to the server via env var `NIM_API_KEYS` (pipe-separated). Server reads this on startup.
5. After the server is up + claude is launched, the launcher prints a hint:
   ```
   💡 To change model or add keys while Claude Code is running,
      open http://127.0.0.1:8082/admin in your browser.
   ```
6. The launcher watches `config.json` for changes (fs.watch) — if the file changes, it doesn't restart the server (the server picks up changes itself via the admin endpoints).

## File: src/config.js — UPGRADE BY MAIN AGENT

Add:
- `loadConfigJson()` — read `config.json` if it exists.
- New `Settings` field `nimApiKeys` (array, parsed from `NIM_API_KEYS` env var if set, otherwise from `config.json`'s `apiKeys`, otherwise fallback to `[nimApiKey]`).
- New `Settings` field `lastUsedModel` (from `config.json`).
- New method `persistConfigField(fieldName, value)` — read config.json, update one field, write back. Used by the admin endpoints.

## Test additions (test/test.js) — MAIN AGENT

- KeyRotator: 3 keys, first 2 fail with 429, third succeeds → expect success
- KeyRotator: all keys fail → expect AllKeysExhaustedError
- KeyRotator: 5xx triggers rotation, 4xx (non-429) doesn't
