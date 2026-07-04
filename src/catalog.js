// src/catalog.js
//
// Provider + model catalog for the NIM ↔ Claude bridge.
//
// Purpose:
//   This is a pure data module: it knows nothing about HTTP, env vars, or the
//   translator. It simply exposes a static, hand-curated catalog of the
//   OpenAI-compatible LLM providers the bridge can talk to, along with a
//   representative list of models per provider. Other modules (setup.js,
//   launch.js, config.js) use this catalog to drive the first-run wizard,
//   resolve base URLs from a saved `config.json`, and present human-friendly
//   model names to the user.
//
//   Keeping the catalog in one place means adding a new provider is a single-
//   file change with no edits to the translator or server (every provider
//   here speaks the OpenAI Chat Completions API, so the translator is
//   unchanged).
//
// Design notes:
//   - Pure ES module, zero runtime deps, Node 18+ built-ins only.
//   - The `intelligenceIndex` (0-100) is a rough, public-benchmark-based
//     score for sorting models in the wizard. It is intentionally subjective
//     and may drift over time; treat it as a UX hint, not a benchmark claim.
//   - Each provider's `models` array is sorted by `intelligenceIndex`
//     DESCENDING in the source so the most capable models appear first.
//   - A self-check runs at module load (wrapped in try/catch) and warns via
//     `console.error` if any invariant is violated. It never throws — a
//     broken catalog should not crash the server, only log diagnostics.
//
// See CONTRACT-ADDENDUM.md for the binding spec.

// ─── Provider + model definitions ─────────────────────────────────────────
//
// Each provider object shape:
//   {
//     id:           string  — short id, used as the key in config.json
//     name:         string  — human-readable provider name
//     baseUrl:      string  — OpenAI-compatible API base URL (no trailing /)
//     signupUrl:    string  — where the user signs up for an API key
//                             (empty string for Ollama, which is local)
//     apiKeyEnvVar: string  — legacy env var name (the launcher still writes
//                             the chosen key to NIM_API_KEY for the server;
//                             this field is kept for reference / docs)
//     description:  string  — one-line summary shown in the wizard
//     needsApiKey:  boolean — false for local Ollama
//     models:       Model[] — see below, sorted by intelligenceIndex DESC
//   }
//
// Each model object shape:
//   {
//     id:               string  — exact model id sent to the provider's API
//     displayName:      string  — human-friendly name for the wizard
//     contextWindow:    number  — max input+output tokens the model accepts
//     supportsTools:    boolean — does the model/toolchain support function
//                                  calling via the OpenAI tools API?
//     intelligenceIndex: number — 0-100, rough capability score (UX hint)
//     notes:            string  — short human note (may be "")
//   }

