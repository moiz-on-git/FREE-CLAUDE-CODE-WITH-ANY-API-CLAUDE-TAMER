// src/startup_menu.js
//
// Interactive per-startup menu for Claude Tamer.
// Pure ES module, zero runtime deps. Node 18+ built-ins only.
//
// Purpose:
//   On every launcher start, show a menu letting the user:
//     1) Start with the last-used model (default — just press Enter)
//     2) Change model (lists the current provider's catalog models)
//     3) Add another API key
//     4) Re-run full setup
//     5) Exit
//   Choices 2/3/4 loop back to the menu after persisting changes.
//   Choice 1 returns the (possibly already-modified) config to the launcher.
//   Choice 5 returns null to signal the launcher to abort.
//
// See CONTRACT-v2.md "File: src/startup_menu.js — Subagent K (NEW)".
//
// Design notes:
//   - Path resolution matches src/config.js: PROJECT_ROOT = parent of src/.
//   - Uses readline/promises (Node 18+) for interactive input.
//   - Reads/writes <PROJECT_ROOT>/config.json (chmod 0600 on POSIX, best-effort).
//   - Imports `runSetup` from "./setup.js" (Subagent H's upgraded wizard).
//   - Imports `findProvider` from "./catalog.js" (Subagent E's catalog).
//   - SIGINT (Ctrl+C) during a prompt closes the readline interface, which
//     rejects the pending `question()` promise; we catch that, print
//     "Cancelled.", and return null.
//   - If the current provider is not in the catalog (custom provider), the
//     "Change model" option is omitted and a warning is printed.
//   - `loadConfigJson` and `saveConfigJson` are also exported so the sanity
//     test (scripts/test-startup-menu.mjs) can verify them directly without
//     driving the interactive flow.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

import { findProvider } from "./catalog.js";
import { runSetup } from "./setup.js";

// ─── Paths (same resolution as src/config.js) ────────────────────────────
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");
const CONFIG_PATH = path.join(PROJECT_ROOT, "config.json");

// ─── ANSI color helpers (same palette as src/setup.js) ───────────────────
const C = {
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
};

// ─── Config file helpers ─────────────────────────────────────────────────

/**
 * Load and parse PROJECT_ROOT/config.json.
 *
 * Used internally by `runStartupMenu` and by the sanity test. Returns null
 * (rather than throwing) for any failure mode: missing file, read error,
 * JSON parse error, or non-object payload. This makes it safe to call
 * speculatively — callers can branch on `null` to detect "no valid config".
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

/**
 * Write a config object to PROJECT_ROOT/config.json with 2-space indent.
 *
 * Always refreshes `updatedAt` to the current ISO timestamp (matches the
 * contract's "preserve all other fields, update `updatedAt`" requirement).
 * Applies `chmod 0600` on POSIX (best-effort — ignores EPERM etc.).
 *
 * @param {object} config - The config object to serialize. Mutated in place
 *   to set `updatedAt`.
 * @returns {boolean} true on success, false on write error (an error
 *   message is printed to stderr in that case).
 */
export function saveConfigJson(config) {
  try {
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      return false;
    }
    config.updatedAt = new Date().toISOString();
    fs.writeFileSync(
      CONFIG_PATH,
      JSON.stringify(config, null, 2) + "\n",
      "utf8"
    );
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(CONFIG_PATH, 0o600);
      } catch {
        // best-effort — ignore chmod failures (common in containers / CI)
      }
    }
    return true;
  } catch (err) {
    console.error(C.red(`Failed to write config.json: ${err.message}`));
    return false;
  }
}

// ─── Small prompt helper ─────────────────────────────────────────────────

/**
 * Read a number from stdin, validating it's an integer in [min, max].
 * Re-prompts (yellow) on invalid input. If `defaultVal` is provided and the
 * user just presses Enter, returns `defaultVal`.
 *
 * @param {import('node:readline/promises').Interface} rl - Readline interface.
 * @param {string} question - Prompt text (include trailing space if wanted).
 * @param {number} min - Minimum valid value (inclusive).
 * @param {number} max - Maximum valid value (inclusive).
 * @param {number|null} [defaultVal=null] - Returned on empty input, if set.
 * @returns {Promise<number>} The validated integer choice.
 */
async function promptNumber(rl, question, min, max, defaultVal = null) {
  let p = question;
  while (true) {
    const raw = await rl.question(C.cyan(p));
    const v = (raw || "").trim();
    if (v === "" && defaultVal !== null) {
      return defaultVal;
    }
    if (v === "") {
      p = C.yellow(`Empty input. ${question}`);
      continue;
    }
    const n = Number(v);
    if (
      !Number.isFinite(n) ||
      !Number.isInteger(n) ||
      n < min ||
      n > max
    ) {
      p = C.yellow(`Invalid choice. ${question}`);
      continue;
    }
    return n;
  }
}

