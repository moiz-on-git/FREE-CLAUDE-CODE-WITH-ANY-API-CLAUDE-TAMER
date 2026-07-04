// test/test.js
// ---------------------------------------------------------------------------
// Pure-Node test suite for the NIM <-> Claude bridge.
//
// Run via:  node test/test.js    (or `npm test`)
//
// Zero dependencies. Uses only Node 18+ built-ins:
//   - node:assert         for assertions
//   - node:readline       (not used; kept out)
//   - fetch               for the optional live test
//   - ReadableStream      for the streaming test
//
// Tests 1-8 are pure unit tests of translator.js + streaming.js — they
// make NO network calls and do NOT need a NIM API key.
//
// Test 9 (live) is conditional: it only runs if BOTH (a) NIM_API_KEY is
// set AND (b) http://127.0.0.1:8082/health responds with status:ok. If
// the server isn't reachable, the live test is SKIPPED (not failed).
// ---------------------------------------------------------------------------

import assert from "node:assert";
import { Readable } from "node:stream";

import {
  anthropicToOpenAI,
  openAIToAnthropic,
  OPENAI_MAX_TOKENS_FALLBACK,
} from "../src/translator.js";
import { streamAnthropicFromOpenAI } from "../src/streaming.js";

let pass = 0;
let fail = 0;
const failures = [];

/**
 * Run a single named test. Catches thrown errors so the suite keeps going.
 * @param {string} name
 * @param {() => void | Promise<void>} fn
 */
async function test(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`TEST ${pass + fail}: ${name}  PASS`);
  } catch (err) {
    fail += 1;
    failures.push({ name, err });
    console.log(`TEST ${pass + fail}: ${name}  FAIL`);
    console.log("        " + (err && err.stack ? err.stack.split("\n").join("\n        ") : String(err)));
  }
}

const eq = assert.strictEqual;
const deepEq = assert.deepStrictEqual;
const ok = assert.ok;

// ---------------------------------------------------------------------------
// TEST 1: anthropicToOpenAI basic shape
// ---------------------------------------------------------------------------
await test("anthropicToOpenAI basic shape", () => {
  const out = anthropicToOpenAI({
    model: "claude-3-5-sonnet-20241022",
    max_tokens: 100,
    messages: [{ role: "user", content: "hello" }],
  });
  eq(out.url, "/chat/completions", `url should be /chat/completions, got ${out.url}`);
  ok(Array.isArray(out.body.messages), "body.messages should be an array");
  const userMsg = out.body.messages.find(
    (m) => m.role === "user" && m.content === "hello"
  );
  ok(userMsg, "body.messages should contain the user message 'hello'");
});

// ---------------------------------------------------------------------------
// TEST 2: anthropicToOpenAI with tools
// ---------------------------------------------------------------------------
await test("anthropicToOpenAI with tools", () => {
  const inputSchema = {
    type: "object",
    properties: { city: { type: "string" } },
    required: ["city"],
  };
  const out = anthropicToOpenAI({
    model: "claude-3-5-sonnet-20241022",
    max_tokens: 100,
    messages: [{ role: "user", content: "what's the weather?" }],
    tools: [
      { name: "get_weather", description: "Get weather", input_schema: inputSchema },
    ],
  });
  ok(Array.isArray(out.body.tools), "body.tools should be an array");
  eq(out.body.tools.length, 1);
  eq(out.body.tools[0].type, "function");
  deepEq(out.body.tools[0].function.parameters, inputSchema,
    "tools[0].function.parameters should equal the input_schema");
});

// ---------------------------------------------------------------------------
// TEST 3: anthropicToOpenAI with image content block
// ---------------------------------------------------------------------------
await test("anthropicToOpenAI with image content block", () => {
  const out = anthropicToOpenAI({
    model: "claude-3-5-sonnet-20241022",
    max_tokens: 100,
    messages: [
      { role: "user", content: "hi there" },
      {
        role: "user",
        content: [
          { type: "text", text: "what's in this image?" },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
            },
          },
        ],
      },
    ],
  });
  // messages[1] is the second user turn; its content should be an array
  // [text, image_url] because the translator keeps multi-block turns as arrays.
  const secondUser = out.body.messages.find(
    (m, i) => i >= 1 && m.role === "user" && Array.isArray(m.content)
  );
  ok(secondUser, "expected a user message with array content (the image turn)");
  const imgBlock = secondUser.content.find((b) => b.type === "image_url");
  ok(imgBlock, "image content block should be present as type 'image_url'");
  ok(
    typeof imgBlock.image_url === "object" &&
      typeof imgBlock.image_url.url === "string" &&
      imgBlock.image_url.url.startsWith("data:image/png;base64,"),
    "image_url.url should be a data URL"
  );
});