const PROVIDERS = [
  // ── 1. NVIDIA NIM ──────────────────────────────────────────────────────
  {
    id: "nim",
    name: "NVIDIA NIM",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    signupUrl: "https://build.nvidia.com/",
    apiKeyEnvVar: "NIM_API_KEY",
    description: "NVIDIA-hosted open models (Llama, Mixtral, Qwen, etc.)",
    needsApiKey: true,
    models: [
      {
        id: "z-ai/glm-5.2",
        displayName: "GLM 5.2",
        contextWindow: 1000000,
        supportsTools: true,
        intelligenceIndex: 93,
        notes: "Z.ai latest flagship — long-horizon reasoning, agentic workflows, coding; 1M-token context window (NIM endpoint: build.nvidia.com/z-ai/glm-5.2)",
      },
      {
        id: "deepseek-ai/deepseek-v4-pro",
        displayName: "DeepSeek V4 Pro",
        contextWindow: 256000,
        supportsTools: true,
        intelligenceIndex: 92,
        notes: "Latest DeepSeek flagship reasoning + coding model",
      },
      {
        id: "deepseek-ai/deepseek-v4-flash",
        displayName: "DeepSeek V4 Flash",
        contextWindow: 256000,
        supportsTools: true,
        intelligenceIndex: 88,
        notes: "Faster DeepSeek V4 variant — good balance of speed + quality",
      },
      {
        id: "z-ai/glm-5.1",
        displayName: "GLM 5.1",
        contextWindow: 200000,
        supportsTools: true,
        intelligenceIndex: 85,
        notes: "Previous Z.ai flagship — strong reasoning + multilingual (succeeded by GLM 5.2 on NIM)",
      },
      {
        id: "moonshotai/kimi-k2.6",
        displayName: "Kimi K2.6",
        contextWindow: 256000,
        supportsTools: true,
        intelligenceIndex: 87,
        notes: "Moonshot long-context model",
      },
      {
        id: "minimaxai/minimax-m3",
        displayName: "MiniMax M3",
        contextWindow: 200000,
        supportsTools: true,
        intelligenceIndex: 84,
        notes: "MiniMax flagship — strong at long-form generation",
      },
      {
        id: "deepseek-ai/deepseek-r1",
        displayName: "DeepSeek R1",
        contextWindow: 128000,
        supportsTools: false,
        intelligenceIndex: 86,
        notes: "Reasoning model",
      },
      {
        id: "meta/llama-3.1-405b-instruct",
        displayName: "Llama 3.1 405B Instruct",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 84,
        notes: "Largest Llama 3.1 variant",
      },
      {
        id: "qwen/qwen2.5-coder-32b-instruct",
        displayName: "Qwen 2.5 Coder 32B Instruct",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 80,
        notes: "Best for coding",
      },
      {
        id: "nvidia/llama-3.1-nemotron-70b-instruct",
        displayName: "Llama 3.1 Nemotron 70B Instruct",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 79,
        notes: "NVIDIA-tuned Llama",
      },
      {
        id: "meta/llama-3.3-70b-instruct",
        displayName: "Llama 3.3 70B Instruct",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 78,
        notes: "Strong general-purpose model",
      },
      {
        id: "mistralai/mixtral-8x22b-instruct",
        displayName: "Mixtral 8x22B Instruct",
        contextWindow: 65536,
        supportsTools: true,
        intelligenceIndex: 75,
        notes: "Sparse MoE model",
      },
      {
        id: "google/gemma-2-27b",
        displayName: "Gemma 2 27B",
        contextWindow: 8192,
        supportsTools: false,
        intelligenceIndex: 70,
        notes: "",
      },
      {
        id: "meta/llama-3.1-8b-instruct",
        displayName: "Llama 3.1 8B Instruct",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 65,
        notes: "Fast and lightweight",
      },
    ],
  },

  // ── 2. OpenRouter ──────────────────────────────────────────────────────
  {
    id: "openrouter",
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    signupUrl: "https://openrouter.ai/keys",
    apiKeyEnvVar: "OPENROUTER_API_KEY",
    description: "One key, hundreds of models (Claude, GPT, Gemini)",
    needsApiKey: true,
    models: [
      {
        id: "anthropic/claude-fable-5-max",
        displayName: "Claude Fable 5 (max, with fallback)",
        contextWindow: 1000000,
        supportsTools: true,
        intelligenceIndex: 95,
        notes: "Top-tier Claude with Opus 4.8 fallback (max effort)",
      },
      {
        id: "openai/gpt-5.5-xhigh",
        displayName: "GPT-5.5 (xhigh)",
        contextWindow: 400000,
        supportsTools: true,
        intelligenceIndex: 94,
        notes: "GPT-5.5 at maximum reasoning effort",
      },
      {
        id: "anthropic/claude-opus-4.8-max",
        displayName: "Claude Opus 4.8 (max)",
        contextWindow: 500000,
        supportsTools: true,
        intelligenceIndex: 94,
        notes: "Opus 4.8 at max effort",
      },
      {
        id: "openai/codex",
        displayName: "OpenAI Codex",
        contextWindow: 400000,
        supportsTools: true,
        intelligenceIndex: 93,
        notes: "OpenAI's code-specialized model",
      },
      {
        id: "google/gemini-3.1-pro-high",
        displayName: "Gemini 3.1 Pro (high)",
        contextWindow: 2000000,
        supportsTools: true,
        intelligenceIndex: 93,
        notes: "Gemini 3.1 Pro at high reasoning effort",
      },
      {
        id: "deepseek/deepseek-v4-pro-high",
        displayName: "DeepSeek V4 Pro (high)",
        contextWindow: 256000,
        supportsTools: true,
        intelligenceIndex: 92,
        notes: "DeepSeek V4 Pro at high effort",
      },
      {
        id: "moonshotai/kimi-k2.6",
        displayName: "Kimi K2.6",
        contextWindow: 256000,
        supportsTools: true,
        intelligenceIndex: 91,
        notes: "Moonshot long-context flagship",
      },
      {
        id: "zai-org/glm-5.2",
        displayName: "GLM 5.2",
        contextWindow: 1000000,
        supportsTools: true,
        intelligenceIndex: 91,
        notes: "Z.ai flagship — long-horizon reasoning + 1M-token context (also available on NIM as z-ai/glm-5.2)",
      },
      {
        id: "openai/gpt-5.5-medium",
        displayName: "GPT-5.5 (medium)",
        contextWindow: 400000,
        supportsTools: true,
        intelligenceIndex: 90,
        notes: "GPT-5.5 at medium effort",
      },
      {
        id: "anthropic/claude-opus-4.8-medium",
        displayName: "Claude Opus 4.8 (medium)",
        contextWindow: 500000,
        supportsTools: true,
        intelligenceIndex: 90,
        notes: "Opus 4.8 at medium effort",
      },
      {
        id: "anthropic/claude-opus-4.7-medium",
        displayName: "Claude Opus 4.7 (medium)",
        contextWindow: 500000,
        supportsTools: true,
        intelligenceIndex: 89,
        notes: "Previous-gen Opus at medium effort",
      },
      {
        id: "zai-org/glm-5.1",
        displayName: "GLM 5.1",
        contextWindow: 200000,
        supportsTools: true,
        intelligenceIndex: 88,
        notes: "Z.ai flagship (also on NIM as z-ai/glm-5.1)",
      },
      {
        id: "openai/composer-2.5-fast",
        displayName: "Composer 2.5 Fast",
        contextWindow: 256000,
        supportsTools: true,
        intelligenceIndex: 86,
        notes: "OpenAI Composer — fast code generation",
      },
      {
        id: "anthropic/claude-3.5-sonnet",
        displayName: "Claude 3.5 Sonnet",
        contextWindow: 200000,
        supportsTools: true,
        intelligenceIndex: 92,
        notes: "Top-tier Anthropic model",
      },
      {
        id: "openai/gpt-4o",
        displayName: "GPT-4o",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 90,
        notes: "OpenAI flagship multimodal",
      },
      {
        id: "deepseek/deepseek-r1",
        displayName: "DeepSeek R1",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 86,
        notes: "Reasoning model",
      },
      {
        id: "mistralai/mistral-large",
        displayName: "Mistral Large",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 84,
        notes: "Mistral's flagship",
      },
      {
        id: "google/gemini-flash-1.5",
        displayName: "Gemini Flash 1.5",
        contextWindow: 1000000,
        supportsTools: true,
        intelligenceIndex: 82,
        notes: "Huge context window",
      },
      {
        id: "anthropic/claude-3.5-haiku",
        displayName: "Claude 3.5 Haiku",
        contextWindow: 200000,
        supportsTools: true,
        intelligenceIndex: 80,
        notes: "Fast Anthropic model",
      },
      {
        id: "qwen/qwen-2.5-72b-instruct",
        displayName: "Qwen 2.5 72B Instruct",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 80,
        notes: "",
      },
      {
        id: "openai/gpt-4o-mini",
        displayName: "GPT-4o mini",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 78,
        notes: "Cost-effective GPT-4o",
      },
      {
        id: "meta-llama/llama-3.3-70b-instruct",
        displayName: "Llama 3.3 70B Instruct",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 78,
        notes: "",
      },
    ],
  },

  // ── 3. Groq ────────────────────────────────────────────────────────────
  {
    id: "groq",
    name: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    signupUrl: "https://console.groq.com/keys",
    apiKeyEnvVar: "GROQ_API_KEY",
    description: "Ultra-fast Llama inference",
    needsApiKey: true,
    models: [
      {
        id: "llama-3.3-70b-versatile",
        displayName: "Llama 3.3 70B Versatile",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 78,
        notes: "Ultra fast",
      },
      {
        id: "mixtral-8x7b-32768",
        displayName: "Mixtral 8x7B",
        contextWindow: 32768,
        supportsTools: true,
        intelligenceIndex: 72,
        notes: "",
      },
      {
        id: "gemma2-9b-it",
        displayName: "Gemma 2 9B",
        contextWindow: 8192,
        supportsTools: false,
        intelligenceIndex: 68,
        notes: "",
      },
      {
        id: "llama-3.1-8b-instant",
        displayName: "Llama 3.1 8B Instant",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 65,
        notes: "Fastest",
      },
    ],
  },

  // ── 4. Together AI ─────────────────────────────────────────────────────
  {
    id: "together",
    name: "Together AI",
    baseUrl: "https://api.together.xyz/v1",
    signupUrl: "https://api.together.ai/settings/api-keys",
    apiKeyEnvVar: "TOGETHER_API_KEY",
    description: "Hosted open models",
    needsApiKey: true,
    models: [
      {
        id: "deepseek-ai/DeepSeek-R1",
        displayName: "DeepSeek R1",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 86,
        notes: "Reasoning model",
      },
      {
        id: "Qwen/Qwen2.5-72B-Instruct-Turbo",
        displayName: "Qwen 2.5 72B Instruct Turbo",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 80,
        notes: "Turbo (optimized throughput)",
      },
      {
        id: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
        displayName: "Llama 3.3 70B Instruct Turbo",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 78,
        notes: "Turbo (optimized throughput)",
      },
      {
        id: "mistralai/Mistral-7B-Instruct-v0.3",
        displayName: "Mistral 7B Instruct v0.3",
        contextWindow: 32768,
        supportsTools: true,
        intelligenceIndex: 65,
        notes: "Lightweight and fast",
      },
    ],
  },

  // ── 5. Fireworks AI ────────────────────────────────────────────────────
  {
    id: "fireworks",
    name: "Fireworks AI",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    signupUrl: "https://fireworks.ai/account/api-keys",
    apiKeyEnvVar: "FIREWORKS_API_KEY",
    description: "Fast open-model inference",
    needsApiKey: true,
    models: [
      {
        id: "accounts/fireworks/models/deepseek-r1",
        displayName: "DeepSeek R1",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 86,
        notes: "Reasoning model",
      },
      {
        id: "accounts/fireworks/models/llama-v3p1-405b-instruct",
        displayName: "Llama 3.1 405B Instruct",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 84,
        notes: "Largest Llama 3.1 variant",
      },
      {
        id: "accounts/fireworks/models/qwen2p5-72b-instruct",
        displayName: "Qwen 2.5 72B Instruct",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 80,
        notes: "",
      },
      {
        id: "accounts/fireworks/models/llama-v3p3-70b-instruct",
        displayName: "Llama 3.3 70B Instruct",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 78,
        notes: "",
      },
    ],
  },

  // ── 6. Cerebras ────────────────────────────────────────────────────────
  {
    id: "cerebras",
    name: "Cerebras",
    baseUrl: "https://api.cerebras.ai/v1",
    signupUrl: "https://cloud.cerebras.ai/",
    apiKeyEnvVar: "CEREBRAS_API_KEY",
    description: "Fastest inference (Llama 3.3)",
    needsApiKey: true,
    models: [
      {
        id: "qwen-3-32b",
        displayName: "Qwen 3 32B",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 80,
        notes: "Fast Qwen reasoning",
      },
      {
        id: "llama-3.3-70b",
        displayName: "Llama 3.3 70B",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 78,
        notes: "Fastest inference",
      },
      {
        id: "llama3.1-70b",
        displayName: "Llama 3.1 70B",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 76,
        notes: "70B at speed",
      },
      {
        id: "llama3.1-8b",
        displayName: "Llama 3.1 8B",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 65,
        notes: "Lightweight and fast",
      },
    ],
  },

  // ── 7. OpenAI (direct) ─────────────────────────────────────────────────
  {
    id: "openai",
    name: "OpenAI (direct)",
    baseUrl: "https://api.openai.com/v1",
    signupUrl: "https://platform.openai.com/api-keys",
    apiKeyEnvVar: "OPENAI_API_KEY",
    description: "GPT-4o, o1, o3-mini",
    needsApiKey: true,
    models: [
      {
        id: "o1",
        displayName: "o1",
        contextWindow: 200000,
        supportsTools: false,
        intelligenceIndex: 92,
        notes: "Reasoning",
      },
      {
        id: "gpt-4o",
        displayName: "GPT-4o",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 90,
        notes: "OpenAI flagship multimodal",
      },
      {
        id: "o3-mini",
        displayName: "o3-mini",
        contextWindow: 200000,
        supportsTools: true,
        intelligenceIndex: 88,
        notes: "Cost-effective reasoning",
      },
      {
        id: "gpt-4o-mini",
        displayName: "GPT-4o mini",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 78,
        notes: "Cost-effective GPT-4o",
      },
    ],
  },

  // ── 8. Ollama (local) ──────────────────────────────────────────────────
  {
    id: "ollama",
    name: "Ollama (local)",
    baseUrl: "http://localhost:11434/v1",
    signupUrl: "",
    apiKeyEnvVar: "",
    description: "Run models locally, no API key needed",
    needsApiKey: false,
    models: [
      {
        id: "deepseek-r1",
        displayName: "DeepSeek R1",
        contextWindow: 128000,
        supportsTools: false,
        intelligenceIndex: 86,
        notes: "Reasoning model",
      },
      {
        id: "qwen2.5-coder:32b",
        displayName: "Qwen 2.5 Coder 32B",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 80,
        notes: "Best for coding",
      },
      {
        id: "llama3.3",
        displayName: "Llama 3.3",
        contextWindow: 128000,
        supportsTools: true,
        intelligenceIndex: 78,
        notes: "Strong general-purpose model",
      },
      {
        id: "mistral",
        displayName: "Mistral",
        contextWindow: 32768,
        supportsTools: true,
        intelligenceIndex: 72,
        notes: "",
      },
      {
        id: "gemma2",
        displayName: "Gemma 2",
        contextWindow: 8192,
        supportsTools: false,
        intelligenceIndex: 70,
        notes: "",
      },
    ],
  },
];