// ─── Banner + menu rendering ─────────────────────────────────────────────

/**
 * Compute the active key count from a config object.
 *
 * Matches the contract formula:
 *   `config.apiKeys?.length || (config.apiKey ? 1 : 0)`
 *
 * @param {object} config
 * @returns {number}
 */
function computeKeyCount(config) {
  return config.apiKeys?.length || (config.apiKey ? 1 : 0);
}

/**
 * Print the boxed startup banner showing project name, last-used model,
 * provider, and key count. Matches the layout in CONTRACT-v2.md:
 *
 *   ╔══════════════════════════════════════════════╗
 *   ║   Claude Tamer                               ║
 *   ║   Last used: <model>                         ║
 *   ║   Provider:  <provider>                      ║
 *   ║   Keys:      N keys loaded                   ║
 *   ╚══════════════════════════════════════════════╝
 *
 * @param {{ lastUsedDisplayName: string, providerName: string, keyCount: number }} args
 * @returns {void}
 */
function printBanner({ lastUsedDisplayName, providerName, keyCount }) {
  // Box inner width (chars between the two ║). Matches the existing
  // src/setup.js banner so the two screens look consistent.
  const INNER_WIDTH = 46;
  const LEAD = "   "; // 3-space indent inside the box
  const CONTENT_WIDTH = INNER_WIDTH - LEAD.length; // 43

  const keyWord = keyCount === 1 ? "key loaded" : "keys loaded";
  const lines = [
    "Claude Tamer",
    `Last used: ${lastUsedDisplayName || "(none)"}`,
    `Provider:  ${providerName || "(unknown)"}`,
    `Keys:      ${keyCount} ${keyWord}`,
  ];

  const top = "╔" + "═".repeat(INNER_WIDTH) + "╗";
  const bot = "╚" + "═".repeat(INNER_WIDTH) + "╝";
  console.log(C.cyan(top));
  for (const l of lines) {
    // Pad content to CONTENT_WIDTH so the right ║ lines up. If the content
    // overflows (very long model name), just let it run past — the box
    // will be slightly lopsided but the text remains readable.
    const padded =
      l.length >= CONTENT_WIDTH ? l : l + " ".repeat(CONTENT_WIDTH - l.length);
    console.log(C.cyan(`║${LEAD}${padded}║`));
  }
  console.log(C.cyan(bot));
  console.log();
}

/**
 * Build the list of menu items. The "Change model" item is omitted when the
 * current provider is not in the catalog (custom provider).
 *
 * @param {string} lastUsedDisplayName
 * @param {boolean} allowChangeModel
 * @returns {{ label: string, action: "start"|"changeModel"|"addKey"|"rerunSetup"|"exit" }[]}
 */
function buildMenuItems(lastUsedDisplayName, allowChangeModel) {
  const items = [
    {
      label: `Start with last model: ${lastUsedDisplayName}   ${C.dim("[default]")}`,
      action: "start",
    },
  ];
  if (allowChangeModel) {
    items.push({ label: "Change model", action: "changeModel" });
  }
  items.push({ label: "Add another API key", action: "addKey" });
  items.push({ label: "Re-run full setup", action: "rerunSetup" });
  items.push({ label: "Exit", action: "exit" });
  return items;
}

/**
 * Print the numbered menu (no prompt — the caller issues the prompt after).
 *
 * @param {{ label: string, action: string }[]} items
 * @returns {void}
 */
function printMenu(items) {
  console.log("What do you want to do?");
  items.forEach((it, i) => {
    console.log(`  ${i + 1}) ${it.label}`);
  });
}

// ─── Choice handlers ─────────────────────────────────────────────────────

/**
 * Handle menu choice 2: pick a new model from the current provider's catalog.
 *
 * Lists models sorted by `intelligenceIndex` desc (same format as
 * src/setup.js), reads the user's choice, updates `lastUsedModel` +
 * `lastUsedDisplayName` (and `model` + `displayName` for backward compat),
 * saves config.json, and prints a confirmation.
 *
 * @param {import('node:readline/promises').Interface} rl
 * @param {object} config - Current config (will not be mutated; a copy is saved).
 * @param {object} provider - Provider object from catalog (must have `.models`).
 * @returns {Promise<object|null>} The updated config object, or null if the
 *   user cancelled / the save failed (caller keeps the old config in that case).
 */
