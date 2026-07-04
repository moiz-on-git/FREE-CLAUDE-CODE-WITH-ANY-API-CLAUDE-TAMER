// src/setup.js
// Interactive first-run setup wizard for Claude Tamer.
// Pure ES module, zero runtime deps. Node 18+ built-ins only.
//
// ── v2 (multi-key) changes ───────────────────────────────────────────────
//  - API keys are now collected into an ARRAY (`apiKeys: [...]`). After the
//    first key, the user is prompted to add more ("Add another API key? y/N").
//    Loop stops on empty input or "no". Duplicates are rejected with a warn.
//  - The single-string `apiKey` field is STILL WRITTEN (set to apiKeys[0])
//    for backward compat with v1 readers.
//  - Connection test uses the FIRST key. On failure, if more keys are queued,
//    the user is asked "Try next key? (Y/n)" and we rotate through until
//    one works (or all fail).
//  - New fields `lastUsedModel` + `lastUsedDisplayName` are written on first
//    setup (= the chosen model). On re-running setup, they are PRESERVED from
//    the existing config unless the user picks a DIFFERENT model.
//  - Backward compat: when reading an existing v1 config (single `apiKey`,
//    no `apiKeys` array), the in-memory representation is migrated to
//    `apiKeys: [apiKey]` so callers see the v2 shape even without rewriting
//    the file.
//  - Next-steps hint now mentions "you can add more keys later from the
//    launcher menu".
//
// Flow (see CONTRACT-ADDENDUM.md + CONTRACT-v2.md "File: src/setup.js"):
//   1. If `force` is not true AND config.json exists → return it (migrated to
//      v2 shape in-memory), no prompt.
//   2. Clear screen, print banner.
//   3. Print numbered provider list (listProviders()).
//   4. Read provider choice (validate, re-prompt on invalid).
//   5. Lookup provider; print signup URL (skip if needsApiKey === false).
//   6. API KEY ENTRY (skip entirely if needsApiKey === false):
//        a. If existing apiKeys were preserved from old config: show
//           "Currently N keys loaded" + "Add more? (y/N)".
//        b. Otherwise: prompt for first key (non-empty), then loop
//           "Add another API key? (y/N)" → "Paste another API key (or
//           empty to stop)" until user declines or enters empty.
//        c. Duplicates are rejected (warn, don't add).
//   7. Print numbered model list sorted by intelligenceIndex desc.
//   8. Read model choice (validate).
//   9. Ask "Test connection now? (Y/n)" — default Y on empty.
//  10. If yes: POST <baseUrl>/chat/completions with a tiny body, 60s timeout.
//      Uses the FIRST key. On failure with more keys queued, asks "Try next
//      key? (Y/n)" and rotates. Reports which key worked. If all fail, asks
//      "Save config anyway? (Y/n)".
//  11. Build config object (v2 shape: apiKeys array + apiKey back-compat +
//      lastUsedModel/lastUsedDisplayName, preserving createdAt from old
//      file if present).
//  12. Write to <PROJECT_ROOT>/config.json (chmod 0600 on POSIX, best-effort).
//  13. Print success + next-steps hint, return the config object.
//
// Ctrl+C at any prompt → "Setup cancelled." + exit(130).
// Write errors → print message, return null (don't crash).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

import {
  PROVIDERS,
  findProvider,
  findModel,
  listProviders,
  DEFAULT_PROVIDER_ID,
} from "./catalog.js";

// ─── Paths (same resolution as src/config.js) ────────────────────────────
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");
const CONFIG_PATH = path.join(PROJECT_ROOT, "config.json");

// ─── ANSI color helpers ───────────────────────────────────────────────────
const C = {
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
};

const CLEAR_SCREEN = "\x1b[2J\x1b[H";
const TEST_TIMEOUT_MS = 60000;

