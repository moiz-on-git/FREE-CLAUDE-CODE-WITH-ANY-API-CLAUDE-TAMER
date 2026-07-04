# Module Contract — nim-claude-bridge

All modules are ES modules (`.js` with `"type": "module"` in package.json).
Node.js 18+ required (uses built-in `fetch`, `ReadableStream`, `TextEncoder`).

## src/config.js (already implemented)
Exports:
- `settings` — singleton Settings instance
- `Settings` — class
- `log(level, msg, extra)` — logger; levels: DEBUG/INFO/WARNING/ERROR
- `settings.resolveModel(anthropicModelName)` → NIM model id
- `settings.checkRequired()` → null or error string

## src/translator.js — to be implemented by Subagent A

Must export:
- `anthropicToOpenAI(anthropicBody)` → `{ url, body, headers }` where:
  - `url` is the NIM chat completions path (just `/chat/completions`,
    server prepends base URL).
  - `body` is the OpenAI chat completions request body (JSON-serializable).
  - `headers` may be undefined; the server adds auth.
- `openAIToAnthropic(openaiJson, { model, requestId })` → Anthropic
  `/v1/messages` non-streaming response object (JSON).
- `OPENAI_MAX_TOKENS_FALLBACK` (number) — used when anthropic `max_tokens`
  is missing.

Conversion rules:
- Anthropic `system` can be a string OR array of `{type:"text", text}` blocks.
  Collapse to a single OpenAI `system` message.
- Anthropic `messages[*].content` can be a string OR an array of blocks:
  - `{type:"text", text}` → `{type:"text", text}`
  - `{type:"image", source:{type:"base64", media_type, data}}` →
    `{type:"image_url", image_url:{url:"data:<media_type>;base64,<data>"}}`
  - `{type:"tool_use", id, name, input}` (assistant) →
    `{role:"assistant", content:""}` PLUS the tool_call encoded as
    `{id, type:"function", function:{name, arguments: JSON.stringify(input)}}`
    inside `tool_calls`.
  - `{type:"tool_result", tool_use_id, content}` (user) →
    `{role:"tool", tool_call_id: tool_use_id, content: ...}`.
    `content` may be a string or an array of `{type:"text",text}` blocks.
- Anthropic `tools[*]` → OpenAI `tools[*]` of shape
  `{type:"function", function:{name, description, parameters}}`.
  Anthropic `input_schema` becomes `parameters`.
- Anthropic `tool_choice` → OpenAI `tool_choice` (handle `auto`, `any`,
  `{type:"tool",name}` → `{type:"function",function:{name}}`).
- `max_tokens` is required by Anthropic; pass it through as `max_tokens`.
  Many NIM models reject values > their context — leave it as-is (Claude
  Code usually picks reasonable values).
- `temperature`, `top_p` pass through. Anthropic `top_k` has no OpenAI
  equivalent — drop it.
- `stream` pass through unchanged.
- Anthropic `stop_sequences` → OpenAI `stop`.

For `openAIToAnthropic`:
- Build Anthropic response with shape:
  ```
  {
    id, type:"message", role:"assistant",
    model: <original anthropic model name>, // not the NIM id
    content: [ {type:"text", text:"..."}, {type:"tool_use", id, name, input}... ],
    stop_reason: "end_turn" | "tool_use" | "max_tokens" | "stop_sequence",
    stop_sequence: null | string,
    usage: { input_tokens, output_tokens }
  }
  ```
- Map OpenAI `finish_reason`:
  - `stop` → if any tool_calls in message: `tool_use`, else `end_turn`
  - `length` → `max_tokens`
  - `tool_calls` → `tool_use`
  - `function_call` → `tool_use`
  - `content_filter` → `end_turn`
- Parse `choices[0].message.content` (string) into one text block.
  If content is null/empty but tool_calls exist, omit the text block.
- Each tool_call → `{type:"tool_use", id, name, input: <parsed JSON>}`.
  If `arguments` is not valid JSON, fall back to `input: arguments-as-string`.
- Usage: OpenAI `usage.prompt_tokens` → `input_tokens`,
  `usage.completion_tokens` → `output_tokens`. If usage missing, default 0.

## src/streaming.js — to be implemented by Subagent B

