# Contract Addendum — Multi-Provider + Setup Wizard + Auto-Launch

This extends `CONTRACT.md` for the new "choose provider + model" + "auto-launch claude" feature. New modules listed below. Existing modules (`translator.js`, `streaming.js`, `nim_client.js`, `server.js`) keep their contracts but `config.js` and the run scripts change behavior.

## Goals
1. Support multiple OpenAI-compatible providers (NVIDIA NIM, OpenRouter, Groq, Together AI, Fireworks AI, local Ollama).
2. First-run interactive wizard — pick provider → enter API key → pick model. Persisted to `config.json`.
3. Single-command launch: `run.sh` / `run.bat` starts the bridge AND launches `claude` with env vars set automatically. No manual `set ANTHROPIC_BASE_URL=...` anymore.
4. Backward compatible: if `config.json` doesn't exist but `.env` does, the server still works the old way.

## File: src/catalog.js — Subagent E

Pure data module. Exports:

- `PROVIDERS` — array of provider objects:
  ```js
  {
    id: "nim",                       // short id, used in config.json
    name: "NVIDIA NIM",              // display name
    baseUrl: "https://integrate.api.nvidia.com/v1",
    signupUrl: "https://build.nvidia.com/",
    apiKeyEnvVar: "NIM_API_KEY",     // legacy env var name
    description: "NVIDIA-hosted open models (Llama, Mixtral, Qwen, etc.)",
    needsApiKey: true,               // false for local Ollama
    models: [
      {
        id: "meta/llama-3.3-70b-instruct",
        displayName: "Llama 3.3 70B Instruct",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 78,       // 0-100, rough public-benchmark-based score
        notes: "Strong general-purpose model"
      },
      // ... more
    ]
  }
  ```

- `findProvider(id)` → provider object or undefined
- `findModel(providerId, modelId)` → model object or undefined
- `listProviders()` → array of `{id, name, description, needsApiKey, modelCount}`
- `DEFAULT_PROVIDER_ID = "nim"`

Providers to include (all OpenAI-compatible, so the existing translator works unchanged):

| id | name | baseUrl | signupUrl |
|---|---|---|---|
| nim | NVIDIA NIM | https://integrate.api.nvidia.com/v1 | https://build.nvidia.com/ |
| openrouter | OpenRouter | https://openrouter.ai/api/v1 | https://openrouter.ai/keys |
| groq | Groq | https://api.groq.com/openai/v1 | https://console.groq.com/keys |
| together | Together AI | https://api.together.xyz/v1 | https://api.together.ai/settings/api-keys |
| fireworks | Fireworks AI | https://api.fireworks.ai/inference/v1 | https://fireworks.ai/account/api-keys |
| cerebras | Cerebras | https://api.cerebras.ai/v1 | https://cloud.cerebras.ai/ |
| openai | OpenAI (direct) | https://api.openai.com/v1 | https://platform.openai.com/api-keys |
| ollama | Ollama (local) | http://localhost:11434/v1 | (none — runs locally) |

Models to include per provider (use real, currently-available model IDs; aim for 4-8 models per provider). Example for NIM:
- meta/llama-3.3-70b-instruct (intel 78, tools yes)
- meta/llama-3.1-405b-instruct (intel 84, tools yes)
- meta/llama-3.1-8b-instruct (intel 65, tools yes)
- mistralai/mixtral-8x22b-instruct (intel 75, tools yes)
- qwen/qwen2.5-coder-32b-instruct (intel 80, tools yes, notes "Best for coding")
- nvidia/llama-3.1-nemotron-70b-instruct (intel 79, tools yes)
- deepseek-ai/deepseek-r1 (intel 86, tools no, notes "Reasoning model")
- google/gemma-2-27b (intel 70, tools no)

For OpenRouter, include popular models (with the `provider/model` naming OpenRouter uses):
- anthropic/claude-3.5-sonnet (intel 92, tools yes)
- anthropic/claude-3.5-haiku (intel 80, tools yes)
- openai/gpt-4o (intel 90, tools yes)
- openai/gpt-4o-mini (intel 78, tools yes)
- google/gemini-flash-1.5 (intel 82, tools yes)
- meta-llama/llama-3.3-70b-instruct (intel 78, tools yes)
- qwen/qwen-2.5-72b-instruct (intel 80, tools yes)
- deepseek/deepseek-r1 (intel 86, tools yes)
- mistralai/mistral-large (intel 84, tools yes)

For Groq:
- llama-3.3-70b-versatile (intel 78, tools yes, notes "Ultra fast")
- llama-3.1-8b-instant (intel 65, tools yes, notes "Fastest")
- mixtral-8x7b-32768 (intel 72, tools yes)
- gemma2-9b-it (intel 68, tools no)