/**
 * Run the first-run (or forced re-run) interactive setup wizard.
 *
 * Behavior (v2):
 *  - If `force` is not true AND a config.json already exists in PROJECT_ROOT,
 *    the existing config is read, MIGRATED to the v2 multi-key shape
 *    (apiKeys array populated from v1 `apiKey` if missing; lastUsedModel +
 *    lastUsedDisplayName defaulted from `model`/`displayName` if missing),
 *    and returned WITHOUT prompting the user. The file is NOT rewritten on
 *    this path — migration is in-memory only.
 *  - Otherwise the wizard runs: pick provider → (enter one or more API keys,
 *    with optional duplicate rejection + add-more loop) → pick model →
 *    optional connection test (rotates through keys on failure) → save
 *    config.json in v2 shape.
 *  - When overwriting an existing config.json, the original `createdAt`
 *    timestamp is preserved, `updatedAt` is refreshed, and any previously
 *    saved `apiKeys`, `lastUsedModel`, `lastUsedDisplayName` are preserved
 *    too (the user is offered "Add more?" rather than being re-prompted for
 *    a fresh first key; `lastUsedModel`/`lastUsedDisplayName` are only
 *    updated if the user picks a different model than the existing `model`).
 *  - For providers with `needsApiKey === false` (e.g. Ollama), the entire
 *    API key entry section is skipped.
 *
 * @param {{ force?: boolean }} [opts] - Options. `force:true` re-runs the
 *   wizard even if config.json already exists.
 * @returns {Promise<object|null>} The saved (or pre-existing, migrated)
 *   config object, or null on unrecoverable file-write error / user cancel.
 */
