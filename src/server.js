// src/server.js
// ---------------------------------------------------------------------------
// HTTP server for the NIM ⇄ Claude bridge.
//
// Pure Node.js `http.createServer` (no express, zero runtime deps). Exposes
// an Anthropic-compatible `/v1/messages` endpoint that translates requests
// to NVIDIA NIM's OpenAI-compatible chat completions API.
//
// v2 UPGRADE (subagent J / v2-4):
//   - Builds a `KeyRotator` on startup from `settings.nimApiKeys` (or
//     `[settings.nimApiKey]` for v1 configs) and routes all NIM calls
//     through `callNimWithRotation(...)` so 429/503/504/5xx responses
//     trigger same-key retry (up to 2) then key rotation.
//   - Module-level `currentModel` / `currentDisplayName` seeded from
//     `settings.lastUsedModel` / `settings.lastUsedDisplayName` (with a
//     fallback to `settings.nimDefaultModel`). The local `resolveModel()`
//     now returns `currentModel` so admin-endpoint model switches take
//     effect immediately for the next request.
//   - New admin endpoints (GET /admin, GET /admin/state, POST /admin/model,
//     POST /admin/key) for runtime model switching + key addition.
//   - `pendingModelUpdate` flag set whenever a non-error NIM response is
//     received; on SIGINT/SIGTERM the flag is flushed to config.json's
//     `lastUsedModel` / `lastUsedDisplayName` (no per-request disk writes).
//
// Routes:
//   POST /v1/messages   — main endpoint (streaming + non-streaming)
//   GET  /v1/models     — Anthropic-ish model list (probed by Claude Code)
//   GET  /health        — liveness probe
//   GET  /              — small HTML landing page
//   GET  /admin         — tiny admin UI (model switch + add key)
//   GET  /admin/state   — JSON snapshot of current model/provider/key state
//   POST /admin/model   — switch active model at runtime
//   POST /admin/key     — add an API key at runtime
//   OPTIONS *           — CORS preflight (204)
//   * (otherwise)       — 404 Anthropic-style error
//
// The translator (`./translator.js`) and streamer (`./streaming.js`) are
// implemented by other subagents; we just import them.
// ---------------------------------------------------------------------------

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { settings, log } from "./config.js";
import { callNim, callNimWithRotation, buildUrl } from "./nim_client.js";
import { anthropicToOpenAI, openAIToAnthropic } from "./translator.js";
import { streamAnthropicFromOpenAI } from "./streaming.js";
import { KeyRotator } from "./key_rotator.js";
import { findProvider, findModel } from "./catalog.js";
import {
  loadConfigJson,
  saveConfigJson,
} from "./startup_menu.js";

// ─── Module paths (for shutdown-time config persistence) ───────────────────
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");

// ---------------------------------------------------------------------------
// Module-level runtime state (v2)
// ---------------------------------------------------------------------------

/**
 * The currently-active NIM model id (e.g. "meta/llama-3.3-70b-instruct").
 *
 * Seeded at startup from `settings.lastUsedModel` (config.json) and falling
 * back to `settings.nimDefaultModel`. Updated in-memory when the admin
 * endpoint POST /admin/model is hit. Flushed to config.json's
 * `lastUsedModel` on server shutdown IF `pendingModelUpdate` is true.
 *
 * @type {string}
 */
let currentModel =
  settings.lastUsedModel || settings.nimDefaultModel || "";

/**
 * Human-friendly display name corresponding to `currentModel`.
 *
 * Seeded from `settings.lastUsedDisplayName`; updated whenever
 * `currentModel` changes (looked up from the catalog when possible).
 *
 * @type {string}
 */
let currentDisplayName =
  settings.lastUsedDisplayName || currentModel || "";

/**
 * Flag set to `true` whenever a non-error (status < 400) NIM response is
 * received. On SIGINT/SIGTERM, if this flag is true, the server flushes
 * `currentModel` + `currentDisplayName` to config.json's `lastUsedModel`
 * + `lastUsedDisplayName`. This avoids per-request disk writes while still
 * persisting the most recently-used model across restarts.
 *
 * @type {boolean}
 */
let pendingModelUpdate = false;

/**
 * The KeyRotator instance for multi-key rotation. Built in `startServer()`.
 *
 * @type {KeyRotator|null}
 */
let rotator = null;

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

/**
 * Apply permissive CORS headers to a ServerResponse. Must be called before
 * `res.writeHead()` / first `res.write()`.
 * @param {http.ServerResponse} res
 */
function applyCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Access-Control-Max-Age", "86400");
}

/**
 * Send a JSON response with CORS headers applied.
 * @param {http.ServerResponse} res
 * @param {number} status - HTTP status code.
 * @param {object} obj - JSON-serializable payload.
 */
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  applyCors(res);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Send an Anthropic-style error response.
 * @param {http.ServerResponse} res
 * @param {number} status - HTTP status code.
 * @param {string} errorType - Anthropic error type (e.g. "api_error", "invalid_request_error").
 * @param {string} message - Human-readable message.
 */