Must export:
- `streamAnthropicFromOpenAI(openaiResponse, { model, requestId })` —
  returns a Node.js `Readable` stream (or async generator) of SSE-formatted
  bytes (`data: {...}\n\n` lines, terminated by `data: [DONE]\n\n`).

Required Anthropic SSE events (in this order):
1. `event: message_start\ndata: {"type":"message_start","message":{...}}`
2. (per content block index that appears) `event: content_block_start\ndata:{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`
3. `event: ping\ndata:{"type":"ping"}`
4. For each OpenAI chunk delta:
   - text delta → `event: content_block_delta\ndata:{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"..."}}`
   - tool_call delta (first chunk for a tool call) → emit
     `content_block_start` (index N, type "tool_use", id, name, input:""),
     then `content_block_delta` with `input_json_delta` containing the
     JSON-string fragment.
5. When a content block closes → `event: content_block_stop\ndata:{"type":"content_block_stop","index":N}`
6. At end (when OpenAI stream finishes):
   - `event: message_delta\ndata:{"type":"message_delta","delta":{"stop_reason":"...","stop_sequence":null},"usage":{"output_tokens":N}}`
7. `event: message_stop\ndata:{"type":"message_stop"}`
8. `data: [DONE]\n\n`

The OpenAI stream sends `data: {...}\n\n` lines too. Parse incrementally
with a TextDecoder. Each chunk JSON has `choices[0].delta`:
- `{role:"assistant"}` — first chunk, no content; ignore.
- `{content:"..."}` — text delta.
- `{tool_calls:[{index, id, function:{name, arguments}}]}` — tool call
  delta. `index` identifies the tool call slot; `arguments` arrives in
  fragments. Accumulate arguments per index, emit `input_json_delta` events
  with each fragment.
- `finish_reason` — when present (non-null), close all open content blocks,
  then emit message_delta + message_stop + [DONE].

Map OpenAI `finish_reason` to Anthropic `stop_reason` exactly as in
`openAIToAnthropic`.

Track `output_tokens` from `usage` if present in the final chunk; otherwise
estimate (0 or count chars / 4).

## src/nim_client.js — to be implemented by Subagent C

Must export:
- `callNim(pathSuffix, body, { stream })` — returns a `fetch` Response
  object. The caller decides how to consume (json or stream). Adds auth
  header `Authorization: Bearer <key>`, sets `Content-Type: application/json`,
  applies `settings.requestTimeout` via AbortController.

## src/server.js — to be implemented by Subagent C

- Pure Node `http.createServer` (no express). Zero deps.
- Routes:
  - `POST /v1/messages` — main Anthropic endpoint.
    - Read JSON body.
    - Translate via `anthropicToOpenAI`.
    - If `body.stream === true`:
      - Call NIM with `stream: true`.
      - Pipe through `streamAnthropicFromOpenAI`.
      - Set headers: `Content-Type: text/event-stream`,
        `Cache-Control: no-cache`, `Connection: keep-alive`.
    - Else:
      - Call NIM, await JSON.
      - Translate via `openAIToAnthropic`.
      - Respond with JSON + `Content-Type: application/json`.
  - `GET /v1/models` — return a small Anthropic-ish list (Claude Code may
    probe this). Just echo the model_map keys with synthetic ids.
  - `GET /health` — `{status:"ok", nimBaseUrl, defaultModel}`.
  - `OPTIONS *` — CORS preflight (allow all).
- Add CORS headers to every response.
- Validate NIM_API_KEY at startup; refuse to start if missing.
- On NIM error (non-2xx), return Anthropic-style error JSON:
  ```
  {
    type:"error",
    error: { type:"api_error", message: "<details>" }
  }
  ```
  with appropriate HTTP status (4xx passthrough, 5xx → 502).

## Test contract (test/test.js)
- Spins up the server on a random port with mock NIM (no real key needed)
  OR skips live tests if NIM_API_KEY is missing.
- Tests:
  1. `anthropicToOpenAI` shape (pure function, no network).
  2. `openAIToAnthropic` shape with text + tool_calls.
  3. If NIM_API_KEY present: send a tiny non-stream request, expect 200 and
     a well-formed Anthropic response.
  4. If NIM_API_KEY present: send a tiny stream request, expect SSE events.