For Together AI:
- meta-llama/Llama-3.3-70B-Instruct-Turbo (intel 78, tools yes)
- Qwen/Qwen2.5-72B-Instruct-Turbo (intel 80, tools yes)
- deepseek-ai/DeepSeek-R1 (intel 86, tools yes)
- mistralai/Mistral-7B-Instruct-v0.3 (intel 65, tools yes)

For Fireworks:
- accounts/fireworks/models/llama-v3p3-70b-instruct (intel 78, tools yes)
- accounts/fireworks/models/qwen2p5-72b-instruct (intel 80, tools yes)
- accounts/fireworks/models/deepseek-r1 (intel 86, tools yes)

For Cerebras:
- llama-3.3-70b (intel 78, tools yes, notes "Fastest inference")
- llama3.1-8b (intel 65, tools yes)

For OpenAI direct:
- gpt-4o (intel 90, tools yes)
- gpt-4o-mini (intel 78, tools yes)
- o1 (intel 92, tools no, notes "Reasoning")
- o3-mini (intel 88, tools yes)

For Ollama (needsApiKey: false):
- llama3.3 (intel 78, tools yes)
- qwen2.5-coder:32b (intel 80, tools yes)
- mistral (intel 72, tools yes)
- gemma2 (intel 70, tools no)
- deepseek-r1 (intel 86, tools no)

Sort each provider's models by `intelligenceIndex` descending.

## File: src/setup.js — Subagent F

Interactive first-run wizard using Node's built-in `readline/promises`. Pure ESM, zero deps.

Export:
- `runSetup({ force })` — async function. If `force` is false and `config.json` exists, returns existing config without prompting. Otherwise runs the wizard.

Wizard flow:
1. Clear screen, print ASCII banner:
   ```
   ╔══════════════════════════════════════════════╗
   ║   NIM ↔ Claude Bridge — First-time setup      ║
   ╚══════════════════════════════════════════════╝
   ```
2. Print "Pick a provider:" then numbered list:
   ```
    1) NVIDIA NIM         — NVIDIA-hosted open models (Llama, Mixtral, Qwen)
    2) OpenRouter         — One key, hundreds of models (Claude, GPT, Gemini)
    3) Groq               — Ultra-fast Llama inference
    4) Together AI        — Hosted open models
    5) Fireworks AI       — Fast open-model inference
    6) Cerebras           — Fastest inference (Llama 3.3)
    7) OpenAI (direct)    — GPT-4o, o1, o3-mini
    8) Ollama (local)     — Run models locally, no API key needed
   ```
   Read user choice via readline. Validate 1-N.
3. Print: "Sign up for an API key at: <signupUrl>" (skip if Ollama)
   Then prompt: "Paste your API key: " — read line. For Ollama, skip this step.
   Store as `apiKey`.
4. Print "Pick a model:" then numbered list of that provider's models sorted by intel desc:
   ```
    1) [78] Llama 3.3 70B Instruct           — Strong general-purpose (tools ✓)
    2) [65] Llama 3.1 8B Instruct             — Fastest (tools ✓)
    ...
   ```
   Show intelligence index in brackets, displayName, notes, and a tools indicator.
   Read choice.
5. Optional connection test: "Test connection now? (Y/n): "
   If yes, send a tiny request: `POST <baseUrl>/chat/completions` with `{model, messages:[{role:"user",content:"hi"}], max_tokens:1}`. Show ✓ "OK — got response in 1.2s" or ✗ "Failed: <error>". Don't abort on failure — ask "Save config anyway? (Y/n):".
6. Save `config.json`:
   ```json
   {
     "provider": "nim",
     "apiKey": "nvapi-...",
     "model": "meta/llama-3.3-70b-instruct",
     "displayName": "Llama 3.3 70B Instruct",
     "createdAt": "2026-06-25T10:00:00.000Z",
     "updatedAt": "2026-06-25T10:00:00.000Z"
   }
   ```
   Path: same dir as `config.js`'s PROJECT_ROOT (use `path.join(PROJECT_ROOT, "config.json")`).
   Set file mode 0600 on POSIX (best-effort on Windows).
7. Return the config object.

Robustness:
- Ctrl+C at any prompt → exit cleanly with message "Setup cancelled."
- Invalid number → re-prompt.
- Empty API key (non-Ollama) → re-prompt.
- Use `readline/promises` (Node 18+).
- All prints via console.log/console.error. ANSI colors optional but nice (use `\x1b[36m` etc.).
- Add JSDoc.

## File: src/launch.js — Subagent G

The new main entry point. Orchestrates: setup → start server → launch claude.

Export:
- `main()` — async, returns exit code.

Flow:
1. Resolve PROJECT_ROOT (same as config.js).
2. If `config.json` doesn't exist OR `--setup` flag passed:
   - `await runSetup({ force: true })`
