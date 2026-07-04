// src/nim_client.js
// ---------------------------------------------------------------------------
// Thin HTTP client wrapper around the NVIDIA NIM (OpenAI-compatible) API.
//
// Pure ES module. Zero runtime dependencies. Uses Node.js 18+ built-in
// `fetch` and `AbortController`. The caller is responsible for consuming
// the returned `Response` object (either via `.json()` for non-streaming
// requests or by reading the response body as an SSE stream).
//
// v2 UPGRADE (subagent J / v2-4):
//   - `callNim(pathSuffix, body, { stream, key })` now accepts an optional
//     `key` parameter. If provided, it is used verbatim in the
//     `Authorization: Bearer <key>` header. If omitted / null, the client
//     falls back to `settings.nimApiKey` (legacy v1 behavior) — so existing
//     callers keep working unchanged.
//   - New `callNimWithRotation(pathSuffix, body, { stream, rotator })` drives
//     a `KeyRotator` (see `./key_rotator.js`) and returns the successful
//     `fetch` Response. On `AllKeysExhaustedError` it returns the last
//     captured Response so the server can translate it into an Anthropic-
//     style error.
//
// Exports:
//   - buildUrl(pathSuffix)                  → string
//   - callNim(pathSuffix, body, { stream, key }) → Promise<Response>
//   - callNimWithRotation(pathSuffix, body, { stream, rotator }) → Promise<Response>
// ---------------------------------------------------------------------------

import { settings, log } from "./config.js";
import {
  KeyRotator,
  RotationError,
  AllKeysExhaustedError,
} from "./key_rotator.js";

/**
 * Build a fully-qualified NIM URL from a path suffix.
 *
 * The NIM base URL is read from `settings.nimBaseUrl` (which has any
 * trailing slashes stripped by `Settings`). The path suffix is appended
 * verbatim — callers should pass values like `"/chat/completions"`.
 *
 * @param {string} pathSuffix - Path under the NIM base URL, e.g. "/chat/completions".
 * @returns {string} The full URL.
 *
 * @example
 *   buildUrl("/chat/completions")
 *   // → "https://integrate.api.nvidia.com/v1/chat/completions"
 */
export function buildUrl(pathSuffix) {
  return settings.nimBaseUrl + pathSuffix;
}

/**
 * Send a request to the NIM API and return the raw `fetch` Response.
 *
 * The caller decides how to consume the response (`.json()` for
 * non-streaming or read the body as SSE for streaming). Authentication,
 * JSON encoding, content-type negotiation, and request timeout are all
 * handled here.
 *
 * v2: the `key` option lets the caller specify which API key to use for
 * this single call. When omitted (or null/undefined/empty), the client
 * falls back to `settings.nimApiKey`. This is what enables
 * `callNimWithRotation` to drive a multi-key pool — each retry/rotation
 * passes a different `key`.
 *
 * @param {string} pathSuffix - Path under the NIM base URL (e.g. "/chat/completions").
 * @param {object} body - Request payload (will be JSON.stringify'd).
 * @param {object} [opts]
 * @param {boolean} [opts.stream=false] - When true, sends `Accept: text/event-stream`.
 * @param {string} [opts.key] - API key to use for `Authorization: Bearer <key>`.
 *   If omitted / null / empty, falls back to `settings.nimApiKey`.
 * @returns {Promise<Response>} The fetch Response object. Inspect `.status`
 *   / `.ok` and call `.json()` or consume the body stream as needed.
 *
 * @throws {Error} If the request is aborted (timeout) or fails at the
 *   transport layer. HTTP error statuses do NOT throw — the Response is
 *   returned with the failing status code and the caller inspects `.ok`.
 */
