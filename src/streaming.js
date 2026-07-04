// src/streaming.js
//
// Streaming adapter that converts an OpenAI-compatible chat.completions
// SSE stream (delivered as a `fetch` Response whose `body` is a web
// ReadableStream of `data: {...}\n\n` lines) into an Anthropic Messages
// API SSE stream (`event: <type>\ndata: {...}\n\n` lines, terminated by
// `data: [DONE]\n\n`).
//
// Pure ES module. Zero runtime dependencies — Node.js 18+ built-ins only.

import { Readable } from "node:stream";
import { log } from "./config.js";

/**
 * Map an OpenAI `finish_reason` to an Anthropic `stop_reason` per the
 * bridge contract.
 *
 * @param {string|null|undefined} finishReason
 * @param {boolean} anyToolCallsSeen — whether any tool_calls were emitted
 *   during the stream (affects the `stop` mapping).
 * @returns {"end_turn"|"tool_use"|"max_tokens"}
 */
function mapStopReason(finishReason, anyToolCallsSeen) {
  switch (finishReason) {
    case "stop":
      return anyToolCallsSeen ? "tool_use" : "end_turn";
    case "length":
      return "max_tokens";
    case "tool_calls":
    case "function_call":
      return "tool_use";
    case "content_filter":
      return "end_turn";
    default:
      // null, undefined, or unknown → safe default
      return "end_turn";
  }
}

/**
 * Convert an OpenAI chat.completions streaming `fetch` Response into an
 * Anthropic `/v1/messages` SSE Readable stream.
 *
 * Emits the following event sequence (each event is two lines:
 * `event: <type>\n` followed by `data: <json>\n\n`):
 *
 *   1. message_start  (always, first)
 *   2. ping           (always, after message_start)
 *   3. content_block_start / content_block_delta(s) / content_block_stop
 *      for each content block (text and/or tool_use) as deltas arrive
 *   4. message_delta  (terminal — carries stop_reason + output_tokens)
 *   5. message_stop   (terminal)
 *   6. `data: [DONE]\n\n` (final terminator, no event: prefix)
 *
 * On any mid-stream error (network drop, reader failure), the stream is
 * gracefully finalized with `stop_reason:"end_turn"` + message_stop +
 * [DONE] so the client never hangs.
 *
 * @param {Response} openaiResponse - A `fetch` Response whose `body` is a
 *   web ReadableStream of SSE bytes (`data: {...}\n\n` lines).
 * @param {{ model: string, requestId: string }} opts
 * @returns {import("node:stream").Readable} A Node Readable that emits
 *   SSE-formatted UTF-8 Buffer chunks, ending with `data: [DONE]\n\n`.
 */
