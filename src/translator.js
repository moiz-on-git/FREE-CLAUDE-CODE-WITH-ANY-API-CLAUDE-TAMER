// src/translator.js
//
// Translation layer between the Anthropic Messages API (`/v1/messages`) and
// the OpenAI Chat Completions API (`/chat/completions`) used by NVIDIA NIM.
//
// Pure ES module. Zero runtime dependencies — Node.js 18+ built-ins only.
//
// Exports:
//   - anthropicToOpenAI(anthropicBody) → { url, body, headers? }
//   - openAIToAnthropic(openaiJson, { model, requestId }) → Anthropic response
//   - OPENAI_MAX_TOKENS_FALLBACK (number)
//
// All functions are defensive: they never throw on weird input shapes. When
// something is unparseable, a best-effort object is returned instead.

/**
 * Fallback `max_tokens` value used when an Anthropic request omits
 * `max_tokens`. (Anthropic requires the field, but Claude Code occasionally
 * sends requests without it.)
 * @type {number}
 */
export const OPENAI_MAX_TOKENS_FALLBACK = 4096;

/**
 * Convert an Anthropic `/v1/messages` request body into an OpenAI
 * `/chat/completions` request descriptor.
 *
 * @param {object} anthropicBody - The Anthropic Messages API request body.
 * @returns {{ url: string, body: object }}
 *   `url` is the NIM chat-completions path (`/chat/completions`; the server
 *   prepends the configured base URL). `body` is the OpenAI chat
 *   completions request body (JSON-serializable). `headers` is omitted —
 *   the server supplies auth/Content-Type.
 */
export function anthropicToOpenAI(anthropicBody) {
  const body = anthropicBody && typeof anthropicBody === "object" ? anthropicBody : {};
  const messages = [];

  // ── 1. System prompt ────────────────────────────────────────────────────
  // Anthropic `system` is a string OR an array of {type:"text", text} blocks.
  // Collapse into a single OpenAI system message at the start.
  if (body.system != null && body.system !== "") {
    let sysText = "";
    if (typeof body.system === "string") {
      sysText = body.system;
    } else if (Array.isArray(body.system)) {
      sysText = body.system
        .filter((b) => b && b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("\n");
    } else {
      sysText = String(body.system);
    }
    if (sysText.length > 0) {
      messages.push({ role: "system", content: sysText });
    }
  }

  // ── 2. Messages ─────────────────────────────────────────────────────────
  const srcMessages = Array.isArray(body.messages) ? body.messages : [];
  for (const msg of srcMessages) {
    if (!msg || typeof msg !== "object") continue;
    const role = msg.role === "assistant" ? "assistant" : "user";
    const content = msg.content;

    // String content — fast path.
    if (typeof content === "string") {
      messages.push({ role, content });
      continue;
    }
    // Unknown / missing content — coerce.
    if (!Array.isArray(content)) {
      messages.push({ role, content: content == null ? "" : String(content) });
      continue;
    }

    if (role === "assistant") {
      convertAssistantBlocks(content, messages);
    } else {
      convertUserBlocks(content, messages);
    }
  }

  // Ensure at least one user message exists (OpenAI requires ≥1 message).
  if (messages.length === 0) {
    messages.push({ role: "user", content: "" });
  }

  // ── 3. Build the OpenAI request body ────────────────────────────────────
  const out = {
    model: typeof body.model === "string" ? body.model : "",
    messages,
    max_tokens:
      typeof body.max_tokens === "number" && body.max_tokens > 0
        ? body.max_tokens
        : OPENAI_MAX_TOKENS_FALLBACK,
  };

  // Pass-through optionals.
  if (typeof body.temperature === "number") out.temperature = body.temperature;
  if (typeof body.top_p === "number") out.top_p = body.top_p;
  // `top_k` has no OpenAI equivalent → dropped intentionally.

  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    out.stop = body.stop_sequences.filter((s) => typeof s === "string");
    if (out.stop.length === 0) delete out.stop;
  }

  if (body.stream === true) out.stream = true;

  // ── 4. Tools ─────────────────────────────────────────────────────────────
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const oaTools = [];
    for (const t of body.tools) {
      if (!t || typeof t !== "object" || !t.name) continue;
      const fn = { name: t.name };
      if (typeof t.description === "string" && t.description.length > 0) {
        fn.description = t.description;
      }
      // Anthropic `input_schema` → OpenAI `parameters`.
      fn.parameters =
        t.input_schema && typeof t.input_schema === "object"
          ? t.input_schema
          : { type: "object", properties: {} };
      oaTools.push({ type: "function", function: fn });
    }
    if (oaTools.length > 0) out.tools = oaTools;
  }

  // ── 5. Tool choice ───────────────────────────────────────────────────────
  if (body.tool_choice != null) {
    const tc = convertToolChoice(body.tool_choice);
    if (tc !== undefined) out.tool_choice = tc;
  }

  return { url: "/chat/completions", body: out };
}