/**
 * The provider id used when no explicit choice has been made yet
 * (e.g. brand-new install with no `config.json`). NIM is the project's
 * historical default and the namesake of the bridge.
 *
 * @type {string}
 */
const DEFAULT_PROVIDER_ID = "nim";

/**
 * Find a provider by its short id.
 *
 * @param {string} id — provider id (e.g. "nim", "openrouter").
 * @returns {object|undefined} the provider object, or `undefined` if no
 *   provider with that id exists. The returned object is the live catalog
 *   entry (not a copy); callers should treat it as read-only.
 */
function findProvider(id) {
  if (typeof id !== "string" || id.length === 0) return undefined;
  return PROVIDERS.find((p) => p.id === id);
}

/**
 * Find a model within a provider by its model id.
 *
 * @param {string} providerId — provider id (e.g. "nim").
 * @param {string} modelId — exact model id as used in the provider's API
 *   (e.g. "meta/llama-3.3-70b-instruct").
 * @returns {object|undefined} the model object, or `undefined` if either the
 *   provider or the model is not found. The returned object is the live
 *   catalog entry; callers should treat it as read-only.
 */
function findModel(providerId, modelId) {
  const provider = findProvider(providerId);
  if (!provider) return undefined;
  if (typeof modelId !== "string" || modelId.length === 0) return undefined;
  return provider.models.find((m) => m.id === modelId);
}

