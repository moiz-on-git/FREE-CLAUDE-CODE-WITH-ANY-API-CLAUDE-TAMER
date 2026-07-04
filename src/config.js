// src/config.js
// Configuration loader for the NIM <-> Claude bridge.
// Reads settings from environment variables. Also auto-loads a .env file
// from the project root if it exists (minimal hand-rolled parser, no deps).
//
// v2 UPGRADE (subagent J / v2-4):
//   - Adds `loadConfigJson()` exported helper for reading PROJECT_ROOT/config.json
//     (used by server.js admin endpoints + startup_menu.js).
//   - Adds `Settings.nimApiKeys` (array) — parsed from `NIM_API_KEYS` env var
//     (pipe-separated) if set, else from config.json's `apiKeys` array,
//     else from config.json's legacy `apiKey` string, else `[nimApiKey]`.
//   - Adds `Settings.lastUsedModel` + `Settings.lastUsedDisplayName` (from
//     config.json) — used by server.js to seed the module-level `currentModel`.
//   - Adds `Settings.provider` + `Settings.providerName` (from config.json)
//     — used by the /admin/state endpoint and the model dropdown.
//   - All existing fields (`nimApiKey`, `nimBaseUrl`, `nimDefaultModel`, etc.)
//     remain unchanged for backward compatibility.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");