/**
 * Convert an OpenAI chat-completions response (non-streaming) into the
 * Anthropic `/v1/messages` response object.
 *
 * @param {object} openaiJson - Parsed OpenAI response JSON.
 * @param {{ model?: string, requestId?: string }} [opts]
 *   `model` is the ORIGINAL Anthropic model name (echoed back verbatim).
 *   `requestId` becomes the response `id` if provided.
 * @returns {object} Anthropic Messages API response object.
 */
export function openAIToAnthropic(openaiJson, opts = {}) {
  const safe = openaiJson && typeof openaiJson === "object" ? openaiJson : {};
  const choices = Array.isArray(safe.choices) ? safe.choices : [];
  const choice = choices[0] || {};
  const message = (choice.message && typeof choice.message === "object") ? choice.message : {};
  const finishReason = choice.finish_reason;
  const contentStr = message.content;
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];

  // ── Content blocks ───────────────────────────────────────────────────────
  const blocks = [];

  // Text block.
  if (typeof contentStr === "string" && contentStr.length > 0) {
    blocks.push({ type: "text", text: contentStr });
  } else if (toolCalls.length === 0) {
    // Anthropic always wants at least one content block.
    blocks.push({ type: "text", text: "" });
  }

  // Tool_use blocks.
  for (const tc of toolCalls) {
    if (!tc || typeof tc !== "object") continue;
    const fn = (tc.function && typeof tc.function === "object") ? tc.function : {};
    let input;
    const rawArgs = typeof fn.arguments === "string" ? fn.arguments : undefined;
    if (rawArgs != null) {
      try {
        input = JSON.parse(rawArgs);
      } catch {
        // Fall back to the raw arguments string.
        input = rawArgs;
      }
    } else {
      input = {};
    }
    blocks.push({
      type: "tool_use",
      id: typeof tc.id === "string" ? tc.id : "",
      name: typeof fn.name === "string" ? fn.name : "",
      input,
    });
  }

  // ── stop_reason ──────────────────────────────────────────────────────────
  const stopReason = mapFinishReason(finishReason, toolCalls.length > 0);

  // ── Usage ────────────────────────────────────────────────────────────────
  const usage = (safe.usage && typeof safe.usage === "object") ? safe.usage : {};
  const inputTokens =
    typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : 0;
  const outputTokens =
    typeof usage.completion_tokens === "number" ? usage.completion_tokens : 0;

  // ── id ────────────────────────────────────────────────────────────────────
  const id =
    typeof opts.requestId === "string" && opts.requestId.length > 0
      ? opts.requestId
      : `msg_${Math.random().toString(36).slice(2)}`;

  return {
    id,
    type: "message",
    role: "assistant",
    model: typeof opts.model === "string" ? opts.model : "",
    content: blocks,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
    },
  };
}

// ─── internal helpers ──────────────────────────────────────────────────────

/**
 * Map an OpenAI `finish_reason` to an Anthropic `stop_reason`.
 * @param {string|null|undefined} finishReason
 * @param {boolean} hasToolCalls
 * @returns {"end_turn"|"tool_use"|"max_tokens"|"stop_sequence"}
 */
function mapFinishReason(finishReason, hasToolCalls) {
  switch (finishReason) {
    case "stop":
      return hasToolCalls ? "tool_use" : "end_turn";
    case "length":
      return "max_tokens";
    case "tool_calls":
    case "function_call":
      return "tool_use";
    case "content_filter":
      return "end_turn";
    default:
      // null / undefined / unknown → safe default.
      return "end_turn";
  }
}