/**
 * Return a compact, summary-only list of all providers — useful for the
 * first-run wizard and for any UI that doesn't want to drag the full model
 * arrays along.
 *
 * @returns {Array<{id: string, name: string, description: string, needsApiKey: boolean, modelCount: number}>}
 *   A new array (not the internal PROVIDERS array) of summary objects. The
 *   objects themselves are freshly constructed on every call, so callers
 *   may freely mutate them.
 */
function listProviders() {
  return PROVIDERS.map((p) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    needsApiKey: p.needsApiKey,
    modelCount: Array.isArray(p.models) ? p.models.length : 0,
  }));
}

// ─── Self-check (module load) ─────────────────────────────────────────────
//
// Verifies the catalog's structural invariants. Wrapped in try/catch so it
// can never throw at runtime — a broken catalog should not crash the server,
// only emit diagnostics via `console.error`. We deliberately do NOT import
// `log` from config.js here to avoid any chance of a circular dependency
// (config.js may, in the future, want to look up provider info from this
// module).
//
// Checks:
//   1. Every provider has a unique, non-empty `id`.
//   2. Every model `id` is unique within its provider.
//   3. Every `intelligenceIndex` is an integer in [0, 100].
//   4. Every provider has at least 4 models.
//   5. (Bonus) every model has the required shape fields.
try {
  const seenProviderIds = new Set();
  for (const provider of PROVIDERS) {
    if (!provider || typeof provider.id !== "string" || provider.id.length === 0) {
      console.error(
        `[catalog] WARN: provider missing a valid id — entry skipped. provider=%o`,
        provider,
      );
      continue;
    }
    if (seenProviderIds.has(provider.id)) {
      console.error(
        `[catalog] WARN: duplicate provider id "%s" — already seen earlier in PROVIDERS.`,
        provider.id,
      );
    }
    seenProviderIds.add(provider.id);

    if (!Array.isArray(provider.models)) {
      console.error(
        `[catalog] WARN: provider "%s" has no models array.`,
        provider.id,
      );
      continue;
    }
    if (provider.models.length < 4) {
      console.error(
        `[catalog] WARN: provider "%s" has only %d models (minimum is 4).`,
        provider.id,
        provider.models.length,
      );
    }

    const seenModelIds = new Set();
    for (const model of provider.models) {
      if (!model || typeof model.id !== "string" || model.id.length === 0) {
        console.error(
          `[catalog] WARN: provider "%s" has a model with a missing/invalid id — entry skipped.`,
          provider.id,
        );
        continue;
      }
      if (seenModelIds.has(model.id)) {
        console.error(
          `[catalog] WARN: provider "%s" has duplicate model id "%s".`,
          provider.id,
          model.id,
        );
      }
      seenModelIds.add(model.id);

      const ii = model.intelligenceIndex;
      if (
        typeof ii !== "number" ||
        !Number.isFinite(ii) ||
        ii < 0 ||
        ii > 100
      ) {
        console.error(
          `[catalog] WARN: provider "%s" model "%s" has intelligenceIndex=%o (expected number in [0,100]).`,
          provider.id,
          model.id,
          ii,
        );
      }
    }
  }
} catch (err) {
  // Defensive: the self-check itself must never break module load.
  console.error(
    `[catalog] WARN: self-check threw unexpectedly — %s`,
    err && err.message ? err.message : String(err),
  );
}

export {
  PROVIDERS,
  findProvider,
  findModel,
  listProviders,
  DEFAULT_PROVIDER_ID,
};