export async function callNim(pathSuffix, body, { stream = false, key } = {}) {
  const url = buildUrl(pathSuffix);
  const timeoutMs = Math.max(1, Number(settings.requestTimeout) * 1000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  // v2: prefer the caller-supplied key; fall back to settings.nimApiKey.
  const authKey =
    typeof key === "string" && key.length > 0 ? key : settings.nimApiKey;

  const headers = {
    Authorization: `Bearer ${authKey}`,
    "Content-Type": "application/json",
    Accept: stream ? "text/event-stream" : "application/json",
  };

  try {
    log("DEBUG", "→ NIM request", {
      url,
      stream,
      model: body && body.model,
      timeoutMs,
      keySource: typeof key === "string" && key.length > 0 ? "param" : "settings",
    });
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    log("DEBUG", "← NIM response", {
      url,
      status: response.status,
      ok: response.ok,
    });
    return response;
  } catch (err) {
    // AbortError → timeout (or caller-initiated abort)
    const aborted = err && (err.name === "AbortError" || err.code === 20);
    log("ERROR", "NIM request failed", {
      url,
      aborted: !!aborted,
      message: err && err.message,
    });
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Drive a NIM call through a `KeyRotator`, automatically retrying on the
 * same key (up to `maxRetriesPerKey`) and rotating to the next key on
 * 429 / 503 / 504 / 5xx responses.
 *
 * Contract:
 *   - On success (any 2xx / non-retryable status), returns the `fetch`
 *     `Response` from the winning call. The caller consumes it normally.
 *   - On `AllKeysExhaustedError` (every key hit its retry budget), returns
 *     the *last* Response captured — typically a 429 / 503 — so the server
 *     can translate it into an Anthropic-style error response with the
 *     real upstream status. If no Response was ever captured (e.g. every
 *     attempt threw at the transport layer before `fetch` resolved), a
 *     synthetic 503 Response is synthesized.
 *   - On any other thrown error (transport/timeout that the rotator
 *     propagates because it is not a `RotationError`), the error is
 *     re-thrown so the caller can handle it.
 *
 * @param {string} pathSuffix - Path under the NIM base URL (e.g. "/chat/completions").
 * @param {object} body - Request payload (will be JSON.stringify'd).
 * @param {object} [opts]
 * @param {boolean} [opts.stream=false] - Passed through to `callNim`.
 * @param {KeyRotator} [opts.rotator] - The KeyRotator instance to drive.
 *   If omitted, falls back to a plain `callNim(...)` using
 *   `settings.nimApiKey` — useful for tests and legacy code paths.
 * @returns {Promise<Response>} The successful Response, or the last Response
 *   seen if all keys were exhausted.
 */
export async function callNimWithRotation(
  pathSuffix,
  body,
  { stream = false, rotator } = {}
) {
  // Legacy fallback — no rotator supplied → single-key call.
  if (!rotator) {
    return callNim(pathSuffix, body, { stream });
  }

  // Track the most recent Response so we can return it on
  // AllKeysExhaustedError. (Network errors before `fetch` resolves won't
  // populate this — handled below.)
  let lastResponse = null;

  try {
    const response = await rotator.callWithRotation(async (key, attempt) => {
      const resp = await callNim(pathSuffix, body, { stream, key });
      lastResponse = resp;
      log("DEBUG", "callNimWithRotation: attempt result", {
        keyIndex: rotator.getCurrentKeyIndex(),
        attempt,
        status: resp && resp.status,
      });
      return resp;
    });
    return response;
  } catch (err) {
    if (err instanceof AllKeysExhaustedError) {
      log("WARNING", "callNimWithRotation: all keys exhausted", {
        lastStatus: err.lastStatus,
        keysTried: err.keysTried,
        stats: err.stats,
      });
      // Return the last Response we captured (typically the 429/503 that
      // triggered the final rotation failure). The server will translate
      // its status into an Anthropic-style error.
      if (lastResponse) {
        return lastResponse;
      }
      // No Response captured — synthesize a 503 so the server has something
      // to translate. (This is rare: it would require every attempt to fail
      // before `fetch` resolved, e.g. all keys threw AbortError on the very
      // first call — which would normally propagate as a non-RotationError.)
      return new Response(
        JSON.stringify({
          error: {
            type: "server_error",
            message: "All API keys exhausted — no upstream response received.",
          },
        }),
        {
          status: 503,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
    // Non-rotation error — propagate.
    throw err;
  }
}

export default { callNim, callNimWithRotation, buildUrl };
