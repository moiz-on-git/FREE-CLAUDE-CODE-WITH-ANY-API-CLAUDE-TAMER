# 🎯 Claude Tamer — Run Claude Code with ANY LLM API

> **Tame any LLM (NVIDIA NIM, OpenRouter, Groq, OpenAI, Together, Fireworks, Cerebras, Ollama) to power Claude Code — zero npm dependencies, one-command setup, interactive model picker.**

[![Node.js](https://img.shields.io/badge/node-%3E%3D18-brightgreen)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-blue)](package.json)

Claude Code is Anthropic's official agentic coding CLI — but it only talks to Anthropic's API. **Claude Tamer** is a tiny local proxy that pretends to be the Anthropic API, translates requests on the fly, and forwards them to any OpenAI-compatible LLM provider. Claude Code thinks it's talking to Anthropic; in reality it's talking to Llama 3.3, GLM 5.2, DeepSeek V4, GPT-5.5, or whatever else you pick.

---

## 📑 Table of Contents

- [✨ Features](#-features)
- [📦 Dependencies](#-dependencies)
- [🚀 Quick Start](#-quick-start)
- [🏃 How to Run](#-how-to-run)
  - [Mode 1: Direct Launch (Recommended)](#mode-1-direct-launch-recommended)
  - [Mode 2: Manual Bridge + Claude Code](#mode-2-manual-bridge--claude-code)
  - [CLI Flags](#cli-flags)
- [🔌 Supported Providers](#-supported-providers)
- [⚙️ Configuration](#️-configuration)
- [🏗️ How It Works](#️-how-it-works)
- [🧪 Testing](#-testing)
- [🛠️ Troubleshooting](#️-troubleshooting)
- [📁 Project Structure](#-project-structure)
- [🤝 Contributing](#-contributing)
- [📄 License](#-license)
- [⚖️ Disclaimer](#-disclaimer)

---

## ✨ Features

- **8 supported providers** — NVIDIA NIM, OpenRouter, Groq, Together AI, Fireworks AI, Cerebras, OpenAI direct, and local Ollama
- **61 pre-configured models** across all providers (Llama 3.3, GLM 5.2, DeepSeek V4, Kimi K2.6, MiniMax M3, GPT-5.5, Claude Opus 4.8, Gemini 3.1 Pro, and many more)
- **Interactive first-run wizard** — pick provider → paste API key → pick model → optional connection test → done. No file editing.
- **Multi-key rotation** — enter multiple API keys for a provider; the bridge automatically retries + rotates to the next key on 429/503/504/5xx errors. Transparent to Claude Code.
- **Per-startup menu** — every launch shows: "Use last model? / Change model / Add API key / Re-run setup / Exit". Your last-used model is the default.
- **Runtime model switching** — change the active model OR add API keys while Claude Code is running, via a tiny admin web UI at `http://127.0.0.1:<port>/admin`. No restart needed.
- **Two run modes** — let the launcher spawn `claude` for you, OR run the bridge in the foreground and launch `claude` yourself from any directory
- **Streaming + tool use** — full Anthropic Messages API compatibility including SSE streaming, function calling, image inputs, and tool_result round-trips
- **Zero npm dependencies** — pure Node.js 18+ built-ins. No `npm install` step. Just download and run.
- **Cross-platform** — works on Windows, macOS, and Linux
- **Auto-recovery** — tolerant SSE parser handles providers that violate the OpenAI spec (NVIDIA NIM sends malformed SSE; we handle it gracefully)

---

## 📦 Dependencies

### Runtime Requirements

| Requirement | Version | Why |
|---|---|---|
| **[Node.js](https://nodejs.org/)** | 18.0 or newer | Uses built-in `fetch`, `ReadableStream`, `readline/promises`, `pathToFileURL` — all added in Node 18 |
| **[Claude Code CLI](https://claude.com/claude-code)** (optional) | any recent version | Only needed if you want the launcher to auto-spawn `claude` for you. Install with `npm install -g @anthropic-ai/claude-code` |

### npm Dependencies

**None.** 🎉

The project deliberately uses only Node.js built-in modules:
- `node:child_process` — spawning the bridge server and `claude` CLI
- `node:fs` — reading/writing `config.json`
- `node:path` — cross-platform path handling
- `node:http` — the HTTP server (no Express)
- `node:url` — `pathToFileURL` for Windows-safe entry-point checks
- `node:readline/promises` — interactive setup wizard
- `node:stream` — streaming SSE translation
- Built-in `fetch` (Node 18+) — upstream HTTP calls

This means:
- ✅ No `npm install` step — just unzip and run
- ✅ No supply-chain risk from third-party packages
- ✅ No version conflicts
- ✅ Tiny download (~57 KB zipped)

---

## 🚀 Quick Start

**Three steps to a working setup:**

```bash
# 1. Download and unzip
unzip claude-tamer.zip && cd claude-tamer

# 2. Run the launcher (first run triggers setup wizard)
./run.sh         # Mac/Linux
# OR
run.bat          # Windows (double-click or run from CMD)

# 3. Follow the wizard prompts:
#    - Pick a provider (1-8)
#    - Paste your API key
#    - Pick a model
#    - Optional: test connection
#    - Done! Choose to launch Claude Code or just run the bridge.
```

---

## 🏃 How to Run

Claude Tamer supports **two ways to use it**, depending on your workflow.

### Mode 1: Direct Launch (Recommended)

The launcher does everything for you: starts the bridge, waits for it to be healthy, then spawns `claude` in your current directory with the right environment variables already set.

**When to use:** You want the simplest possible experience — one command and you're in Claude Code.

**Steps:**

1. **Open a terminal** in the `claude-tamer` folder

2. **Run the launcher:**
   ```bash
   # Mac/Linux
   ./run.sh

   # Windows (CMD)
   run.bat

   # Windows (PowerShell)
   .\run.bat
   ```

3. **First run only — setup wizard appears:**
   ```
   ╔══════════════════════════════════════════════╗
   ║   Claude Tamer — First-time setup             ║
   ║   Tame any LLM to power Claude Code           ║
   ╚══════════════════════════════════════════════╝

   Pick a provider:
     1) NVIDIA NIM — NVIDIA-hosted open models (Llama, Mixtral, Qwen)
     2) OpenRouter — One key, hundreds of models (Claude, GPT, Gemini)
     3) Groq — Ultra-fast Llama inference
     4) Together AI — Hosted open models
     5) Fireworks AI — Fast open-model inference
     6) Cerebras — Fastest inference (Llama 3.3)
     7) OpenAI (direct) — GPT-4o, o1, o3-mini
     8) Ollama (local) — Run models locally, no API key needed
   Enter a number 1-8: 1

   Sign up for an API key at: https://build.nvidia.com/
   Paste your API key: nvapi-xxxxxxxxxxxxxxxx

   Pick a model:
     1) [92] DeepSeek V4 Pro — Latest DeepSeek flagship reasoning + coding model (tools ✓)
     2) [90] DeepSeek V4 — Latest DeepSeek general-purpose model (tools ✓)
     3) [88] GLM 5.2 — Z.ai flagship — strong reasoning + multilingual (tools ✓)
     ...
   Enter a number 1-14: 5

   Test connection now? (Y/n): y
   ✓ OK — got response in 2.1s
   ✓ Saved to config.json
   ```

4. **After setup, the launcher starts the bridge and asks what to do:**
   ```
   ╔══════════════════════════════════════════════╗
   ║  Claude Tamer is up. Ready to tame...         ║
   ║  Provider: NVIDIA NIM                          ║
   ║  Model:    Llama 3.3 70B Instruct              ║
   ║  URL:      http://127.0.0.1:8082               ║
   ║  Press Ctrl+C in this window to stop.          ║
   ╚══════════════════════════════════════════════╝

   What do you want to do?
     1) Keep the bridge running only (no Claude Code)
     2) Launch Claude Code in this directory
   Enter 1 or 2 [default: 2]:
   ```

5. **Pick `2` (or just press Enter)** to launch Claude Code. The launcher spawns `claude` in your current directory with `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` already set.

6. **Use Claude Code normally.** When you exit (`/exit` or Ctrl+C), the bridge stops automatically.

---

### Mode 2: Manual Bridge + Claude Code

Run the bridge as a long-lived foreground process, then launch `claude` yourself from any directory you want. Useful if you work on multiple projects and want one persistent bridge serving all of them.

**When to use:**
- You want to run `claude` from different directories without restarting the bridge each time
- You want to see live bridge logs in a dedicated window
- You're debugging an issue and want to watch the request/response traffic
- You don't have `claude` installed yet but want to verify the bridge works

**Steps:**

1. **Terminal 1 — start the bridge:**
   ```bash
   # Mac/Linux
   ./run.sh --bridge

   # Windows
   run.bat --bridge
   ```

   The `--bridge` flag skips the menu and starts the server in the foreground. You'll see:
   ```
   ╔══════════════════════════════════════════════╗
   ║  Claude Tamer is up. Ready to tame...         ║
   ║  Provider: NVIDIA NIM                          ║
   ║  Model:    Llama 3.3 70B Instruct              ║
   ║  URL:      http://127.0.0.1:8082               ║
   ║  Press Ctrl+C in this window to stop.          ║
   ╚══════════════════════════════════════════════╝

   Claude Tamer running in foreground. Press Ctrl+C to stop.
   In another terminal, run Claude Code with:
     ANTHROPIC_BASE_URL=http://127.0.0.1:8082 \
     ANTHROPIC_AUTH_TOKEN=anything \
     claude
   ```

   **Leave this terminal open.** The bridge runs as long as this terminal is open.

2. **Terminal 2 — launch Claude Code from any directory:**
   ```bash
   # Navigate to wherever you want to work
   cd ~/my-project

   # Set the env vars (Mac/Linux)
   export ANTHROPIC_BASE_URL=http://127.0.0.1:8082
   export ANTHROPIC_AUTH_TOKEN=anything

   # Run claude
   claude
   ```

   **Windows (CMD):**
   ```cmd
   cd C:\Users\you\my-project
   set ANTHROPIC_BASE_URL=http://127.0.0.1:8082
   set ANTHROPIC_AUTH_TOKEN=anything
   claude
   ```

   **Windows (PowerShell):**
   ```powershell
   cd C:\Users\you\my-project
   $env:ANTHROPIC_BASE_URL = "http://127.0.0.1:8082"
   $env:ANTHROPIC_AUTH_TOKEN = "anything"
   claude
   ```

3. **You can run multiple `claude` sessions against the same bridge.** Open Terminal 3, set the same env vars, run `claude` again — both sessions share the bridge.

4. **To stop the bridge:** switch to Terminal 1 and press `Ctrl+C`.

---

### CLI Flags

All flags are optional. Combine them as needed.

| Flag | Effect |
|---|---|
| (none) | Run normally: setup wizard if needed, then ask whether to launch `claude` |
| `--setup` | Force re-run the setup wizard (change provider/model/key) |
| `--bridge` | Skip the menu, start the bridge in foreground (Mode 2) |
| `--claude` | Skip the menu, start the bridge AND launch `claude` (Mode 1, no prompt) |

**Examples:**
```bash
./run.sh                    # Normal interactive mode
./run.sh --bridge           # Just the bridge, foreground
./run.sh --claude           # Bridge + claude, no menu
./run.sh --setup            # Re-run setup wizard
```

---

## 🔀 Multi-Key Rotation & Runtime Switching

Claude Tamer v2 introduces three features that make it much more practical for real-world use, especially with free-tier APIs that have strict rate limits.

### Multi-Key Rotation

Free-tier API keys (especially NVIDIA NIM's) hit rate limits fast. Claude Tamer lets you enter **multiple API keys** for the same provider, and automatically rotates between them when one hits an error.

**How it works:**
1. During setup, after entering your first API key, you're asked "Add another API key? (y/N)" — keep saying yes and pasting keys to build up a pool.
2. When the bridge makes a request, it uses the current key.
3. If NIM returns **429 (rate limit)**, **503**, **504**, or any **5xx** error, the bridge:
   - Retries the same key (up to 2 attempts total)
   - If still failing, rotates to the next key in the pool
   - Continues rotating until one works, OR all keys are exhausted
4. All of this happens **transparently in the background** — Claude Code just sees a successful response.

**Example:** You have 3 NIM API keys. Key #1 hits its rate limit → bridge retries once → still 429 → rotates to key #2 → key #2 also rate-limited → rotates to key #3 → success. Claude Code never knows anything went wrong.

### Per-Startup Menu

Every time you run `./run.sh` (or `run.bat`), you see this menu BEFORE the bridge starts:

```
╔══════════════════════════════════════════════╗
║   Claude Tamer                               ║
║   Last used: GLM 5.2                          ║
║   Provider:  NVIDIA NIM                        ║
║   Keys:      3 keys loaded                    ║
╚══════════════════════════════════════════════╝

What do you want to do?
  1) Start with last model: GLM 5.2   [default]
  2) Change model
  3) Add another API key
  4) Re-run full setup
  5) Exit
Enter 1-5:
```

- **Option 1 (default — just press Enter):** Start with the last model you used. The bridge remembers your last-used model across sessions (stored in `config.json`'s `lastUsedModel` field).
- **Option 2:** Change the model for this session. Shows the model list for your current provider. Updates `lastUsedModel` so it becomes the new default next time.
- **Option 3:** Add another API key to your pool. Useful when you sign up for a new account and want to add its key without re-running the whole wizard.
- **Option 4:** Re-run the full setup wizard (change provider, re-enter all keys, etc.).
- **Option 5:** Exit without starting the bridge.

### Runtime Model Switching (Admin UI)

While Claude Code is running, you can change the active model OR add API keys **without restarting** — via a tiny admin web UI.

**Open `http://127.0.0.1:8082/admin` in your browser** (replace 8082 with your port if different). You'll see:

```
┌──────────────────────────────────────────────┐
│ Claude Tamer — Admin                          │
│                                               │
│ Current model: Llama 3.3 70B Instruct         │
│ Provider:      NVIDIA NIM                      │
│ Keys loaded:   3 (currently using key #1)     │
│                                               │
│ ─── Switch model ───                          │
│ [Llama 3.3 70B Instruct      ▼] [Switch]      │
│                                               │
│ ─── Add API key ───                           │
│ [paste key here______________] [Add]          │
│                                               │
│ (auto-refreshes every 5 seconds)              │
└──────────────────────────────────────────────┘
```

- **Switch model:** Pick from the dropdown (lists all models for your current provider) and click "Switch". The next request Claude Code makes will use the new model. The change is persisted to `config.json` so it sticks across restarts.
- **Add API key:** Paste a new key and click "Add". It's immediately added to the rotation pool. Persisted to `config.json`.

**Programmatic access** (for scripts):
- `GET /admin/state` → JSON `{model, displayName, provider, keyCount, currentKeyIndex, rotatorStats}`
- `POST /admin/model` with body `{"model":"<model-id>"}` → switches model
- `POST /admin/key` with body `{"key":"<api-key>"}` → adds key to pool

---

## 🔌 Supported Providers

Each provider is OpenAI-compatible — the bridge translates Anthropic format to OpenAI format and back, so any provider that speaks OpenAI works.

| Provider | Base URL | Get API Key | Best For |
|---|---|---|---|
| **NVIDIA NIM** | `https://integrate.api.nvidia.com/v1` | https://build.nvidia.com/ | Free credits, fast inference, latest open models (Llama 3.3, GLM 5.2, DeepSeek V4) |
| **OpenRouter** | `https://openrouter.ai/api/v1` | https://openrouter.ai/keys | One key for hundreds of models including Claude, GPT, Gemini, Llama |
| **Groq** | `https://api.groq.com/openai/v1` | https://console.groq.com/keys | Ultra-fast Llama inference (500+ tokens/sec) |
| **Together AI** | `https://api.together.xyz/v1` | https://api.together.ai/settings/api-keys | Hosted open models with fine-tuning |
| **Fireworks AI** | `https://api.fireworks.ai/inference/v1` | https://fireworks.ai/account/api-keys | Fast open-model inference |
| **Cerebras** | `https://api.cerebras.ai/v1` | https://cloud.cerebras.ai/ | Fastest inference (Llama 3.3 on Wafer-Scale Engine) |
| **OpenAI (direct)** | `https://api.openai.com/v1` | https://platform.openai.com/api-keys | GPT-4o, o1, o3-mini |
| **Ollama (local)** | `http://localhost:11434/v1` | (none — runs locally) | Free, private, offline |

### Curated Model Catalog

Each provider ships with a curated set of 4-9 popular models. Models are sorted by an "intelligence index" (0-100, rough public-benchmark-based score) and marked with whether they support tool calling (`✓`) — important for Claude Code's agentic features.

**Top picks for Claude Code (best experience → worst):**

| Provider | Model | Why |
|---|---|---|
| OpenRouter | `anthropic/claude-fable-5-max` | Actual Claude — closest to native Claude Code experience |
| OpenRouter | `openai/gpt-5.5-xhigh` | Strongest reasoning, supports tools |
| OpenRouter | `google/gemini-3.1-pro-high` | Massive 2M context window |
| NVIDIA NIM | `deepseek-ai/deepseek-v4-pro` | Best open-model for coding |
| NVIDIA NIM | `z-ai/glm-5.2` | Z.ai flagship — 1M-token context, long-horizon reasoning, agentic coding |
| NVIDIA NIM | `meta/llama-3.3-70b-instruct` | Solid general-purpose, fast |
| Groq | `llama-3.3-70b-versatile` | Cheapest + fastest for experimentation |

---

## ⚙️ Configuration

After the first run, all settings are stored in `config.json` (in the project folder). Example:

```json
{
  "provider": "nim",
  "apiKey": "nvapi-xxxxxxxxxxxxxxxx",
  "model": "meta/llama-3.3-70b-instruct",
  "displayName": "Llama 3.3 70B Instruct",
  "providerName": "NVIDIA NIM",
  "createdAt": "2026-06-25T10:00:00.000Z",
  "updatedAt": "2026-06-25T10:00:00.000Z"
}
```

**To change anything:** re-run the wizard with `./run.sh --setup`.

### Advanced: Environment Variable Overrides (Power-User Mode)

Prefer env vars over the wizard? Copy `.env.example` to `.env` and fill it in. The server reads these on startup:

| Variable | Default | Purpose |
|---|---|---|
| `NIM_API_KEY` | (none) | Required (unless using Ollama). Your provider's API key. |
| `NIM_BASE_URL` | `https://integrate.api.nvidia.com/v1` | Any OpenAI-compatible base URL |
| `NIM_DEFAULT_MODEL` | `meta/llama-3.3-70b-instruct` | Default model ID |
| `MODEL_MAP` | (built-in) | Map Anthropic model names to NIM model IDs |
| `PORT` | `8082` | Bridge listen port |
| `HOST` | `127.0.0.1` | Bind interface (use `0.0.0.0` to expose) |
| `REQUEST_TIMEOUT` | `600` | Upstream timeout in seconds |
| `LOG_LEVEL` | `INFO` | `DEBUG` / `INFO` / `WARNING` / `ERROR` |

**Note:** if `config.json` exists, it takes precedence over env vars. Delete `config.json` to revert to env-var mode.

### HTTP Endpoints

The bridge exposes these endpoints on `http://127.0.0.1:8082`:

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/messages` | Main Anthropic-compatible chat endpoint (streaming + non-streaming) |
| `GET` | `/v1/models` | Lists mapped models (Anthropic-ish format; Claude Code probes this on startup) |
| `GET` | `/health` | `{status:"ok", nimBaseUrl, defaultModel}` — used by the launcher's readiness check |
| `GET` | `/` | Small HTML landing page describing the bridge |
| `OPTIONS` | `*` | CORS preflight (allow all origins) |

---

## 🏗️ How It Works

```
┌──────────────┐    POST /v1/messages    ┌──────────────┐    POST /v1/chat/completions    ┌──────────────┐
│              │ ──────────────────────► │              │ ──────────────────────────────► │              │
│  Claude Code │  (Anthropic format)    │ Claude Tamer │  (OpenAI format)                │   Provider   │
│              │ ◄────────────────────── │   (bridge)   │ ◄────────────────────────────── │   (NIM/etc)  │
└──────────────┘  Anthropic-format SSE   └──────────────┘  OpenAI-format SSE / JSON       └──────────────┘
                  / JSON response                                                          
```

### Translation Layer

The bridge translates bidirectionally:

**Anthropic → OpenAI (request):**
- `system` (string OR array of text blocks) → single OpenAI `system` message
- `content` blocks (text, image, tool_use, tool_result) → OpenAI message content + `tool_calls`
- `tools[].input_schema` → `tools[].function.parameters`
- `tool_choice` variants → OpenAI equivalents (`any` → `required`)
- `max_tokens`, `temperature`, `top_p`, `stop_sequences` → pass through
- `top_k` → dropped (no OpenAI equivalent)

**OpenAI → Anthropic (response):**
- `finish_reason` mapping: `stop` → `end_turn` (or `tool_use` if tool_calls present), `length` → `max_tokens`, `tool_calls` → `tool_use`
- `choices[0].message.content` → `{type:"text", text}` block
- `message.tool_calls[]` → `{type:"tool_use", id, name, input}` blocks (arguments JSON-parsed)
- `usage.prompt_tokens` → `input_tokens`, `usage.completion_tokens` → `output_tokens`

### Streaming SSE Translation

For streaming requests (`stream: true`), the bridge translates OpenAI's SSE chunk format to Anthropic's SSE event format:

| OpenAI SSE | Anthropic SSE |
|---|---|
| (initial) | `message_start` |
| (after message_start) | `ping` |
| `delta.content` | `content_block_start` (text) + `content_block_delta` (text_delta) |
| `delta.tool_calls[].function.arguments` | `content_block_start` (tool_use) + `content_block_delta` (input_json_delta) |
| `finish_reason` | `content_block_stop` + `message_delta` (with stop_reason) + `message_stop` |
| `[DONE]` | `data: [DONE]` |

### Tolerant SSE Parser

Some providers (notably NVIDIA NIM) violate the OpenAI SSE spec by:
- Separating events with a single `\n` instead of `\n\n`
- Concatenating multiple JSON objects on a single `data:` line with no separator at all

The bridge's parser handles all three cases:
1. Standard SSE (`\n\n` separator) — used by OpenAI, OpenRouter, Groq, etc.
2. Single-`\n` separator (NIM's bug)
3. Fully concatenated JSON objects (NIM's worse bug) — handled via brace-depth-tracking extractor

---

## 🧪 Testing

The project includes a pure-Node test suite (no test framework, zero deps):

```bash
node test/test.js
```

Tests cover:
- `anthropicToOpenAI` — request translation (text, tools, images, tool_use/tool_result round-trips)
- `openAIToAnthropic` — response translation (text, tool_calls, finish_reason mapping)
- Streaming SSE translation (OpenAI chunks → Anthropic events)

Tests run without an API key. If `NIM_API_KEY` is set AND the bridge is running on `127.0.0.1:8082`, a live integration test also runs (otherwise skipped).

---

## 🛠️ Troubleshooting

### Setup Wizard Issues

| Symptom | Fix |
|---|---|
| `'node' is not recognized` | Install Node.js 18+ from https://nodejs.org/ (LTS version, just click Next through the installer) |
| `NIM_API_KEY is not set` | Run `./run.sh --setup` to (re)do the wizard |
| `run.bat` exits silently on Windows | Make sure Node.js is installed (`node --version` should print a version ≥ 18) |
| Connection test times out | Some NIM reasoning models (Kimi K2.6, DeepSeek R1) are slow on first call. The timeout is 60s — if it still fails, pick a faster model like Llama 3.3 70B |

### Runtime Issues

| Symptom | Fix |
|---|---|
| `claude command not found` | Install Claude Code: `npm install -g @anthropic-ai/claude-code` |
| 401 / 403 from provider | Wrong API key — re-run `./run.sh --setup` |
| 404 model not found | That model isn't available on your account. Re-run setup and pick a different model. |
| Tool use / agents not working | Some models don't support function calling — pick one marked `tools ✓` in the wizard |
| Claude Code feels slow | Try a faster provider (Groq, Cerebras) or a smaller model (Llama 3.1 8B) |
| Claude Code hangs on "Answering…" | Make sure you're on the latest Claude Tamer (the SSE parser was fixed to handle NIM's malformed responses) |
| Bridge crashes / weird errors | Set `LOG_LEVEL=DEBUG` and re-run; check the server stderr output in the launcher window |

### Verifying You're on the Latest Version

The startup banner should say **"Claude Tamer server running"** (not "NIM <-> Claude bridge running"). If you see the old name, you're running an old version — re-download and replace the folder.

### Common Provider Quirks

- **NVIDIA NIM:** Sends malformed SSE (events separated by single `\n`, sometimes multiple JSON objects concatenated on one line). The bridge handles this — if you see streaming warnings in the log, update to the latest version.
- **OpenRouter:** Some models require a `Referer` header (free tier). If you get 403s, check the OpenRouter dashboard for required headers.
- **Groq:** Has strict rate limits on free tier. If you get 429s, slow down or upgrade.
- **Ollama:** Must be running locally before you start Claude Tamer. Install from https://ollama.com/ and run `ollama pull llama3.3` first.

---

## 📁 Project Structure

```
claude-tamer/
├── README.md                    ← you are here
├── LICENSE                      ← MIT
├── CHANGELOG.md                 ← version history
├── package.json                 ← npm metadata (no deps)
├── .env.example                 ← template for env-var mode
├── .gitignore                   ← excludes config.json, .env, node_modules
├── run.sh                       ← Mac/Linux launcher
├── run.bat                      ← Windows launcher
├── src/
│   ├── config.js                ← settings loader (env + config.json)
│   ├── catalog.js               ← providers + models catalog (8 providers, 61 models)
│   ├── setup.js                 ← interactive first-run wizard
│   ├── launch.js                ← orchestrator (setup → bridge → claude)
│   ├── server.js                ← HTTP server (Anthropic-compatible endpoints)
│   ├── translator.js            ← Anthropic ↔ OpenAI format translation
│   ├── streaming.js             ← SSE streaming translation (with tolerant parser)
│   └── nim_client.js            ← fetch wrapper to upstream provider
├── test/
│   └── test.js                  ← pure-Node unit tests
├── CONTRACT.md                  ← module interface spec (for contributors)
└── CONTRACT-ADDENDUM.md         ← extension spec for multi-provider + launcher
```

---

## 🤝 Contributing

Contributions welcome! Please:

1. Fork the repo
2. Create a feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

### Adding a New Provider

1. Edit `src/catalog.js` — add an entry to the `PROVIDERS` array with the provider's `id`, `name`, `baseUrl`, `signupUrl`, and `models` array
2. Each model needs: `id`, `displayName`, `contextWindow`, `supportsTools`, `intelligenceIndex` (0-100), `notes`
3. Test with `node test/test.js`
4. Submit a PR

### Adding a New Model to an Existing Provider

1. Edit `src/catalog.js` — add the model object to the provider's `models` array
2. Models are auto-sorted by `intelligenceIndex` descending in the wizard
3. Submit a PR

---

## 📄 License

MIT — see [LICENSE](LICENSE).

---

## ⚖️ Disclaimer

**Not affiliated with Anthropic or NVIDIA.** Use at your own risk.

Claude Code is Anthropic's product; this project just lets you point it at a different backend. Quality of the Claude Code experience depends heavily on the underlying model:

- **Open models** (Llama 3.3 70B, GLM 5.2, DeepSeek V4) are decent but noticeably weaker than Claude at complex agentic tasks (multi-step tool use, long context, code refactoring).
- **For the best Claude Code experience**, use OpenRouter with `anthropic/claude-fable-5-max` or `openai/gpt-5.5-xhigh` — these are the actual frontier models.
- **For free experimentation**, NVIDIA NIM offers free credits and Groq has a generous free tier.

Respect each provider's terms of service and rate limits. Don't abuse free tiers.