// ---------------------------------------------------------------------------
// TEST 4: anthropicToOpenAI with tool_use + tool_result round trip
// ---------------------------------------------------------------------------
await test("anthropicToOpenAI with tool_use + tool_result round trip", () => {
  const out = anthropicToOpenAI({
    model: "claude-3-5-sonnet-20241022",
    max_tokens: 100,
    messages: [
      { role: "user", content: "get weather for SF" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_abc", name: "get_weather", input: { city: "SF" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_abc", content: "sunny" },
        ],
      },
    ],
  });
  // Assistant turn → { role:"assistant", content:"", tool_calls:[...] }
  const assistantMsg = out.body.messages.find((m) => m.role === "assistant");
  ok(assistantMsg, "should have an assistant message");
  ok(Array.isArray(assistantMsg.tool_calls) && assistantMsg.tool_calls.length === 1,
    "assistant message should have tool_calls array with one entry");
  eq(assistantMsg.tool_calls[0].id, "toolu_abc");
  eq(assistantMsg.tool_calls[0].type, "function");
  eq(assistantMsg.tool_calls[0].function.name, "get_weather");
  // The tool_result → { role:"tool", tool_call_id, content }
  const toolMsg = out.body.messages.find((m) => m.role === "tool");
  ok(toolMsg, "should have a 'tool' role message from the tool_result block");
  eq(toolMsg.tool_call_id, "toolu_abc");
  eq(toolMsg.content, "sunny");
});