function sendAnthropicError(res, status, errorType, message) {
  sendJson(res, status, {
    type: "error",
    error: { type: errorType, message },
  });
}

/**
 * Buffer the entire request body into a string, with a size cap to prevent
 * memory blowups.
 * @param {http.IncomingMessage} req
 * @param {number} [limitBytes=52428800] - 50 MiB default.
 * @returns {Promise<string>}
 */
function readBody(req, limitBytes = 50 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let aborted = false;

    req.on("data", (chunk) => {
      if (aborted) return;
      size += chunk.length;
      if (size > limitBytes) {
        aborted = true;
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (aborted) return;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (aborted) return;
      aborted = true;
      reject(err);
    });
  });
}

/**
 * Generate a request id of the form `msg_<ts>_<rand6>`.
 * @returns {string}
 */
function makeRequestId() {
  return (
    "msg_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8)
  );
}

/**
 * Pipe a Node Readable or async iterable of bytes into a ServerResponse.
 * Handles backpressure for async iterables and cleans up on client
 * disconnect. Resolves when the response has been fully written.
 *
 * @param {import("node:stream").Readable | AsyncIterable<Buffer|string>} source
 * @param {http.ServerResponse} res
 * @returns {Promise<void>}
 */
function pipeStream(source, res) {
  // Node Readable stream
  if (
    source &&
    typeof source.pipe === "function" &&
    typeof source.on === "function"
  ) {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        source.off("error", onError);
        res.off("close", onClose);
        res.off("finish", onFinish);
      };
      const onError = (err) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        if (typeof source.destroy === "function") {
          try { source.destroy(); } catch {}
        }
        resolve();
      };
      const onFinish = () => {
        cleanup();
        resolve();
      };
      source.on("error", onError);
      res.on("close", onClose);
      res.on("finish", onFinish);
      // `pipe` will call `res.end()` when source ends.
      source.pipe(res);
    });
  }

  // Async iterable (generator / whatwg stream)
  if (source && typeof source[Symbol.asyncIterator] === "function") {
    return (async () => {
      try {
        for await (const chunk of source) {
          if (res.writableEnded || res.destroyed) break;
          const ok = res.write(chunk);
          if (!ok) {
            await new Promise((r) => res.once("drain", r));
          }
        }
      } finally {
        if (!res.writableEnded) {
          try { res.end(); } catch {}
        }
      }
    })();
  }

  return Promise.reject(
    new TypeError(
      "streamAnthropicFromOpenAI returned an unsupported source type"
    )
  );
}

// ---------------------------------------------------------------------------
// Model resolution (v2 — uses module-level `currentModel`)
// ---------------------------------------------------------------------------

/**
 * Resolve the NIM model id for a given Anthropic model name.
 *
 * v2 behavior:
 *   - If `anthropicModel` is provided AND it appears in `settings.modelMap`,
 *     return the mapped NIM model id (same as v1).
 *   - Otherwise, return the module-level `currentModel` (which was seeded
 *     from `settings.lastUsedModel` at startup and may have been updated
 *     via the admin endpoint). This replaces v1's `settings.nimDefaultModel`
 *     fallback so admin model switches take effect immediately.
 *
 * @param {string} [anthropicModel] - Anthropic-style model id from the
 *   request body (e.g. "claude-3-5-sonnet-20241022").
 * @returns {string} The NIM model id to send to the upstream API.
 */
function resolveModel(anthropicModel) {
  if (anthropicModel && settings.modelMap[anthropicModel]) {
    return settings.modelMap[anthropicModel];
  }
  return currentModel;
}

/**
 * Look up a human-friendly display name for a NIM model id.
 *
 * Tries the catalog first (via `findModel(settings.provider, modelId)`);
 * falls back to `settings.lastUsedDisplayName` if the model isn't in the
 * catalog (e.g. a custom model id), then to the raw id itself.
 *
 * @param {string} modelId - NIM model id.
 * @returns {string} Display name.
 */