// ─── .env loader (zero-dep) ────────────────────────────────────────────────
function loadDotEnv() {
  const envPath = path.join(PROJECT_ROOT, ".env");
  if (!fs.existsSync(envPath)) return;
  const text = fs.readFileSync(envPath, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    // Support line-continuation via trailing backslash.
    if (line.endsWith("\\")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    // Strip surrounding quotes if present.
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    // Don't override existing env vars (shell env takes precedence).
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadDotEnv();

// ─── config.json loader (v2) ──────────────────────────────────────────────

/**
 * Path to the project's config.json (PROJECT_ROOT/config.json).
 * Kept module-private; the exported `loadConfigJson()` is the public surface.
 */
const CONFIG_PATH = path.join(PROJECT_ROOT, "config.json");

/**
 * Load and parse PROJECT_ROOT/config.json.
 *
 * Returns null (rather than throwing) for any failure mode: missing file, read
 * error, JSON parse error, or non-object payload. This makes it safe to call
 * speculatively — callers can branch on `null` to detect "no valid config".
 *
 * Used by `Settings` (to seed `nimApiKeys`/`lastUsedModel`), by `server.js`
 * (admin endpoints persist via the helpers in `startup_menu.js`, but read
 * the current state via this function), and by `startup_menu.js` itself.
 *
 * @returns {object|null} The parsed config object, or null if the file is
 *   missing or could not be parsed as a JSON object.
 */
export function loadConfigJson() {
  try {
    if (!fs.existsSync(CONFIG_PATH)) return null;
    const raw = fs.readFileSync(CONFIG_PATH, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function splitCsv(value) {
  return value
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

export class Settings {
  constructor() {
    this.nimBaseUrl = (
      process.env.NIM_BASE_URL || "https://integrate.api.nvidia.com/v1"
    ).replace(/\/+$/, "");
    this.nimApiKey = process.env.NIM_API_KEY || "";
    this.nimDefaultModel =
      process.env.NIM_DEFAULT_MODEL || "meta/llama-3.3-70b-instruct";

    const modelMapRaw =
      process.env.MODEL_MAP ||
      [
        "claude-3-5-sonnet-20241022=meta/llama-3.3-70b-instruct",
        "claude-3-5-sonnet-latest=meta/llama-3.3-70b-instruct",
        "claude-3-5-haiku-20241022=meta/llama-3.1-8b-instruct",
        "claude-3-5-haiku-latest=meta/llama-3.1-8b-instruct",
        "claude-3-opus-20240229=meta/llama-3.3-70b-instruct",
        "claude-3-opus-latest=meta/llama-3.3-70b-instruct",
        "claude-3-haiku-20240307=meta/llama-3.1-8b-instruct",
        "claude-3-sonnet-20240229=meta/llama-3.3-70b-instruct",
      ].join(",");

    this.modelMap = {};
    for (const pair of splitCsv(modelMapRaw)) {
      const eq = pair.indexOf("=");
      if (eq === -1) continue;
      const k = pair.slice(0, eq).trim();
      const v = pair.slice(eq + 1).trim();
      if (k && v) this.modelMap[k] = v;
    }

    this.port = parseInt(process.env.PORT || "8082", 10);
    this.host = process.env.HOST || "127.0.0.1";
    this.requestTimeout = parseFloat(process.env.REQUEST_TIMEOUT || "600");
    this.logLevel = (process.env.LOG_LEVEL || "INFO").toUpperCase();
    this.extraModels = splitCsv(process.env.EXTRA_NIM_MODELS || "");

    // ── v2 fields (subagent J / v2-4) ────────────────────────────────────
    // Read config.json once; everything below seeds from it (with sensible
    // env-var overrides where applicable).
    const cfg = loadConfigJson();

    // Provider info — used by /admin/state and the model dropdown. Falls
    // back to "nim" / "NVIDIA NIM" for v1 / env-only configs.
    this.provider =
      process.env.NIM_PROVIDER || (cfg && cfg.provider) || "nim";
    this.providerName =
      (cfg && cfg.providerName) || "NVIDIA NIM";

    // Multi-key support: NIM_API_KEYS env var (pipe-separated) takes
    // precedence, then config.json's `apiKeys` array, then config.json's
    // legacy `apiKey` string, finally `[nimApiKey]` (which may itself be
    // empty if the user hasn't configured anything yet).
    if (
      typeof process.env.NIM_API_KEYS === "string" &&
      process.env.NIM_API_KEYS.length > 0
    ) {
      this.nimApiKeys = process.env.NIM_API_KEYS
        .split("|")
        .map((k) => k.trim())
        .filter(Boolean);
    } else if (cfg && Array.isArray(cfg.apiKeys) && cfg.apiKeys.length > 0) {
      this.nimApiKeys = cfg.apiKeys
        .map((k) => (typeof k === "string" ? k.trim() : ""))
        .filter(Boolean);
    } else if (
      cfg &&
      typeof cfg.apiKey === "string" &&
      cfg.apiKey.length > 0
    ) {
      this.nimApiKeys = [cfg.apiKey];
    } else if (this.nimApiKey) {
      this.nimApiKeys = [this.nimApiKey];
    } else {
      this.nimApiKeys = [];
    }

    // Last-used model persistence. If config.json has `lastUsedModel`, that
    // wins; otherwise we fall back to `cfg.model`, then to `nimDefaultModel`
    // (handled by server.js, since this field is allowed to be `undefined`).
    this.lastUsedModel =
      (cfg && typeof cfg.lastUsedModel === "string" && cfg.lastUsedModel) ||
      (cfg && typeof cfg.model === "string" && cfg.model) ||
      undefined;
    this.lastUsedDisplayName =
      (cfg &&
        typeof cfg.lastUsedDisplayName === "string" &&
        cfg.lastUsedDisplayName) ||
      (cfg && typeof cfg.displayName === "string" && cfg.displayName) ||
      undefined;
  }

  resolveModel(anthropicModel) {
    if (!anthropicModel) return this.nimDefaultModel;
    return this.modelMap[anthropicModel] || this.nimDefaultModel;
  }

  checkRequired() {
    // For v2 we accept either `nimApiKey` OR a non-empty `nimApiKeys` array.
    if (!this.nimApiKey && this.nimApiKeys.length === 0) {
      return (
        "NIM_API_KEY is not set. Copy .env.example to .env and fill in your " +
        "NVIDIA NIM API key, or run: export NIM_API_KEY=nvapi-..."
      );
    }
    return null;
  }
}

export const settings = new Settings();
export const LOG_LEVELS = { DEBUG: 10, INFO: 20, WARNING: 30, ERROR: 40 };

export function log(level, msg, extra) {
  if (LOG_LEVELS[level] < LOG_LEVELS[settings.logLevel]) return;
  const ts = new Date().toISOString();
  let line = `[${ts}] [${level}] ${msg}`;
  if (extra !== undefined) {
    try {
      line += " " + JSON.stringify(extra);
    } catch {
      line += " " + String(extra);
    }
  }
  if (level === "ERROR") console.error(line);
  else if (level === "WARNING") console.warn(line);
  else console.log(line);
}