// ---------------------------------------------------------------------------
// TEST 5: openAIToAnthropic with text only
// ---------------------------------------------------------------------------
await test("openAIToAnthropic with text only", () => {
  const out = openAIToAnthropic(
    {
      choices: [
        { message: { role: "assistant", content: "hello there" }, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 3 },
    },
    { model: "claude-3-5-sonnet-20241022", requestId: "msg_test_5" }
  );
  ok(Array.isArray(out.content) && out.content.length >= 1, "content should be a non-empty array");
  eq(out.content[0].type, "text");
  eq(out.content[0].text, "hello there");
  eq(out.stop_reason, "end_turn");
  ok(typeof out.usage.output_tokens === "number", "usage.output_tokens should be a number");
  eq(out.usage.output_tokens, 3);
});

// ---------------------------------------------------------------------------
// TEST 6: openAIToAnthropic with tool_calls
// ---------------------------------------------------------------------------
await test("openAIToAnthropic with tool_calls", () => {
  const out = openAIToAnthropic(
    {
      choices: [
        {
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "get_weather", arguments: JSON.stringify({ city: "SF" }) },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 10 },
    },
    { model: "claude-3-5-sonnet-20241022", requestId: "msg_test_6" }
  );
  ok(Array.isArray(out.content) && out.content.length >= 1, "content should be a non-empty array");
  eq(out.content[0].type, "tool_use");
  eq(out.content[0].id, "call_1");
  eq(out.content[0].name, "get_weather");
  ok(out.content[0].input && typeof out.content[0].input === "object",
    "input should be a parsed object");
  deepEq(out.content[0].input, { city: "SF" });
  eq(out.stop_reason, "tool_use");
});

// ---------------------------------------------------------------------------
// TEST 7: openAIToAnthropic with finish_reason:"length"
// ---------------------------------------------------------------------------
await test("openAIToAnthropic finish_reason:length → stop_reason:max_tokens", () => {
  const out = openAIToAnthropic(
    {
      choices: [
        { message: { role: "assistant", content: "truncated..." }, finish_reason: "length" },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 100 },
    },
    { model: "claude-3-5-sonnet-20241022", requestId: "msg_test_7" }
  );
  eq(out.stop_reason, "max_tokens");
});

// ---------------------------------------------------------------------------
// TEST 8: Streaming — feed canned OpenAI SSE bytes through
//         streamAnthropicFromOpenAI and assert the Anthropic SSE sequence.
// ---------------------------------------------------------------------------
await test("streaming: OpenAI SSE → Anthropic SSE", async () => {
  const encoder = new TextEncoder();
  const chunks = [
    // First chunk: role only.
    { choices: [{ delta: { role: "assistant" } }] },
    // Text delta.
    { choices: [{ delta: { content: "hello" } }] },
    // Final text delta + finish_reason + usage.
    {
      choices: [{ delta: { content: " world" }, finish_reason: "stop" }],
      usage: { completion_tokens: 2 },
    },
  ];
  const sseText =
    chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") +
    "data: [DONE]\n\n";
  const sseBytes = encoder.encode(sseText);

  // Build a web ReadableStream that emits the canned bytes once.
  const rs = new ReadableStream({
    start(controller) {
      controller.enqueue(sseBytes);
      controller.close();
    },
  });
  const fakeResponse = { body: rs };

  const stream = streamAnthropicFromOpenAI(fakeResponse, {
    model: "claude-3-5-sonnet-20241022",
    requestId: "msg_test_8",
  });

  // Collect all emitted chunks into a single Buffer.
  ok(typeof stream[Symbol.asyncIterator] === "function" || typeof stream.on === "function",
    "stream should be a Node Readable / async iterable");
  const parts = [];
  for await (const chunk of stream) {
    parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf-8"));
  }
  const text = Buffer.concat(parts).toString("utf-8");

  ok(text.includes("event: message_start"),
    `output should contain 'event: message_start'\n--- output ---\n${text}`);
  ok(text.includes("event: content_block_delta"),
    `output should contain 'event: content_block_delta'\n--- output ---\n${text}`);
  ok(text.includes("event: message_delta"),
    `output should contain 'event: message_delta'\n--- output ---\n${text}`);
  ok(text.includes("event: message_stop"),
    `output should contain 'event: message_stop'\n--- output ---\n${text}`);
  ok(text.includes("data: [DONE]"),
    `output should contain 'data: [DONE]'\n--- output ---\n${text}`);
});

// ---------------------------------------------------------------------------
// TEST 9 (conditional): live test against a running bridge.
// ---------------------------------------------------------------------------
await test("live: /v1/messages tiny request", async () => {
  if (!process.env.NIM_API_KEY) {
    console.log("        SKIP live test (NIM_API_KEY not set)");
    return;
  }
  // Health-check the local bridge.
  let healthOk = false;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1500);
    const r = await fetch("http://127.0.0.1:8082/health", { signal: ctrl.signal });
    clearTimeout(timer);
    if (r.ok) {
      const j = await r.json().catch(() => ({}));
      healthOk = j && j.status === "ok";
    }
  } catch {
    healthOk = false;
  }
  if (!healthOk) {
    console.log("        SKIP live test (server not running at http://127.0.0.1:8082)");
    return;
  }

  const res = await fetch("http://127.0.0.1:8082/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "claude-3-5-sonnet-20241022",
      max_tokens: 50,
      messages: [{ role: "user", content: "Say the single word: hello" }],
    }),
  });
  ok(res.ok, `expected 200 from /v1/messages, got ${res.status} ${res.statusText}`);
  const json = await res.json();
  ok(
    json && Array.isArray(json.content) && json.content.length > 0,
    "response should have a non-empty content array"
  );
  ok(
    typeof json.content[0].text === "string" && json.content[0].text.length > 0,
    "content[0].text should be a non-empty string"
  );
  console.log(`        server replied: ${JSON.stringify(json.content[0].text.slice(0, 80))}`);
});

// ---------------------------------------------------------------------------
// Final report
// ---------------------------------------------------------------------------
console.log("");
console.log(`--- Summary: ${pass} passed, ${fail} failed ---`);
if (fail > 0) {
  console.log("Failures:");
  for (const f of failures) {
    console.log(`  - ${f.name}: ${f.err && f.err.message ? f.err.message : String(f.err)}`);
  }
  process.exit(1);
}