/**
 * Convert an Anthropic tool_choice value into an OpenAI tool_choice value.
 *   - "auto" / "any" / "none" (strings) → "auto" / "required" / "none"
 *   - {type:"auto"} → "auto"
 *   - {type:"any"} → "required"   (OpenAI uses "required" for "any")
 *   - {type:"tool", name} → {type:"function", function:{name}}
 *   - {type:"none"} → "none"
 * @param {string|object} tc
 * @returns {string|object|undefined}
 */
function convertToolChoice(tc) {
  if (tc == null) return undefined;
  if (typeof tc === "string") {
    if (tc === "auto") return "auto";
    if (tc === "any") return "required";
    if (tc === "none") return "none";
    return tc; // best-effort pass-through
  }
  if (typeof tc === "object") {
    if (tc.type === "auto") return "auto";
    if (tc.type === "any") return "required";
    if (tc.type === "none") return "none";
    if (tc.type === "tool" && tc.name) {
      return { type: "function", function: { name: tc.name } };
    }
  }
  return undefined;
}

/**
 * Convert a list of assistant content blocks into one OpenAI assistant
 * message (with `tool_calls` if any tool_use blocks are present) and push it.
 * @param {Array} blocks
 * @param {Array} outMessages
 */
function convertAssistantBlocks(blocks, outMessages) {
  const textParts = [];
  const toolCalls = [];
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    } else if (block.type === "tool_use") {
      let args;
      try {
        args = JSON.stringify(block.input == null ? {} : block.input);
      } catch {
        args = "{}";
      }
      toolCalls.push({
        id: typeof block.id === "string" ? block.id : "",
        type: "function",
        function: {
          name: typeof block.name === "string" ? block.name : "",
          arguments: args,
        },
      });
    }
    // Unknown assistant block types are ignored (best-effort).
  }
  const textContent = textParts.join("");
  const msg = {
    role: "assistant",
    // OpenAI requires `content` to be a string (or null). Anthropic expects
    // "" when there's no text but there are tool_calls.
    content: textContent.length > 0 ? textContent : "",
  };
  if (toolCalls.length > 0) msg.tool_calls = toolCalls;
  outMessages.push(msg);
}

/**
 * Convert a list of user content blocks into OpenAI messages, preserving
 * block order. Tool_result blocks become individual `{role:"tool",...}`
 * messages; text/image blocks are batched into `{role:"user",...}` messages
 * (flushed whenever a tool_result is encountered).
 * @param {Array} blocks
 * @param {Array} outMessages
 */
function convertUserBlocks(blocks, outMessages) {
  let pendingUserParts = [];
  const flushUser = () => {
    if (pendingUserParts.length === 0) return;
    let content;
    if (pendingUserParts.length === 1 && pendingUserParts[0].type === "text") {
      // Plain string content for max backend compatibility.
      content = pendingUserParts[0].text;
    } else {
      content = pendingUserParts;
    }
    outMessages.push({ role: "user", content });
    pendingUserParts = [];
  };

  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;

    if (block.type === "text" && typeof block.text === "string") {
      pendingUserParts.push({ type: "text", text: block.text });
      continue;
    }

    if (block.type === "image" && block.source && typeof block.source === "object") {
      const src = block.source;
      let url;
      if (src.type === "base64") {
        const mediaType = src.media_type || "image/png";
        const data = typeof src.data === "string" ? src.data : "";
        url = `data:${mediaType};base64,${data}`;
      } else if (src.type === "url") {
        url = typeof src.url === "string" ? src.url : "";
      } else {
        continue; // unknown image source type
      }
      if (url) {
        pendingUserParts.push({ type: "image_url", image_url: { url } });
      }
      continue;
    }

    if (block.type === "tool_result") {
      // Flush any pending user text/image first to preserve ordering.
      flushUser();
      outMessages.push({
        role: "tool",
        tool_call_id:
          typeof block.tool_use_id === "string" ? block.tool_use_id : "",
        content: convertToolResultContent(block.content),
      });
      continue;
    }
    // Unknown user block types are ignored (best-effort).
  }
  flushUser();
}

/**
 * Convert an Anthropic tool_result `content` field into an OpenAI tool
 * message `content` string.
 * Handles: string, array of {type:"text",text} blocks, or arbitrary JSON.
 * @param {string|Array|*} content
 * @returns {string}
 */
function convertToolResultContent(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const text = content
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
    return text;
  }
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}