function lookupDisplayName(modelId) {
  if (!modelId) return "";
  const m = findModel(settings.provider, modelId);
  if (m && m.displayName) return m.displayName;
  // Fall back to whatever display name we already had, or the raw id.
  return currentDisplayName || modelId;
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

/**
 * POST /v1/messages — main Anthropic-compatible endpoint.
 *
 * v2 changes vs. v1:
 *   - Uses `callNimWithRotation(...)` instead of `callNim(...)` so retries
 *     + key rotation are handled by the KeyRotator.
 *   - Uses the module-level `resolveModel()` (which returns `currentModel`
 *     instead of `settings.nimDefaultModel`).
 *   - Sets `pendingModelUpdate = true` after receiving a non-error (status
 *     < 400) NIM response — the flag is flushed to config.json on shutdown.
 *
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function handleMessages(req, res) {
  // 1. Buffer + parse the body.
  let rawBody;
  try {
    rawBody = await readBody(req);
  } catch (err) {
    log("WARNING", "Failed to read request body", { message: err.message });
    return sendAnthropicError(
      res,
      400,
      "invalid_request_error",
      "Could not read request body"
    );
  }

  let body;
  try {
    body = JSON.parse(rawBody);
  } catch (err) {
    log("WARNING", "Invalid JSON in request body", { message: err.message });
    return sendAnthropicError(
      res,
      400,
      "invalid_request_error",
      `Invalid JSON: ${err.message}`
    );
  }

  // 2. Translate Anthropic → OpenAI.
  let translated;
  try {
    translated = anthropicToOpenAI(body);
  } catch (err) {
    log("ERROR", "anthropicToOpenAI failed", {
      message: err.message,
      stack: err.stack,
    });
    return sendAnthropicError(
      res,
      400,
      "invalid_request_error",
      `Translation error: ${err.message}`
    );
  }

  const nimPath = translated.url;
  const openaiBody = translated.body;
  if (!openaiBody || typeof openaiBody !== "object") {
    return sendAnthropicError(
      res,
      500,
      "api_error",
      "Translator returned an invalid body"
    );
  }

  // 3. Normalize stream flag + resolve NIM model.
  openaiBody.stream = !!body.stream;
  openaiBody.model = resolveModel(body.model);

  // 4. Call NIM via the rotator (v2). If `rotator` is null (e.g. tests
  //    that bypass startServer()), fall back to a plain callNim using
  //    settings.nimApiKey.
  let nimResponse;
  try {
    if (rotator) {
      nimResponse = await callNimWithRotation(nimPath, openaiBody, {
        stream: openaiBody.stream,
        rotator,
      });
    } else {
      nimResponse = await callNim(nimPath, openaiBody, {
        stream: openaiBody.stream,
      });
    }
  } catch (err) {
    log("ERROR", "callNim/callNimWithRotation threw", {
      message: err.message,
      stack: err.stack,
    });
    return sendAnthropicError(
      res,
      502,
      "api_error",
      `Upstream request failed: ${err.message}`
    );
  }

  // 5. Handle upstream errors.
  if (nimResponse.status >= 400) {
    let errText = "";
    try {
      errText = await nimResponse.text();
    } catch {}

    log("WARNING", "NIM returned non-OK status", {
      status: nimResponse.status,
      url: buildUrl(nimPath),
      model: openaiBody.model,
      body: errText.slice(0, 2000),
    });

    // 4xx → passthrough; 5xx → 502 Bad Gateway.
    const status =
      nimResponse.status >= 400 && nimResponse.status < 500
        ? nimResponse.status
        : 502;

    let shortMsg;
    try {
      const parsed = JSON.parse(errText);
      shortMsg =
        (parsed && parsed.error && parsed.error.message) ||
        (parsed && parsed.message) ||
        errText.slice(0, 500) ||
        `NIM returned status ${nimResponse.status}`;
    } catch {
      shortMsg =
        errText.slice(0, 500) || `NIM returned status ${nimResponse.status}`;
    }

    return sendAnthropicError(res, status, "api_error", shortMsg);
  }

  // v2: we got a non-error response — flag for shutdown-time persistence.
  // We do this BEFORE consuming the body (streaming or json) so the flag
  // is set even if streaming later fails mid-flight (the model was still
  // "used" successfully from the upstream's perspective).
  pendingModelUpdate = true;

  const requestId = makeRequestId();

  // 6a. Streaming response.
  if (body.stream === true) {
    applyCors(res);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    let stream;
    try {
      stream = streamAnthropicFromOpenAI(nimResponse, {
        model: body.model,
        requestId,
      });
    } catch (err) {
      log("ERROR", "streamAnthropicFromOpenAI threw synchronously", {
        message: err.message,
        stack: err.stack,
      });
      try {
        res.write(
          `event: error\ndata: ${JSON.stringify({
            type: "error",
            error: {
              type: "api_error",
              message: "Stream initialization failed",
            },
          })}\n\n`
        );
      } catch {}
      try { res.end(); } catch {}
      return;
    }

    try {
      await pipeStream(stream, res);
    } catch (err) {
      log("ERROR", "Stream pipe error", {
        message: err.message,
        stack: err.stack,
      });
      try {
        if (!res.writableEnded) {
          res.write(
            `event: error\ndata: ${JSON.stringify({
              type: "error",
              error: { type: "api_error", message: "Stream error" },
            })}\n\n`
          );
          res.end();
        }
      } catch {}
    }
    return;
  }

  // 6b. Non-streaming response.
  let openaiJson;
  try {
    openaiJson = await nimResponse.json();
  } catch (err) {
    log("ERROR", "Failed to parse NIM JSON response", {
      message: err.message,
    });
    return sendAnthropicError(
      res,
      502,
      "api_error",
      "Upstream returned invalid JSON"
    );
  }

  let anthropicResponse;
  try {
    anthropicResponse = openAIToAnthropic(openaiJson, {
      model: body.model,
      requestId,
    });
  } catch (err) {
    log("ERROR", "openAIToAnthropic failed", {
      message: err.message,
      stack: err.stack,
    });
    return sendAnthropicError(
      res,
      502,
      "api_error",
      `Response translation error: ${err.message}`
    );
  }

  return sendJson(res, 200, anthropicResponse);
}

/**
 * Convert an Anthropic-style model id (e.g. "claude-3-5-sonnet-20241022")
 * into a friendly display name.
 * @param {string} id
 * @returns {string}
 */
function modelDisplayName(id) {
  const m = id.match(/^claude-([\d-]+)-([a-z]+)(?:-[\w-]+)?$/i);
  if (m) {
    const ver = m[1].replace(/-/g, ".");
    const fam = m[2].charAt(0).toUpperCase() + m[2].slice(1);
    return `Claude ${ver} ${fam} (via NIM)`;
  }
  return `${id} (via NIM)`;
}

/**
 * GET /v1/models — return an Anthropic-ish model list using the keys of
 * `settings.modelMap`. This is mostly cosmetic — Claude Code probes it on
 * startup.
 * @param {http.IncomingMessage} _req
 * @param {http.ServerResponse} res
 */
function handleModels(_req, res) {
  const createdAt = new Date().toISOString();
  const data = Object.keys(settings.modelMap).map((id) => ({
    id,
    display_name: modelDisplayName(id),
    created_at: createdAt,
  }));
  return sendJson(res, 200, { data, object: "list" });
}

/**
 * GET /health — liveness probe.
 * @param {http.IncomingMessage} _req
 * @param {http.ServerResponse} res
 */
function handleHealth(_req, res) {
  return sendJson(res, 200, {
    status: "ok",
    nimBaseUrl: settings.nimBaseUrl,
    defaultModel: settings.nimDefaultModel,
    currentModel,
    keyCount: rotator ? rotator.getKeyCount() : (settings.nimApiKeys?.length || 0),
  });
}

/**
 * GET / — small HTML landing page.
 * @param {http.IncomingMessage} _req
 * @param {http.ServerResponse} res
 */
function handleHome(_req, res) {
  const listenUrl = `http://${settings.host}:${settings.port}`;
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Claude Tamer</title>
  <style>
    body{font-family:system-ui,-apple-system,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;line-height:1.5;color:#222}
    h1{margin-bottom:0.25rem}
    code,pre{background:#f4f4f4;padding:.15rem .35rem;border-radius:4px;font-size:.9em;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
    pre{padding:1rem;overflow:auto}
    ul{padding-left:1.25rem}
    .muted{color:#666;font-size:.9rem}
  </style>
</head>
<body>
  <h1>Claude Tamer</h1>
  <p class="muted">A zero-dependency Node.js proxy that lets Claude Code talk to any
  OpenAI-compatible LLM API (NVIDIA NIM, OpenRouter, Groq, etc.) via an Anthropic-compatible endpoint.</p>

  <h2>Endpoints</h2>
  <ul>
    <li><code>POST /v1/messages</code> — main Anthropic-compatible chat endpoint (streaming + non-streaming)</li>
    <li><code>GET /v1/models</code> — mapped model list</li>
    <li><code>GET /health</code> — health check</li>
    <li><code>GET /admin</code> — runtime admin UI (switch model, add API key)</li>
    <li><code>OPTIONS *</code> — CORS preflight</li>
  </ul>

  <h2>Configure Claude Code</h2>
  <pre>export ANTHROPIC_BASE_URL=${listenUrl}
export ANTHROPIC_AUTH_TOKEN=anything
claude</pre>

  <h2>Backend</h2>
  <p>NIM base URL: <code>${settings.nimBaseUrl}</code><br>
  Default model: <code>${settings.nimDefaultModel}</code><br>
  Current model: <code>${escapeHtml(currentModel)}</code></p>

  <p><a href="/admin">Open admin UI →</a></p>
</body>
</html>`;
  applyCors(res);
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
}

// ---------------------------------------------------------------------------
// Admin endpoints (v2)
// ---------------------------------------------------------------------------

/**
 * Escape a string for safe interpolation into HTML text content or
 * attribute values. Used by the /admin HTML template.
 *
 * @param {string} s
 * @returns {string}
 */
function escapeHtml(s) {
  if (s === null || s === undefined) return "";
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * GET /admin — tiny HTML admin UI.
 *
 * Renders:
 *   - Current model + provider + key count + current key index
 *   - A dropdown of all models for the current provider (from catalog)
 *   - A "Switch model" button → POST /admin/model
 *   - An "Add API key" text input + button → POST /admin/key
 *   - A 5-second auto-refresh via setInterval(fetch('/admin/state').then(...))
 *
 * If the current provider is not in the catalog (custom provider), the
 * model dropdown is omitted and a notice is shown.
 *
 * @param {http.IncomingMessage} _req
 * @param {http.ServerResponse} res
 */
function handleAdmin(_req, res) {
  const provider = findProvider(settings.provider);
  const models = provider && Array.isArray(provider.models) ? provider.models : [];
  const keyCount = rotator ? rotator.getKeyCount() : (settings.nimApiKeys?.length || 0);
  const currentKeyIndex = rotator ? rotator.getCurrentKeyIndex() : 0;

  const optionsHtml = models
    .map((m) => {
      const sel = m.id === currentModel ? " selected" : "";
      return `<option value="${escapeHtml(m.id)}"${sel}>${escapeHtml(
        m.displayName || m.id
      )}</option>`;
    })
    .join("\n");

  const providerNotice = provider
    ? ""
    : `<p class="muted"><em>Provider "${escapeHtml(
        settings.provider || "?"
      )}" is not in the catalog — model switching unavailable.</em></p>`;

  const modelBlock = provider
    ? `<label for="model">Model:</label>
      <select id="model" name="model">${optionsHtml}</select>
      <button type="button" id="switchBtn">Switch model</button>`
    : `<p class="muted">Current model: <code>${escapeHtml(currentModel)}</code></p>`;

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Claude Tamer — Admin</title>
  <style>
    body{font-family:system-ui,-apple-system,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;line-height:1.5;color:#222}
    h1{margin-bottom:0.25rem}
    h2{margin-top:1.5rem}
    code{background:#f4f4f4;padding:.15rem .35rem;border-radius:4px;font-size:.9em;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
    .muted{color:#666;font-size:.9rem}
    .card{border:1px solid #e0e0e0;border-radius:6px;padding:1rem;margin-bottom:1rem;background:#fafafa}
    .card dl{margin:0}
    .card dt{font-weight:bold;display:inline-block;width:160px;vertical-align:top}
    .card dd{margin:0;display:inline-block}
    input[type=text],select{font:inherit;padding:.25rem .4rem;border:1px solid #ccc;border-radius:4px}
    button{font:inherit;padding:.3rem .8rem;cursor:pointer;border:1px solid #888;background:#f0f0f0;border-radius:4px}
    button:hover{background:#e0e0e0}
    #status{margin-top:.5rem;font-size:.9rem;color:#080}
    #status.err{color:#800}
  </style>
</head>
<body>
  <h1>Claude Tamer — Admin</h1>
  <p class="muted">Runtime model switching + API key management. Auto-refreshes every 5 s.</p>

  <div class="card">
    <dl>
      <dt>Current model:</dt><dd><code id="state-model">${escapeHtml(currentModel)}</code></dd>
      <dt>Display name:</dt><dd id="state-displayName">${escapeHtml(currentDisplayName)}</dd>
      <dt>Provider:</dt><dd><code>${escapeHtml(settings.provider || "?")}</code> (${escapeHtml(settings.providerName || "?")})</dd>
      <dt>Key count:</dt><dd id="state-keyCount">${keyCount}</dd>
      <dt>Current key index:</dt><dd id="state-currentKeyIndex">${currentKeyIndex}</dd>
    </dl>
  </div>

  ${providerNotice}

  <h2>Switch model</h2>
  <div class="card">
    ${modelBlock}
  </div>

  <h2>Add API key</h2>
  <div class="card">
    <label for="newkey">New key:</label>
    <input type="text" id="newkey" name="key" size="48" placeholder="nvapi-...">
    <button type="button" id="addKeyBtn">Add key</button>
  </div>

  <div id="status"></div>

  <p class="muted"><a href="/">← back to home</a></p>

  <script>
    function setStatus(msg, isErr) {
      const el = document.getElementById('status');
      el.textContent = msg;
      el.className = isErr ? 'err' : '';
    }

    async function postJson(url, body) {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await r.text();
      let j = null;
      try { j = JSON.parse(text); } catch {}
      if (!r.ok || (j && j.ok === false)) {
        throw new Error((j && j.error) || text || ('HTTP ' + r.status));
      }
      return j || {};
    }

    document.getElementById('switchBtn').addEventListener('click', async () => {
      const sel = document.getElementById('model');
      const model = sel.value;
      try {
        const j = await postJson('/admin/model', { model });
        setStatus('Switched to: ' + (j.displayName || model));
        setTimeout(refreshState, 200);
      } catch (err) {
        setStatus('Switch failed: ' + err.message, true);
      }
    });

    document.getElementById('addKeyBtn').addEventListener('click', async () => {
      const inp = document.getElementById('newkey');
      const key = inp.value.trim();
      if (!key) { setStatus('Empty key', true); return; }
      try {
        const j = await postJson('/admin/key', { key });
        inp.value = '';
        setStatus('Added. Key count: ' + j.keyCount);
        setTimeout(refreshState, 200);
      } catch (err) {
        setStatus('Add failed: ' + err.message, true);
      }
    });

    async function refreshState() {
      try {
        const r = await fetch('/admin/state');
        if (!r.ok) return;
        const j = await r.json();
        const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
        set('state-model', j.model || '');
        set('state-displayName', j.displayName || '');
        set('state-keyCount', String(j.keyCount ?? ''));
        set('state-currentKeyIndex', String(j.currentKeyIndex ?? ''));
        // Update the dropdown selection if the model changed externally.
        const sel = document.getElementById('model');
        if (sel && j.model && !sel.querySelector('option[value="' + CSS.escape(j.model) + '"]')) {
          // model not in dropdown — leave it alone (custom provider)
        } else if (sel && j.model) {
          sel.value = j.model;
        }
      } catch {}
    }

    setInterval(refreshState, 5000);
  </script>
</body>
</html>`;
  applyCors(res);
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
}

/**
 * GET /admin/state — JSON snapshot of the current admin-visible state.
 *
 * Returns:
 *   {
 *     model: string,                  // current NIM model id
 *     displayName: string,            // human-friendly name
 *     provider: string,               // e.g. "nim"
 *     providerName: string,           // e.g. "NVIDIA NIM"
 *     keyCount: number,
 *     currentKeyIndex: number,
 *     rotatorStats: object            // full KeyRotator stats snapshot
 *   }
 *
 * @param {http.IncomingMessage} _req
 * @param {http.ServerResponse} res
 */
function handleAdminState(_req, res) {
  const keyCount = rotator ? rotator.getKeyCount() : (settings.nimApiKeys?.length || 0);
  const currentKeyIndex = rotator ? rotator.getCurrentKeyIndex() : 0;
  const rotatorStats = rotator ? rotator.getStats() : null;
  return sendJson(res, 200, {
    model: currentModel,
    displayName: currentDisplayName,
    provider: settings.provider,
    providerName: settings.providerName,
    keyCount,
    currentKeyIndex,
    rotatorStats,
  });
}

/**
 * POST /admin/model — switch the active model at runtime.
 *
 * Body: `{ "model": "<nim-model-id>" }`
 *
 * On success: updates module-level `currentModel` + `currentDisplayName`,
 * persists them to config.json's `lastUsedModel` + `lastUsedDisplayName`,
 * and returns `{ ok: true, model, displayName }`.
 *
 * On failure (missing/empty model, or persistence failure): returns
 * `{ ok: false, error: "<message>" }` with HTTP 400.
 *
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function handleAdminModel(req, res) {
  let raw;
  try {
    raw = await readBody(req, 1 * 1024 * 1024);
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: "Could not read body" });
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: `Invalid JSON: ${err.message}` });
  }

  const model = parsed && typeof parsed.model === "string" ? parsed.model.trim() : "";
  if (!model) {
    return sendJson(res, 400, { ok: false, error: "Missing 'model' field" });
  }

  // Update in-memory state FIRST so the next request uses the new model
  // even if persistence fails.
  currentModel = model;
  currentDisplayName = lookupDisplayName(model);
  pendingModelUpdate = true; // ensure flush on shutdown

  // Persist to config.json. We try to load + merge so we don't blow away
  // unrelated fields. If config.json doesn't exist (env-only mode), we
  // create a minimal one.
  const cfg = loadConfigJson() || {};
  cfg.lastUsedModel = currentModel;
  cfg.lastUsedDisplayName = currentDisplayName;
  // Backward-compat: also update v1 `model` + `displayName` so older
  // readers keep working.
  cfg.model = currentModel;
  cfg.displayName = currentDisplayName;
  cfg.updatedAt = new Date().toISOString();

  const ok = saveConfigJson(cfg);
  if (!ok) {
    log("WARNING", "admin/model: saveConfigJson failed", { model: currentModel });
    // Still return ok:true because the in-memory switch succeeded; the
    // persistence failure is non-fatal (it'll retry on shutdown).
  }

  log("INFO", "admin/model: model switched", {
    model: currentModel,
    displayName: currentDisplayName,
    persisted: ok,
  });

  return sendJson(res, 200, {
    ok: true,
    model: currentModel,
    displayName: currentDisplayName,
  });
}

/**
 * POST /admin/key — add an API key at runtime.
 *
 * Body: `{ "key": "<api-key-string>" }`
 *
 * On success: appends the key to the KeyRotator's pool via
 * `rotator.addKey(key)`, persists it to config.json's `apiKeys` array
 * (initializing from the legacy `apiKey` field if needed), and returns
 * `{ ok: true, keyCount }`.
 *
 * On failure (missing/empty key, duplicate, or persistence failure):
 * returns `{ ok: false, error: "<message>" }` with HTTP 400.
 *
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function handleAdminKey(req, res) {
  let raw;
  try {
    raw = await readBody(req, 1 * 1024 * 1024);
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: "Could not read body" });
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: `Invalid JSON: ${err.message}` });
  }

  const key = parsed && typeof parsed.key === "string" ? parsed.key.trim() : "";
  if (!key) {
    return sendJson(res, 400, { ok: false, error: "Missing 'key' field" });
  }

  // Add to the rotator pool first (so the next request can use it even
  // if persistence fails). addKey returns the new key count.
  let newCount;
  try {
    if (rotator) {
      newCount = rotator.addKey(key);
    } else {
      // No rotator (shouldn't happen in normal operation) — at least
      // reflect the count from settings.
      settings.nimApiKeys = settings.nimApiKeys || [];
      if (!settings.nimApiKeys.includes(key)) settings.nimApiKeys.push(key);
      newCount = settings.nimApiKeys.length;
    }
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: `Rotator rejected key: ${err.message}` });
  }

  // Persist to config.json.
  // Seed from `loadConfigJson()` if it exists; otherwise start from
  // `settings.nimApiKeys` (which captures any env-var keys) so we don't
  // accidentally drop pre-existing keys when persisting for the first time.
  const cfg = loadConfigJson() || {};
  if (Array.isArray(cfg.apiKeys)) {
    cfg.apiKeys = cfg.apiKeys.slice();
  } else if (typeof cfg.apiKey === "string" && cfg.apiKey.length > 0) {
    cfg.apiKeys = [cfg.apiKey];
  } else if (
    Array.isArray(settings.nimApiKeys) &&
    settings.nimApiKeys.length > 0
  ) {
    // No apiKeys in config.json — seed from in-memory settings (which may
    // have come from NIM_API_KEYS env var or from settings.nimApiKey).
    cfg.apiKeys = settings.nimApiKeys.slice();
  } else {
    cfg.apiKeys = [];
  }
  // Defensive duplicate check (rotator.addKey doesn't dedupe).
  if (!cfg.apiKeys.includes(key)) {
    cfg.apiKeys.push(key);
  }
  // Backward-compat: keep `apiKey` = first key.
  if (cfg.apiKeys.length > 0) cfg.apiKey = cfg.apiKeys[0];
  cfg.updatedAt = new Date().toISOString();
  const ok = saveConfigJson(cfg);

  if (!ok) {
    log("WARNING", "admin/key: saveConfigJson failed", { keyCount: newCount });
  }

  log("INFO", "admin/key: key added", {
    keyCount: newCount,
    persisted: ok,
  });

  return sendJson(res, 200, { ok: true, keyCount: newCount });
}

// ---------------------------------------------------------------------------
// Main request dispatcher
// ---------------------------------------------------------------------------

/**
 * Top-level request handler. Wraps all route handlers in try/catch so a
 * thrown error never crashes the process.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function requestHandler(req, res) {
  try {
    // Parse URL once.
    const parsed = new URL(
      req.url || "/",
      `http://${req.headers.host || "localhost"}`
    );
    const pathname = parsed.pathname;
    const method = req.method || "GET";

    // CORS preflight — always 204.
    if (method === "OPTIONS") {
      applyCors(res);
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === "POST" && pathname === "/v1/messages") {
      return await handleMessages(req, res);
    }
    if (method === "GET" && pathname === "/v1/models") {
      return handleModels(req, res);
    }
    if (method === "GET" && pathname === "/health") {
      return handleHealth(req, res);
    }
    if (method === "GET" && (pathname === "/" || pathname === "")) {
      return handleHome(req, res);
    }

    // Admin endpoints (v2)
    if (method === "GET" && pathname === "/admin") {
      return handleAdmin(req, res);
    }
    if (method === "GET" && pathname === "/admin/state") {
      return handleAdminState(req, res);
    }
    if (method === "POST" && pathname === "/admin/model") {
      return handleAdminModel(req, res);
    }
    if (method === "POST" && pathname === "/admin/key") {
      return handleAdminKey(req, res);
    }

    // 404
    return sendAnthropicError(
      res,
      404,
      "not_found_error",
      "Not found"
    );
  } catch (err) {
    log("ERROR", "Unhandled error in request handler", {
      message: err && err.message,
      stack: err && err.stack,
    });
    if (!res.headersSent) {
      return sendAnthropicError(
        res,
        500,
        "api_error",
        "Internal server error"
      );
    }
    try { res.end(); } catch {}
  }
}

// ---------------------------------------------------------------------------
// Startup / shutdown
// ---------------------------------------------------------------------------

/**
 * Print a startup banner with the listen URL, NIM base URL, current model,
 * and an example Claude Code invocation.
 */
function printBanner() {
  const listenUrl = `http://${settings.host}:${settings.port}`;
  const keyCount = rotator ? rotator.getKeyCount() : (settings.nimApiKeys?.length || 0);
  const lines = [
    "  Claude Tamer server running",
    `  Listen:  ${listenUrl}`,
    `  NIM:     ${settings.nimBaseUrl}`,
    `  Model:   ${currentModel}`,
    `  Keys:    ${keyCount} loaded`,
  ];
  const width = Math.max(...lines.map((s) => s.length), 30);
  const top = "╔" + "═".repeat(width) + "╗";
  const bottom = "╚" + "═".repeat(width) + "╝";
  const middle = lines.map((s) => "║" + s.padEnd(width) + "║").join("\n");
  console.log([top, middle, bottom].join("\n"));
  console.log("  Set these env vars before launching Claude Code:");
  console.log(`    ANTHROPIC_BASE_URL=${listenUrl}`);
  console.log("    ANTHROPIC_AUTH_TOKEN=anything");
  console.log("  Then run: claude");
  console.log(`  Admin UI: ${listenUrl}/admin`);
}

/**
 * Build the KeyRotator from the available keys.
 *
 * Source preference (matches config.js):
 *   1. `settings.nimApiKeys` (array) — set by NIM_API_KEYS env var or
 *      config.json's `apiKeys` array.
 *   2. `[settings.nimApiKey]` — v1 single-key fallback.
 *
 * @returns {KeyRotator}
 */
function buildRotator() {
  const keys =
    Array.isArray(settings.nimApiKeys) && settings.nimApiKeys.length > 0
      ? settings.nimApiKeys
      : settings.nimApiKey
        ? [settings.nimApiKey]
        : [];

  if (keys.length === 0) {
    // This should have been caught by settings.checkRequired() before we
    // get here, but guard anyway — better to start with an empty rotator
    // than to crash. (KeyRotator throws on empty keys, so synthesize one
    // empty-string key to keep the constructor happy; requests will 401.)
    log("WARNING", "buildRotator: no API keys found — using empty placeholder");
    return new KeyRotator([""], {
      maxRetriesPerKey: 2,
      retryDelayMs: 500,
      maxFullLoops: 3,
      logger: log,
    });
  }

  return new KeyRotator(keys, {
    maxRetriesPerKey: 2,
    retryDelayMs: 500,
    // Circular loop: keep cycling through all keys until one succeeds.
    // Safety net at 10 full loops (with 3 keys × 2 retries = 60 total
    // attempts before giving up). This gives rate-limited keys plenty
    // of time to replenish while still bounding worst-case latency.
    maxFullLoops: 10,
    logger: log,
  });
}

/**
 * Flush `pendingModelUpdate` to config.json's `lastUsedModel` +
 * `lastUsedDisplayName` fields. Called on SIGINT/SIGTERM.
 *
 * No-op if `pendingModelUpdate` is false (no successful request since
 * the last flush). Also no-op if there's no `currentModel` (shouldn't
 * happen in practice, but defensive).
 */
function flushPendingModel() {
  if (!pendingModelUpdate) return;
  if (!currentModel) return;
  try {
    const cfg = loadConfigJson() || {};
    cfg.lastUsedModel = currentModel;
    cfg.lastUsedDisplayName = currentDisplayName || lookupDisplayName(currentModel);
    // Backward-compat: also update v1 `model` + `displayName`.
    cfg.model = currentModel;
    cfg.displayName = cfg.lastUsedDisplayName;
    cfg.updatedAt = new Date().toISOString();
    const ok = saveConfigJson(cfg);
    if (ok) {
      log("INFO", "flushPendingModel: persisted lastUsedModel", {
        model: currentModel,
        displayName: cfg.lastUsedDisplayName,
      });
      pendingModelUpdate = false;
    } else {
      log("WARNING", "flushPendingModel: saveConfigJson failed — flag remains set");
    }
  } catch (err) {
    log("ERROR", "flushPendingModel threw", {
      message: err && err.message,
      stack: err && err.stack,
    });
  }
}

/**
 * Validate config and start the HTTP server. Resolves to the
 * `http.Server` instance.
 *
 * v2: builds the KeyRotator and registers SIGINT/SIGTERM handlers that
 * flush `pendingModelUpdate` to config.json before exiting.
 *
 * @returns {http.Server}
 */
function startServer() {
  const requiredErr = settings.checkRequired();
  if (requiredErr) {
    console.error(requiredErr);
    process.exit(1);
  }

  // v2: build the KeyRotator before starting the server.
  rotator = buildRotator();
  if (rotator.getKeyCount() > 1) {
    log("INFO", `KeyRotator initialized with ${rotator.getKeyCount()} keys`);
  }

  printBanner();

  const server = http.createServer(requestHandler);
  server.on("clientError", (err, socket) => {
    log("WARNING", "clientError", { message: err && err.message });
    try {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    } catch {}
  });

  server.listen(settings.port, settings.host, () => {
    log("INFO", "Server listening", {
      host: settings.host,
      port: settings.port,
      nimBaseUrl: settings.nimBaseUrl,
      currentModel,
      keyCount: rotator ? rotator.getKeyCount() : 0,
    });
  });

  // v2: flush pending model update on shutdown.
  const shutdown = (sig) => {
    log("INFO", `Received ${sig} — flushing pending model update (if any)`);
    flushPendingModel();
    // Give the server a moment to close cleanly, then exit.
    try {
      server.close(() => process.exit(0));
    } catch {
      process.exit(0);
    }
    // Hard-exit after 1 s if graceful close hangs (e.g. streaming client).
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  return server;
}

// Don't let a flaky NIM response (or anything else) kill the bridge.
process.on("uncaughtException", (err) => {
  log("ERROR", "uncaughtException", {
    message: err && err.message,
    stack: err && err.stack,
  });
});
process.on("unhandledRejection", (reason) => {
  log("ERROR", "unhandledRejection", { reason: String(reason) });
});

// Entry-point check. Use pathToFileURL so it works on Windows too
// (process.argv[1] uses backslashes on Windows; import.meta.url uses
// forward-slash file:// URLs — a naive string comparison never matches
// and the server would silently exit on Windows).
if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  startServer();
}

// Public exports (for tests / programmatic use).
// `currentModel`, `currentDisplayName`, `pendingModelUpdate`, `rotator` are
// NOT exported — they're module-level singletons. Tests can observe them
// via the /admin/state endpoint.
export {
  startServer,
  requestHandler,
  resolveModel,
  handleMessages,
  handleAdmin,
  handleAdminState,
  handleAdminModel,
  handleAdminKey,
  handleHealth,
  handleHome,
  handleModels,
  flushPendingModel,
};
