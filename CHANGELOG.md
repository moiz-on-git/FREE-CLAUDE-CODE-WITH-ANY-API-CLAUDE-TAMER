# Changelog

All notable changes to Claude Tamer are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **GLM 5.2 support on NVIDIA NIM** — added `z-ai/glm-5.2` to the NIM provider catalog. GLM 5.2 is Z.ai's latest flagship LLM, designed for long-horizon reasoning, agentic workflows, and coding tasks, with a 1M-token context window. Available at `https://build.nvidia.com/z-ai/glm-5.2` (NVIDIA NIM endpoint: `https://integrate.api.nvidia.com/v1`). Catalogued with `intelligenceIndex: 93`, `supportsTools: true`, `contextWindow: 1,000,000`. NIM provider now ships 14 models (was 13).

### Changed
- **GLM 5.1 NIM note updated** — removed the stale "GLM 5.2 is not yet on NIM, use OpenRouter for 5.2" warning from the `z-ai/glm-5.1` catalog entry. Replaced with a note that GLM 5.1 has been succeeded by GLM 5.2 on NIM.
- **OpenRouter `zai-org/glm-5.2` context window corrected** — bumped from `200,000` to `1,000,000` to reflect the actual GLM 5.2 spec (Z.ai extended the context length from 200K to 1M for 5.2). Also added a cross-reference note pointing to the new NIM entry.
- **README recommended-models table fixed** — the NIM row for GLM 5.2 previously listed the wrong model ID (`zai-org/glm-5.2`, which is the OpenRouter slug). Corrected to the NIM ID `z-ai/glm-5.2` and updated the description to highlight the 1M-token context, long-horizon reasoning, and agentic coding strengths.

## [1.0.0] — 2026-06-25

### Added
- **Initial release** as "Claude Tamer" (formerly `nim-claude-bridge`).
- **8 supported providers**: NVIDIA NIM, OpenRouter, Groq, Together AI, Fireworks AI, Cerebras, OpenAI direct, Ollama (local).
- **61 pre-configured models** across all providers, including: Llama 3.3 70B, Llama 3.1 405B, GLM 5.2, GLM 5.1, DeepSeek V4 Pro, DeepSeek V4, DeepSeek R1, Kimi K2.6, MiniMax M3, Qwen 2.5 Coder 32B, Mixtral 8x22B, Gemma 2 27B, Claude Fable 5 (max), Claude Opus 4.8, GPT-5.5, OpenAI Codex, Gemini 3.1 Pro, Composer 2.5 Fast, and many more.
- **Interactive first-run setup wizard** — pick provider → enter API key → pick model → optional connection test → save to `config.json` (mode 0600 on POSIX).
- **One-command launcher** (`src/launch.js`) — orchestrates setup → bridge → claude with a single `./run.sh` / `run.bat` command.
- **Two run modes**:
  - Mode 1 (Direct Launch): launcher spawns `claude` in the current directory with env vars set automatically.
  - Mode 2 (Manual Bridge): launcher runs the bridge in the foreground; user runs `claude` themselves from any directory.
- **Interactive menu** after bridge startup — choose "bridge only" or "launch claude" each run.
- **CLI flags**: `--setup` (force wizard), `--bridge` (no menu, just bridge), `--claude` (no menu, bridge + claude).
- **Pre-flight `claude` install check** — warns if Claude Code CLI isn't on PATH; falls back to bridge-only mode.
- **Full Anthropic Messages API compatibility**:
  - Streaming SSE translation (OpenAI chunks → Anthropic events)
  - Tool calling / function use (tool_use + tool_result round-trips)
  - Image inputs (base64 + URL)
  - System prompts (string OR array of text blocks)
  - Tool choice variants (`auto`, `any`, `{type:"tool",name}`)
- **Tolerant SSE parser** — handles three real-world SSE separator formats:
  1. Standard `\n\n` (OpenAI, OpenRouter, Groq, etc.)
  2. Single `\n` (NVIDIA NIM's spec violation)
  3. Fully concatenated JSON objects with no separator (NIM's worse violation) — handled via brace-depth-tracking extractor
- **Zero npm dependencies** — pure Node.js 18+ built-ins only.
- **Cross-platform** — Windows (`run.bat`), macOS/Linux (`run.sh`).
- **Comprehensive README** with both run modes documented in detail.
- **MIT license**.
- **Pure-Node test suite** (9 tests, zero deps, no API key required).

### Fixed (during development)
- Windows entry-point bug: `import.meta.url` vs `process.argv[1]` string comparison never matched on Windows, causing `node src/server.js` to exit silently. Fixed via `pathToFileURL`.
- `run.bat` `.env` parser fragility — simplified to delegate `.env` loading to `config.js`.
- SSE parser hanging on NIM's single-`\n` separator — added tolerant splitter.
- SSE parser failing on NIM's concatenated JSON objects — added brace-depth-tracking fallback extractor.
- Connection test timing out on slow NIM reasoning models — bumped timeout from 15s to 60s and improved payload (clearer prompt, `max_tokens:16`, `temperature:0`).

### Renamed
- Project renamed from `nim-claude-bridge` → `claude-tamer`. Updated all user-facing strings (banners, wizard, README, package.json, HTML landing page) while keeping env var names (`NIM_API_KEY`, `NIM_BASE_URL`, etc.) unchanged for backward compatibility.

### Project Structure
```
claude-tamer/
├── README.md
├── LICENSE
├── CHANGELOG.md
├── package.json
├── .env.example
├── .gitignore
├── run.sh
├── run.bat
├── src/
│   ├── config.js
│   ├── catalog.js
│   ├── setup.js
│   ├── launch.js
│   ├── server.js
│   ├── translator.js
│   ├── streaming.js
│   └── nim_client.js
├── test/
│   └── test.js
├── CONTRACT.md
└── CONTRACT-ADDENDUM.md
```