async function handleChangeModel(rl, config, provider) {
  const models = Array.isArray(provider?.models) ? provider.models : [];
  if (models.length === 0) {
    console.log(C.yellow("No models available for this provider."));
    return null;
  }

  // Sort by intelligenceIndex desc — matches setup.js.
  const sorted = [...models].sort(
    (a, b) => (b.intelligenceIndex ?? 0) - (a.intelligenceIndex ?? 0)
  );

  console.log();
  console.log("Available models:");
  sorted.forEach((m, i) => {
    console.log(
      `  ${i + 1}) [${m.intelligenceIndex ?? "?"}] ${m.displayName} — ${
        m.notes || ""
      } (tools ${m.supportsTools ? "✓" : "✗"})`
    );
  });
  console.log();

  const idx = await promptNumber(
    rl,
    `Pick a model (1-${sorted.length}): `,
    1,
    sorted.length,
    1
  );
  const model = sorted[idx - 1];

  // Build the updated config (preserve all other fields).
  const newCfg = { ...config };
  newCfg.lastUsedModel = model.id;
  newCfg.lastUsedDisplayName = model.displayName;
  // Backward compat: also update the v1 fields.
  newCfg.model = model.id;
  newCfg.displayName = model.displayName;

  if (!saveConfigJson(newCfg)) {
    console.log(C.yellow("Config not saved — keeping previous model."));
    return null;
  }

  console.log(C.green(`✓ Switched to ${model.displayName}`));
  console.log();
  return newCfg;
}

/**
 * Handle menu choice 3: append a new API key to `config.apiKeys`.
 *
 * Prompts for the key (empty input cancels). Initializes `apiKeys` from the
 * legacy `apiKey` field if needed. Rejects duplicates. Updates `apiKey` to
 * the first key for backward compat. Saves config.json and prints a
 * confirmation with the new key count.
 *
 * @param {import('node:readline/promises').Interface} rl
 * @param {object} config - Current config (will not be mutated; a copy is saved).
 * @returns {Promise<object|null>} The updated config object, or null if the
 *   user cancelled / the key was a duplicate / the save failed.
 */
async function handleAddKey(rl, config) {
  console.log();
  const raw = await rl.question(
    C.cyan("Paste the new API key (or empty to cancel): ")
  );
  const key = (raw || "").trim();
  if (!key) {
    console.log(C.dim("Cancelled."));
    return null;
  }

  // Initialize apiKeys array, migrating from legacy `apiKey` if needed.
  const newCfg = { ...config };
  if (!Array.isArray(newCfg.apiKeys)) {
    if (typeof newCfg.apiKey === "string" && newCfg.apiKey.length > 0) {
      newCfg.apiKeys = [newCfg.apiKey];
    } else {
      newCfg.apiKeys = [];
    }
  } else {
    // Defensive copy so we don't mutate the caller's array reference.
    newCfg.apiKeys = [...newCfg.apiKeys];
  }

  // Duplicate check.
  if (newCfg.apiKeys.includes(key)) {
    console.log(C.yellow("That key is already in your list — not added."));
    return null;
  }

  newCfg.apiKeys.push(key);
  // Backward compat: keep `apiKey` = first key (what v1 readers expect).
  newCfg.apiKey = newCfg.apiKeys[0];

  if (!saveConfigJson(newCfg)) {
    console.log(C.yellow("Config not saved — key not added."));
    return null;
  }

  const n = newCfg.apiKeys.length;
  console.log(C.green(`✓ Added. You now have ${n} ${n === 1 ? "key" : "keys"}.`));
  console.log();
  return newCfg;
}

// ─── Main entry point ────────────────────────────────────────────────────

/**
 * Run the per-startup interactive menu.
 *
 * Flow:
 *   1. Validate the provided config + the on-disk config.json (must exist
 *      and be parseable; otherwise print an error suggesting `--setup` and
 *      return null).
 *   2. Loop: print banner + menu, read a choice, dispatch to a handler.
 *      Choices 2/3/4 loop back to the menu after persisting changes.
 *      Choice 1 returns the current config.
 *      Choice 5 (or Ctrl+C) prints "Bye."/"Cancelled." and returns null.
 *
 * The caller (src/launch.js) is expected to:
 *   - Re-read config.json after this returns (in case the user changed
 *     something) before constructing the server env.
 *   - Treat a `null` return as "user picked Exit — abort launcher".
 *
 * @param {object} config - The current config object (typically loaded by
 *   the launcher from config.json). The object is not mutated by this
 *   function — handlers build fresh copies.
 * @returns {Promise<object|null>} The (possibly modified) config object, or
 *   null if the user chose Exit / cancelled / no valid config existed.
 */