export function streamAnthropicFromOpenAI(openaiResponse, { model, requestId }) {
  /**
   * Format a single Anthropic SSE event as a UTF-8 string. The wrapper
   * generator below bufferizes every yielded value to a UTF-8 Buffer
   * before it reaches the consumer.
   */
  const sse = (eventType, payload) =>
    `event: ${eventType}\n` +
    `data: ${JSON.stringify(payload)}\n\n`;

  async function* gen() {
    // ── State ────────────────────────────────────────────────────────
    let openIndex = null; // Anthropic index of the currently-open content block, or null
    let openType = null; // "text" | "tool_use" | null
    let textBlockOpened = false; // has a text block ever been opened? (lives at index 0)
    let nextIndex = 0; // next Anthropic content_block index to assign
    /** @type {Map<number, number>} openai tool_call.index -> anthropic block index */
    const toolCallMap = new Map();
    let currentToolOpenAiIndex = null; // openai tool_call.index currently open
    let finishReason = null;
    let outputTokens = 0;
    let anyToolCallsSeen = false;

    // ── Block helpers (closures over state above) ────────────────────
    function closeCurrent() {
      if (openIndex === null) return null;
      const idx = openIndex;
      openIndex = null;
      openType = null;
      currentToolOpenAiIndex = null;
      return sse("content_block_stop", {
        type: "content_block_stop",
        index: idx,
      });
    }

    function openTextBlock() {
      // The text block always opens at index 0 the first time. If a text
      // delta ever arrives after the original text block was closed
      // (unusual, but possible), open a new text block at the next index.
      const idx = textBlockOpened ? nextIndex : 0;
      if (!textBlockOpened) {
        textBlockOpened = true;
        nextIndex = 1;
      } else {
        nextIndex = Math.max(nextIndex, idx + 1);
      }
      openIndex = idx;
      openType = "text";
      return sse("content_block_start", {
        type: "content_block_start",
        index: idx,
        content_block: { type: "text", text: "" },
      });
    }

    function openToolBlock(anthropicIdx, id, name) {
      openIndex = anthropicIdx;
      openType = "tool_use";
      return sse("content_block_start", {
        type: "content_block_start",
        index: anthropicIdx,
        content_block: { type: "tool_use", id, name, input: "" },
      });
    }

    /** Emit the terminal message_delta + message_stop + [DONE] sequence. */
    function finalize() {
      const events = [];
      const closeEvt = closeCurrent();
      if (closeEvt) events.push(closeEvt);
      const stopReason = mapStopReason(finishReason, anyToolCallsSeen);
      events.push(
        sse("message_delta", {
          type: "message_delta",
          delta: { stop_reason: stopReason, stop_sequence: null },
          usage: { output_tokens: outputTokens },
        })
      );
      events.push(sse("message_stop", { type: "message_stop" }));
      events.push("data: [DONE]\n\n");
      return events;
    }

    // ── Helper: extract JSON objects from a text blob using brace-depth ──
    // Used as a fallback when JSON.parse fails on a data: line — this
    // handles the case where NIM (or another provider) concatenates
    // multiple JSON objects with NO separator, e.g.:
    //   {"id":"...","choices":[...]}{"id":"...","choices":[...]}
    // The brace-depth tracker correctly splits them by finding matching
    // `{}{}`  pairs, accounting for braces inside JSON string values.
    function extractJsonObjectsFromText(text) {
      const results = [];
      let i = 0;
      while (i < text.length) {
        const start = text.indexOf("{", i);
        if (start === -1) break;
        let depth = 0;
        let inString = false;
        let escape = false;
        let end = -1;
        for (let j = start; j < text.length; j++) {
          const c = text[j];
          if (escape) { escape = false; continue; }
          if (c === "\\") { escape = true; continue; }
          if (c === '"') { inString = !inString; continue; }
          if (inString) continue;
          if (c === "{") depth++;
          else if (c === "}") {
            depth--;
            if (depth === 0) { end = j + 1; break; }
          }
        }
        if (end === -1) break; // incomplete object — wait for more bytes
        const jsonStr = text.slice(start, end);
        try {
          results.push(JSON.parse(jsonStr));
        } catch {
          // Valid braces but invalid JSON — skip this object
        }
        i = end;
      }
      return results;
    }

    // ── Helper: process one parsed OpenAI chunk into Anthropic SSE events ──
    // Refactored into a generator so it can be called from multiple places:
    // the normal JSON.parse path AND the brace-depth fallback path.
    function* processChunk(chunk) {
      const choice = chunk.choices && chunk.choices[0];
      if (!choice) {
        if (chunk.usage && typeof chunk.usage.completion_tokens === "number") {
          outputTokens = chunk.usage.completion_tokens;
        }
        return;
      }
      const delta = choice.delta || {};

      if (typeof delta.content === "string" && delta.content.length > 0) {
        if (openType !== "text") {
          const closeEvt = closeCurrent();
          if (closeEvt) yield closeEvt;
          yield openTextBlock();
        }
        yield sse("content_block_delta", {
          type: "content_block_delta",
          index: openIndex,
          delta: { type: "text_delta", text: delta.content },
        });
      }

      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
        anyToolCallsSeen = true;
        for (const tc of delta.tool_calls) {
          const oaiIdx = typeof tc.index === "number" ? tc.index : 0;
          let anthropicIdx = toolCallMap.get(oaiIdx);
          const isNew = anthropicIdx === undefined;
          if (isNew) {
            anthropicIdx = nextIndex;
            nextIndex += 1;
            toolCallMap.set(oaiIdx, anthropicIdx);
          }
          if (currentToolOpenAiIndex !== oaiIdx) {
            const closeEvt = closeCurrent();
            if (closeEvt) yield closeEvt;
          }
          if (isNew) {
            const id = tc.id || `toolu_${requestId}_${oaiIdx}`;
            const name = (tc.function && tc.function.name) || "unknown_tool";
            yield openToolBlock(anthropicIdx, id, name);
            currentToolOpenAiIndex = oaiIdx;
          } else {
            currentToolOpenAiIndex = oaiIdx;
            openIndex = anthropicIdx;
            openType = "tool_use";
          }
          const args =
            tc.function && typeof tc.function.arguments === "string"
              ? tc.function.arguments
              : "";
          if (args.length > 0) {
            yield sse("content_block_delta", {
              type: "content_block_delta",
              index: anthropicIdx,
              delta: { type: "input_json_delta", partial_json: args },
            });
          }
        }
      }

      if (choice.finish_reason) {
        finishReason = choice.finish_reason;
        const closeEvt = closeCurrent();
        if (closeEvt) yield closeEvt;
      }
      if (chunk.usage && typeof chunk.usage.completion_tokens === "number") {
        outputTokens = chunk.usage.completion_tokens;
      }
    }

    // ── 1) message_start (always first) ─────────────────────────────
    yield sse("message_start", {
      type: "message_start",
      message: {
        id: requestId,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });

    // ── 2) ping (after message_start, before first content block) ───
    yield sse("ping", { type: "ping" });

    // ── 3) Consume the OpenAI SSE stream ────────────────────────────
    try {
      const body = openaiResponse && openaiResponse.body;
      if (!body || typeof body.getReader !== "function") {
        throw new Error("openaiResponse.body is not a web ReadableStream");
      }
      const reader = body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buf = "";
      let sawDone = false;

      while (!sawDone) {
        const { value, done: readerDone } = await reader.read();
        if (readerDone) break;
        buf += decoder.decode(value, { stream: true });

        // ── SSE event splitter ─────────────────────────────────────────
        // Per the SSE spec, events are separated by a blank line — `\n\n`
        // (or `\r\n\r\n`). Some real-world OpenAI-compatible servers
        // (notably NVIDIA NIM) violate this and separate `data:` events
        // with a SINGLE `\n`. So we need a tolerant splitter:
        //
        //   1. Normalize `\r\n` → `\n` first.
        //   2. Find the next event boundary: either `\n\n` (standard),
        //      or `\n` followed by `data:` (NIM-style), whichever comes
        //      first.
        //   3. Extract the event, slice it off the buffer.
        //   4. If neither boundary is present yet, wait for more bytes.
        buf = buf.replace(/\r\n/g, "\n");

        // eslint-disable-next-line no-constant-condition
        while (true) {
          // Find the standard `\n\n` boundary.
          const dblIdx = buf.indexOf("\n\n");
          // Find a NIM-style single-`\n` followed by `data:` boundary.
          // We look for `\ndata:` anywhere starting from index 1 (so we
          // don't match a `data:` at the very start of the buffer).
          const singleIdx = (function () {
            // Only consider this if there's actual `data:` content already
            // in buf (i.e. the buffer starts with `data:` or a trimmed
            // version of it).
            const idx = buf.indexOf("\ndata:", 1);
            return idx === -1 ? -1 : idx;
          })();

          // Pick the earliest valid boundary.
          let sep = -1;
          let sepLen = 0;
          if (dblIdx !== -1 && (singleIdx === -1 || dblIdx <= singleIdx)) {
            sep = dblIdx;
            sepLen = 2;
          } else if (singleIdx !== -1) {
            sep = singleIdx;
            sepLen = 1;
          }

          if (sep === -1) break; // no complete event yet, wait for more bytes

          const rawEvent = buf.slice(0, sep);
          buf = buf.slice(sep + sepLen);

          // A single SSE event may carry multiple `data:` lines; we only
          // care about the data payload. Strip a leading `data:` (or
          // `data:` with trailing space) from the raw event.
          const trimmed = rawEvent.trim();
          if (!trimmed) continue;

          let dataLine = trimmed;
          if (dataLine.startsWith("data:")) {
            dataLine = dataLine.slice(5);
          } else if (dataLine.startsWith("data")) {
            // Tolerate missing colon.
            dataLine = dataLine.slice(4);
          } else {
            // Not a data line (e.g. event: or comment) — skip.
            continue;
          }
          dataLine = dataLine.trim();

          if (dataLine === "[DONE]") {
            sawDone = true;
            break;
          }

          let chunk;
          try {
            chunk = JSON.parse(dataLine);
            // Normal path: single JSON object parsed cleanly.
            yield* processChunk(chunk);
          } catch (e) {
            // Fallback: the dataLine probably contains MULTIPLE JSON objects
            // glued together with no separator (NIM does this — sends
            // `{...}{...}{...}` on a single `data:` line or concatenated
            // across lines with no proper SSE boundary). Use brace-depth
            // tracking to extract each object individually.
            const extracted = extractJsonObjectsFromText(dataLine);
            if (extracted.length === 0) {
              log("WARNING", "streaming: failed to parse SSE payload, skipping", {
                err: String(e),
                snippet: dataLine.slice(0, 120),
              });
              continue;
            }
            // Process every extracted object as its own chunk.
            for (const obj of extracted) {
              yield* processChunk(obj);
            }
          }
        }
      }

      // Flush any leftover bytes (event without trailing `\n\n`).
      // Use the brace-depth extractor to handle any separator format
      // (standard \n\n, NIM single-\n, or fully concatenated JSON).
      if (!sawDone && buf.trim()) {
        // Strip all `data:` prefixes and check for [DONE]
        const cleaned = buf.replace(/\r\n/g, "\n").replace(/^data:\s?/gm, "").trim();
        if (cleaned.includes("[DONE]")) {
          sawDone = true;
        }
        // Extract all JSON objects using brace-depth tracking
        const extracted = extractJsonObjectsFromText(cleaned);
        for (const chunk of extracted) {
          try {
            yield* processChunk(chunk);
          } catch {
            // Ignore unparseable trailing bytes.
          }
        }
        buf = "";
      }

      // ── 4-6) Terminal sequence ─────────────────────────────────────
      for (const e of finalize()) yield e;
    } catch (err) {
      log("ERROR", "streaming: error mid-stream, finalizing gracefully", {
        err: String(err),
      });
      for (const e of finalize()) yield e;
    }
  }

  // Ensure every emitted chunk is a Buffer of UTF-8 bytes (per the bridge
  // contract). `Readable.from()` over a string-yielding async generator
  // propagates the strings as-is on some Node versions; explicitly
  // bufferize so the downstream consumer (HTTP response writer) always
  // receives raw bytes.
  async function* bufferize(iter) {
    for await (const chunk of iter) {
      yield Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(String(chunk), "utf-8");
    }
  }

  return Readable.from(bufferize(gen()));
}