3. Load `config.json`. If load fails (corrupt/missing), re-run setup.
4. Build env for the server child process:
   - Inherit current `process.env`.
   - Set `NIM_API_KEY` = config.apiKey (or "" for Ollama)
   - Set `NIM_BASE_URL` = provider.baseUrl (looked up from catalog by config.provider)
   - Set `NIM_DEFAULT_MODEL` = config.model
   - Set `MODEL_MAP` = a synthetic mapping that maps EVERY Anthropic model name to config.model (so whatever Claude Code asks for, it gets the chosen model). Use the standard Claude model names list.
   - Set `PORT` from env or "8082"
   - Set `HOST` from env or "127.0.0.1"
   - Set `LOG_LEVEL` from env or "INFO"
5. Spawn `node src/server.js` as a child process:
   - `cwd: PROJECT_ROOT`
   - `stdio: ["ignore", "pipe", "pipe"]` (capture stdout/stderr for logging)
   - On Windows: `shell: false` (just spawn node directly)
   - Store child PID for cleanup.
6. Poll `http://127.0.0.1:<port>/health` every 200ms, max 10 sec.
   - On 200: proceed.
   - On timeout: print server's captured stderr, exit with code 1.
7. Print to user:
   ```
   ╔══════════════════════════════════════════════╗
   ║  Bridge is up. Launching Claude Code...       ║
   ║  Provider: NVIDIA NIM                          ║
   ║  Model:    Llama 3.3 70B Instruct              ║
   ║  Press Ctrl+C in this window to stop.          ║
   ╚══════════════════════════════════════════════╝
   ```
8. Spawn `claude` as child process with:
   - `cwd: process.cwd()` (current dir, not PROJECT_ROOT — user might want to use claude elsewhere)
   - `env: { ...process.env, ANTHROPIC_BASE_URL: "http://127.0.0.1:<port>", ANTHROPIC_AUTH_TOKEN: "anything" }`
   - `stdio: "inherit"` (so user interacts with claude directly)
   - On Windows: `shell: true` (because `claude` is `claude.cmd`)
   - On POSIX: `shell: false`
9. Wait for claude to exit (await child exit event).
10. Kill the server child process (SIGTERM, then SIGKILL after 2s if still alive).
11. Exit with claude's exit code.

Robustness:
- On `SIGINT` (Ctrl+C in launcher window): kill claude + server, exit 130.
- On `SIGTERM`: same.
- On claude spawn error (e.g. `claude` not installed): print "claude command not found. Install Claude Code first: https://claude.com/claude-code", kill server, exit 1.
- On server spawn error: print error, exit 1.
- Forward server's stderr to console (so user sees NIM errors in real time).
- Buffer/throttle server stdout to avoid flooding (only print lines that look like errors or our own log lines).

Entry-point check at bottom:
```js
import { pathToFileURL } from "node:url";
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code ?? 0));
}
export { main };
```

## File: src/config.js — UPDATED BY MAIN AGENT

The Settings class needs to additionally support loading from `config.json`:

- Add `loadConfigJson()` — reads `config.json` from PROJECT_ROOT. Returns parsed object or null.
- In `Settings` constructor: if `config.json` exists, use it to populate `nimApiKey`, `nimBaseUrl` (via catalog lookup of `config.provider`), `nimDefaultModel` (`config.model`). Env vars still override (for power users).
- `checkRequired()` unchanged — still checks `nimApiKey` is non-empty (Ollama is the exception: if provider is "ollama", allow empty key).
- New method: `getProviderInfo()` — returns `{id, name, displayName}` from catalog based on loaded config.

## File: run.sh — UPDATED BY MAIN AGENT

```bash
#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
exec node src/launch.js "$@"
```

## File: run.bat — UPDATED BY MAIN AGENT

```bat
@echo off
cd /d "%~dp0"
node src\launch.js %*
pause
```

The `pause` keeps the window open if there's an error so the user can read it.

## File: src/server.js — UNCHANGED

No changes needed. The server still reads from `settings` (which now also loads `config.json`).

## File: test/test.js — UPDATED BY MAIN AGENT

Add tests for:
- `catalog.js`: providers exist, findProvider works, every provider has at least 4 models, model intelligenceIndex is 0-100.
- `setup.js`: hard to test interactively — skip or only test that `runSetup({force:false})` returns existing config without prompting when config.json exists.
- `launch.js`: hard to test (spawns processes) — skip.

## Backward compatibility

- If user has `.env` but no `config.json`: server still works (env vars loaded as before). `run.sh`/`run.bat` will run setup wizard on first launch though — to avoid that, the launcher should check: if `.env` exists AND `NIM_API_KEY` is set in env, skip setup wizard and go straight to server+claude launch using env-based config. (This preserves the old workflow for existing users.)
- If neither exists: run setup wizard.

So launcher logic:
```
if config.json exists:
  use config.json
elif NIM_API_KEY in process.env OR .env file with NIM_API_KEY exists:
  use env-based config (legacy mode), skip wizard
else:
  run setup wizard
```