export async function runStartupMenu(config) {
  // Validate the in-memory config.
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    console.error(C.red("Error: no valid config provided to startup menu."));
    console.error(C.dim("Run with --setup to create one."));
    return null;
  }

  // Validate the on-disk config too — we're about to write back to it, so
  // if it's missing or corrupt we want to bail out cleanly.
  if (!fs.existsSync(CONFIG_PATH)) {
    console.error(C.red("Error: config.json not found."));
    console.error(C.dim("Run with --setup to create one."));
    return null;
  }
  if (!loadConfigJson()) {
    console.error(C.red("Error: config.json is missing or corrupt."));
    console.error(C.dim("Run with --setup to recreate it."));
    return null;
  }

  // Work on a shallow copy so we never mutate the caller's object.
  let currentConfig = { ...config };

  const rl = readline.createInterface({ input, output });

  // SIGINT during a prompt: close the interface. The pending `question()`
  // promise will reject, the catch block below prints "Cancelled." and
  // returns null. We do NOT call process.exit() — the launcher may want to
  // do cleanup, and a clean null return is more polite than a hard exit.
  const onSigint = () => {
    try {
      rl.close();
    } catch {
      // already closed — ignore
    }
  };
  rl.on("SIGINT", onSigint);

  try {
    while (true) {
      // ── Compute display values ───────────────────────────────────────
      const lastUsedDisplayName =
        currentConfig.lastUsedDisplayName ||
        currentConfig.displayName ||
        currentConfig.model ||
        "(unknown)";
      const providerName = currentConfig.providerName || "(unknown)";
      const keyCount = computeKeyCount(currentConfig);

      // ── Look up provider in catalog (may be undefined for custom) ───
      const provider = findProvider(currentConfig.provider);
      const allowChangeModel =
        !!provider &&
        Array.isArray(provider.models) &&
        provider.models.length > 0;

      // ── Banner ──────────────────────────────────────────────────────
      printBanner({ lastUsedDisplayName, providerName, keyCount });

      if (!allowChangeModel) {
        console.log(
          C.yellow(
            `Note: provider "${currentConfig.provider || "(none)"}" is not in the catalog — "Change model" unavailable.`
          )
        );
        console.log();
      }

      // ── Menu ────────────────────────────────────────────────────────
      const menuItems = buildMenuItems(lastUsedDisplayName, allowChangeModel);
      printMenu(menuItems);

      const choice = await promptNumber(
        rl,
        `Enter 1-${menuItems.length}: `,
        1,
        menuItems.length,
        1 // default = first item ("Start with last model")
      );

      const action = menuItems[choice - 1].action;

      // ── Dispatch ────────────────────────────────────────────────────
      if (action === "start") {
        return currentConfig;
      }

      if (action === "exit") {
        console.log("Bye.");
        return null;
      }

      if (action === "changeModel") {
        const newCfg = await handleChangeModel(rl, currentConfig, provider);
        if (newCfg) currentConfig = newCfg;
        // Either way, loop back to the menu.
        continue;
      }

      if (action === "addKey") {
        const newCfg = await handleAddKey(rl, currentConfig);
        if (newCfg) currentConfig = newCfg;
        continue;
      }

      if (action === "rerunSetup") {
        // runSetup creates+closes its own readline interface on stdin.
        // Our `rl` is not awaiting input here, so it's safe to call —
        // only one `question()` is pending at a time across both interfaces.
        // Note: runSetup's own SIGINT handler calls process.exit(130),
        // which terminates the whole process; that's its intended behavior.
        await runSetup({ force: true });
        const reloaded = loadConfigJson();
        if (reloaded) {
          currentConfig = reloaded;
        } else {
          console.error(
            C.red("Setup did not produce a valid config.json. Aborting.")
          );
          return null;
        }
        continue;
      }

      // Defensive — should be unreachable given the validation above.
      console.error(C.red(`Internal error: unknown action "${action}".`));
      return null;
    }
  } catch (_err) {
    // rl.question() rejects when the interface is closed (Ctrl+C, EOF, or
    // a broken pipe). Treat all of these as a clean cancellation.
    console.log("\nCancelled.");
    return null;
  } finally {
    rl.off("SIGINT", onSigint);
    try {
      rl.close();
    } catch {
      // already closed — ignore
    }
  }
}

export default { runStartupMenu, loadConfigJson, saveConfigJson };