export async function runSetup({ force = false } = {}) {
  // Step 1: short-circuit if config already exists and force isn't set.
  // The returned config is migrated to v2 shape in-memory (apiKeys array +
  // lastUsedModel/lastUsedDisplayName defaults) so callers always see the
  // v2 contract — the file itself is NOT rewritten on this path.
  if (!force && fs.existsSync(CONFIG_PATH)) {
    try {
      const existing = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
      if (existing && typeof existing === "object") {
        return migrateConfigShape(existing);
      }
    } catch (err) {
      // Corrupt config — fall through and re-run the wizard.
      console.error(
        C.yellow(
          `Warning: existing config.json is unreadable (${err.message}). Re-running setup.`
        )
      );
    }
  }

  // Preserve fields from any existing config so re-running setup doesn't
  // blow them away: createdAt (timestamp), apiKeys (multi-key pool),
  // lastUsedModel/lastUsedDisplayName (server-side runtime state), and
  // model/displayName (so we can tell if the user picked a different model).
  let preservedCreatedAt = null;
  let preservedApiKeys = null;
  let preservedLastUsedModel = null;
  let preservedLastUsedDisplayName = null;
  let preservedModel = null;
  let preservedDisplayName = null;
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      const old = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
      if (old && typeof old === "object") {
        if (typeof old.createdAt === "string") {
          preservedCreatedAt = old.createdAt;
        }
        if (Array.isArray(old.apiKeys)) {
          preservedApiKeys = old.apiKeys.filter(
            (k) => typeof k === "string" && k.length > 0
          );
        } else if (typeof old.apiKey === "string" && old.apiKey) {
          // v1 → v2: synthesize a single-element array.
          preservedApiKeys = [old.apiKey];
        }
        if (typeof old.lastUsedModel === "string") {
          preservedLastUsedModel = old.lastUsedModel;
        }
        if (typeof old.lastUsedDisplayName === "string") {
          preservedLastUsedDisplayName = old.lastUsedDisplayName;
        }
        if (typeof old.model === "string") preservedModel = old.model;
        if (typeof old.displayName === "string") {
          preservedDisplayName = old.displayName;
        }
      }
    } catch {
      // ignore — fall back to fresh values below
    }
  }

  // SIGINT handler (attached per-interface to avoid leaking global handlers).
  // Prints a clean message and exits 130 (standard CLI code for SIGINT).
  const onSigint = () => {
    output.write("\n");
    console.error(C.yellow("Setup cancelled."));
    process.exit(130);
  };

  const rl = readline.createInterface({ input, output });
  rl.on("SIGINT", onSigint);

  try {
    // Step 2: clear screen + banner.
    output.write(CLEAR_SCREEN);
    printBanner();

    // Steps 3-5: pick provider.
    const providers = listProviders();
    if (!providers || providers.length === 0) {
      console.error(
        C.red("Internal error: catalog returned no providers. Cannot continue.")
      );
      return null;
    }
    const providerIdx = await promptMenu(
      rl,
      "Pick a provider:",
      providers.map((p) => ({ label: `${p.name} — ${p.description}` }))
    );
    const providerMeta = providers[providerIdx];
    const provider = findProvider(providerMeta.id);
    if (!provider) {
      console.error(
        C.red(
          `Internal error: provider "${providerMeta.id}" not found in catalog.`
        )
      );
      return null;
    }

    // Steps 6-7: API KEY ENTRY (skip entirely for providers that don't
    // need one, e.g. Ollama).
    //   - If we preserved existing apiKeys from a prior config, show
    //     "Currently N keys loaded" and offer "Add more? (y/N)".
    //   - Otherwise prompt for the first key (non-empty), then loop
    //     "Add another API key? (y/N)" → "Paste another API key (or empty
    //     to stop)" until the user declines or enters an empty line.
    //   - Duplicates are rejected with a warning (not added).
    let apiKeys = [];
    if (provider.needsApiKey !== false) {
      if (provider.signupUrl) {
        console.log(C.cyan(`Sign up for an API key at: ${provider.signupUrl}`));
      }
      apiKeys = Array.isArray(preservedApiKeys) ? [...preservedApiKeys] : [];
      if (apiKeys.length > 0) {
        console.log(
          C.dim(
            `Currently ${apiKeys.length} key${
              apiKeys.length === 1 ? "" : "s"
            } loaded.`
          )
        );
        const addMore = await promptYesNo(
          rl,
          C.cyan("Add more? (y/N): "),
          false
        );
        if (addMore) {
          await promptForMoreKeys(rl, apiKeys);
        }
      } else {
        const firstKey = await promptNonEmpty(
          rl,
          C.cyan("Paste your API key: "),
          "API key cannot be empty. Try again:"
        );
        apiKeys.push(firstKey);
        const addAnother = await promptYesNo(
          rl,
          C.cyan("Add another API key? (y/N): "),
          false
        );
        if (addAnother) {
          await promptForMoreKeys(rl, apiKeys);
        }
      }
    } else {
      console.log(C.dim(`No API key required for ${provider.name}.`));
    }

    // Steps 8-9: pick model (sorted by intelligenceIndex desc).
    const models = Array.isArray(provider.models) ? provider.models : [];
    if (models.length === 0) {
      console.error(
        C.red(
          `Internal error: provider "${provider.id}" has no models in catalog.`
        )
      );
      return null;
    }
    const sortedModels = [...models].sort(
      (a, b) => (b.intelligenceIndex ?? 0) - (a.intelligenceIndex ?? 0)
    );
    const modelIdx = await promptMenu(
      rl,
      "Pick a model:",
      sortedModels.map((m) => ({
        label: `[${m.intelligenceIndex ?? "?"}] ${m.displayName} — ${
          m.notes || ""
        } (tools ${m.supportsTools ? "✓" : "✗"})`,
      }))
    );
    const model = sortedModels[modelIdx];

    // Step 10-11: optional connection test.
    // Uses the FIRST key. On failure with more keys queued, asks
    // "Try next key? (Y/n)" (default Y) and rotates through until one
    // works or all keys are exhausted. Reports which key worked.
    const wantTest = await promptYesNo(
      rl,
      C.cyan("Test connection now? (Y/n): "),
      true
    );
    let saveConfig = true;
    if (wantTest) {
      // For providers that don't need an API key (Ollama), still allow the
      // test with an empty key — testConnection handles that case.
      const keysToTest =
        apiKeys.length > 0 ? apiKeys : [""];
      let testOk = false;
      let workedKeyIdx = -1;
      for (let i = 0; i < keysToTest.length; i++) {
        if (i > 0) {
          const tryNext = await promptYesNo(
            rl,
            C.cyan("Try next key? (Y/n): "),
            true
          );
          if (!tryNext) break;
        }
        if (keysToTest.length > 1) {
          console.log(
            C.dim(`Testing key #${i + 1} of ${keysToTest.length}...`)
          );
        }
        testOk = await testConnection(provider, model, keysToTest[i]);
        if (testOk) {
          workedKeyIdx = i;
          break;
        }
      }
      if (testOk) {
        if (keysToTest.length > 1 && workedKeyIdx >= 0) {
          console.log(C.green(`✓ Key #${workedKeyIdx + 1} worked.`));
        }
      } else {
        saveConfig = await promptYesNo(
          rl,
          C.yellow("Save config anyway? (Y/n): "),
          true
        );
      }
    }

    if (!saveConfig) {
      console.log(C.yellow("Setup cancelled — no config saved."));
      return null;
    }

    // Step 12: build config object (v2 shape).
    //  - apiKeys: array of all entered keys (empty for providers that
    //    don't need one).
    //  - apiKey: apiKeys[0] (or "") — kept for backward compat with v1
    //    readers that only know the single-key field.
    //  - lastUsedModel / lastUsedDisplayName: PRESERVED from existing
    //    config unless the user explicitly picked a different model than
    //    the previously-saved `model` field. On first setup (= the chosen
    //    model) the contract requires them to equal model / displayName.
    const now = new Date().toISOString();
    const userPickedDifferentModel =
      typeof preservedModel === "string" &&
      preservedModel.length > 0 &&
      model.id !== preservedModel;
    const lastUsedModel = userPickedDifferentModel
      ? model.id
      : preservedLastUsedModel || model.id;
    const lastUsedDisplayName = userPickedDifferentModel
      ? model.displayName
      : preservedLastUsedDisplayName || model.displayName;
    const cfg = {
      provider: provider.id,
      apiKeys: apiKeys,
      apiKey: apiKeys[0] || "",
      model: model.id,
      displayName: model.displayName,
      providerName: provider.name,
      lastUsedModel: lastUsedModel,
      lastUsedDisplayName: lastUsedDisplayName,
      createdAt: preservedCreatedAt || now,
      updatedAt: now,
    };

    // Step 13: write to disk.
    try {
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf8");
      if (process.platform !== "win32") {
        try {
          fs.chmodSync(CONFIG_PATH, 0o600);
        } catch {
          // best-effort — ignore chmod failures
        }
      }
    } catch (writeErr) {
      console.error(
        C.red(`Failed to write config.json: ${writeErr.message}`)
      );
      return null;
    }

    // Step 14: success message + next-steps hint (v2: mentions multi-key).
    console.log(C.green("✓ Saved to config.json"));
    console.log(
      C.dim(
        "Next steps: run ./run.sh (or run.bat) to start Claude Tamer and launch Claude Code."
      )
    );
    if (apiKeys.length > 0) {
      console.log(
        C.dim(
          `💡 You have ${apiKeys.length} API key${
            apiKeys.length === 1 ? "" : "s"
          } loaded. You can add more API keys later from the launcher menu.`
        )
      );
    } else {
      console.log(
        C.dim(
          "💡 You can add more API keys later from the launcher menu."
        )
      );
    }

    return cfg;
  } catch (err) {
    // readline closed unexpectedly (EOF / Ctrl+D / pipe broken) — treat as
    // cancellation rather than letting an unhandled rejection crash the user.
    console.error(C.yellow("\nSetup cancelled."));
    try {
      process.exit(130);
    } catch {
      return null;
    }
  } finally {
    rl.off("SIGINT", onSigint);
    try {
      rl.close();
    } catch {
      // ignore — already closed
    }
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────

/**
 * Migrate a parsed config object to the v2 multi-key shape, IN MEMORY.
 * Mutates and returns `cfg`. Used by the short-circuit path (force:false +
 * existing config.json) so callers always see the v2 contract even when
 * the file on disk is still in v1 shape. Does NOT write to disk.
 *
 * Rules:
 *  - If `apiKeys` is missing/not an array → derive from `apiKey` (v1 single
 *    string). If `apiKey` is also missing/empty, `apiKeys` becomes `[]`.
 *  - If `apiKeys` exists but contains non-strings/empties, they're filtered.
 *  - If `apiKey` is missing/empty but `apiKeys[0]` exists, set
 *    `apiKey = apiKeys[0]` for v1 backward-compat readers.
 *  - If `lastUsedModel` is missing, default to `model`.
 *  - If `lastUsedDisplayName` is missing, default to `displayName`.
 *  - `provider`, `model`, `displayName`, `providerName`, `createdAt`,
 *    `updatedAt` are preserved as-is.
 *
 * @param {object} cfg - Parsed config.json contents.
 * @returns {object} The same `cfg` reference, now v2-shaped.
 */
function migrateConfigShape(cfg) {
  if (!cfg || typeof cfg !== "object") return cfg;
  // apiKeys array.
  if (!Array.isArray(cfg.apiKeys)) {
    cfg.apiKeys =
      typeof cfg.apiKey === "string" && cfg.apiKey.length > 0
        ? [cfg.apiKey]
        : [];
  } else {
    cfg.apiKeys = cfg.apiKeys.filter(
      (k) => typeof k === "string" && k.length > 0
    );
  }
  // apiKey back-compat: always reflect the first key.
  if (typeof cfg.apiKey !== "string" || cfg.apiKey.length === 0) {
    cfg.apiKey = cfg.apiKeys[0] || "";
  }
  // lastUsedModel / lastUsedDisplayName.
  if (typeof cfg.lastUsedModel !== "string" || cfg.lastUsedModel.length === 0) {
    cfg.lastUsedModel = typeof cfg.model === "string" ? cfg.model : "";
  }
  if (
    typeof cfg.lastUsedDisplayName !== "string" ||
    cfg.lastUsedDisplayName.length === 0
  ) {
    cfg.lastUsedDisplayName =
      typeof cfg.displayName === "string" ? cfg.displayName : "";
  }
  return cfg;
}

/**
 * Loop prompting for additional API keys. Appends to `keys` in place.
 * Stops on empty input. Rejects duplicates (warns, doesn't add).
 *
 * @param {import('node:readline/promises').Interface} rl
 * @param {string[]} keys - Mutated in place; new keys are appended.
 * @returns {Promise<void>}
 */
async function promptForMoreKeys(rl, keys) {
  while (true) {
    const raw = await rl.question(
      C.cyan("Paste another API key (or empty to stop): ")
    );
    const v = (raw || "").trim();
    if (v === "") return; // empty → stop the loop
    if (keys.includes(v)) {
      console.log(C.yellow("That key is already in the list."));
      continue;
    }
    keys.push(v);
  }
}

function printBanner() {
  const lines = [
    "╔══════════════════════════════════════════════╗",
    "║   Claude Tamer — First-time setup             ║",
    "║   Tame any LLM to power Claude Code           ║",
    "╚══════════════════════════════════════════════╝",
  ];
  for (const l of lines) console.log(C.cyan(l));
  console.log();
}

/**
 * Prompt the user with a numbered menu and return the chosen 0-based index.
 * Re-prompts on empty input or out-of-range/non-numeric values.
 *
 * @param {import('node:readline/promises').Interface} rl
 * @param {string} header - Printed once before the menu.
 * @param {{ label: string }[]} items
 * @returns {Promise<number>}
 */
async function promptMenu(rl, header, items) {
  console.log();
  console.log(header);
  items.forEach((it, i) => {
    console.log(`  ${i + 1}) ${it.label}`);
  });
  const basePrompt = `Enter a number 1-${items.length}: `;
  let prompt = basePrompt;
  while (true) {
    const raw = await rl.question(C.cyan(prompt));
    const v = (raw || "").trim();
    if (v === "") {
      prompt = C.yellow(`Empty input. ${basePrompt}`);
      continue;
    }
    const n = Number(v);
    if (
      !Number.isFinite(n) ||
      !Number.isInteger(n) ||
      n < 1 ||
      n > items.length
    ) {
      prompt = C.yellow(`Invalid choice. ${basePrompt}`);
      continue;
    }
    return n - 1;
  }
}

/**
 * Prompt for a non-empty line. Re-prompts with `errMsg` (yellow) when empty.
 *
 * @param {import('node:readline/promises').Interface} rl
 * @param {string} prompt
 * @param {string} errMsg
 * @returns {Promise<string>}
 */
async function promptNonEmpty(rl, prompt, errMsg) {
  let p = prompt;
  while (true) {
    const raw = await rl.question(p);
    const v = (raw || "").trim();
    if (v) return v;
    p = C.yellow(errMsg);
  }
}

/**
 * Yes/no prompt. On empty input, returns `defaultYes`.
 *
 * @param {import('node:readline/promises').Interface} rl
 * @param {string} prompt
 * @param {boolean} defaultYes
 * @returns {Promise<boolean>}
 */
async function promptYesNo(rl, prompt, defaultYes) {
  const raw = await rl.question(prompt);
  const v = (raw || "").trim().toLowerCase();
  if (v === "") return defaultYes;
  return v === "y" || v === "yes";
}

/**
 * Send a tiny test request to the provider's chat-completions endpoint.
 * Returns true on HTTP 2xx, false on any other status or transport error.
 * 60s timeout via AbortController (NIM reasoning models can be slow).
 *
 * @param {object} provider - Provider object from catalog.
 * @param {object} model - Model object from catalog.
 * @param {string} apiKey - API key (may be empty for providers with
 *   needsApiKey === false).
 * @returns {Promise<boolean>}
 */
async function testConnection(provider, model, apiKey) {
  const url = `${provider.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  // Use a more generous payload — matches the official NIM reference code:
  //   - "Say hi" (clear, short prompt that any model can answer)
  //   - max_tokens: 16 (some models reject max_tokens:1)
  //   - temperature: 0 (deterministic, faster)
  //   - top_p: 0.1 (very focused sampling)
  // Some NIM reasoning models (Kimi K2.6, DeepSeek R1) take 10-20s to
  // produce first token even for trivial prompts, so the timeout is 60s.
  const body = {
    model: model.id,
    messages: [{ role: "user", content: "Say hi in one word." }],
    max_tokens: 16,
    temperature: 0,
    top_p: 0.1,
    stream: false,
  };
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (provider.needsApiKey !== false) {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS);
  const start = Date.now();

  try {
    const resp = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const elapsed = ((Date.now() - start) / 1000).toFixed(1);

    if (resp.ok) {
      console.log(C.green(`✓ OK — got response in ${elapsed}s`));
      return true;
    }

    // Non-2xx: try to extract a short error message from the body.
    let msg = `HTTP ${resp.status}`;
    try {
      const j = await resp.json();
      if (j && j.error) {
        msg +=
          " — " +
          (typeof j.error === "string"
            ? j.error
            : j.error.message || JSON.stringify(j.error));
      }
    } catch {
      // ignore JSON parse errors
    }
    console.log(C.red(`✗ Failed: ${msg}`));
    return false;
  } catch (err) {
    const elapsed = ((Date.now() - start) / 1000).toFixed(1);
    let msg = err && err.message ? err.message : String(err);
    if (err && err.name === "AbortError") {
      msg = `timed out after ${elapsed}s`;
    }
    console.log(C.red(`✗ Failed: ${msg}`));
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export default { runSetup };
