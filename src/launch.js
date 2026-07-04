// src/launch.js
// ---------------------------------------------------------------------------
// Orchestrator / launcher for Claude Tamer.
//
// This is the single-command entry point that ties together everything else
// in the project: it figures out where the user's config lives (wizard-
// generated `config.json`, legacy `.env`/env-var mode, or first-run wizard),
// optionally shows a per-startup interactive menu (change model / add API
// keys / re-run setup), starts the bridge server (`src/server.js`) as a
// child process with the correct env-var bundle, waits for it to become
// healthy, prints a hint about the runtime admin UI, and then launches
// `claude` (the Claude Code CLI) with `ANTHROPIC_BASE_URL` pointed at the
// bridge — so the user just runs `./run.sh` (or `run.bat` on Windows) and
// ends up in a working Claude Code session backed by their chosen provider.
//
// Flow (see CONTRACT-v2.md "File: src/launch.js — Subagent L (UPGRADE)"):
//   1. Parse argv for `--setup` (forces the wizard, skips startup menu),
//      `--bridge` (skip the post-bridge action menu), `--claude` (likewise).
//   2. Resolve PROJECT_ROOT (parent of this `src/` dir).
//   3. Decide config source + (optionally) show the per-startup menu:
//        a) `--setup`           → run wizard (force). Skip the startup menu.
//        b) config.json exists  → load it. Show the startup menu
//                                 (src/startup_menu.js) so the user can
//                                 change model / add keys / re-run setup.
//                                 If the user picks Exit, abort cleanly
//                                 with code 0.
//        c) else if NIM_API_KEY in env (or .env file with NIM_API_KEY)
//                              → legacy env mode: skip wizard AND skip the
//                                startup menu (the menu writes to
//                                config.json, which doesn't exist in this
//                                mode). Pass env through unchanged to the
//                                server.
//        d) else                → run wizard, then proceed (no menu — the
//                                wizard just gathered everything fresh).
//      After the menu (or wizard), re-read config.json from disk — the
//      menu may have updated `model`, `apiKeys`, or `lastUsedModel`.
//   4. Build env-var bundle for the server child process:
//        - Legacy mode: just `{ ...process.env }`.
//        - config.json mode: inherit process.env and override NIM_API_KEY,
//          NIM_API_KEYS (pipe-separated multi-key list, v2),
//          NIM_LAST_USED_MODEL (persisted runtime model, v2 — only set if
//          present), NIM_BASE_URL (looked up via catalog.findProvider),
//          NIM_DEFAULT_MODEL, MODEL_MAP (synthetic: every standard Claude
//          model name → config.model), PORT, HOST, LOG_LEVEL.
//   5. Spawn `node src/server.js` (cwd: PROJECT_ROOT, stdio captured).
//   6. Poll http://127.0.0.1:<port>/health every 200ms (max 10s).
//        - 200 → proceed. Timeout → dump captured server stderr, kill
//          server, exit 1.
//   7. Print a "Bridge is up" banner with provider + model + URL.
//   8. Print a hint pointing the user at the runtime admin UI
//      (http://127.0.0.1:<port>/admin) for mid-session model/key changes.
//   9. Pre-flight check: is `claude` (Claude Code CLI) installed and on
//      PATH? If not, warn the user (they can still pick "bridge only").
//  10. Ask the user what to do next:
//        a) Keep the bridge running only (no Claude Code)
//        b) Launch Claude Code in the current directory
//      CLI flags `--bridge` and `--claude` skip this prompt.
//  11. If "bridge only": foreground the server (forward its stdout/stderr
//      to our stdio). Wait for Ctrl+C or server exit. Don't spawn claude.
//  12. If "bridge + claude": spawn `claude` (cwd: process.cwd(), stdio:
//      inherit) with ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN set.
//      Windows uses `shell: true` (claude is claude.cmd); POSIX uses
//      `shell: false`.
//  13. Wait for claude to exit.
//  14. Kill the server (SIGTERM, then SIGKILL after 2s grace).
//  15. Return claude's exit code.
//
// Note (v2): the launcher does NOT watch config.json for changes. The
// server's /admin/* endpoints persist changes directly to disk and update
// their own in-memory state, so no restart is needed when the user changes
// the model or adds an API key mid-session.
//
// Signals:
//   SIGINT / SIGTERM → kill claude + server, exit 130. The signal handler
//   is registered only after claude has spawned, so pressing Ctrl+C before
//   that point falls back to Node's default (terminate the launcher); the
//   server child is cleaned up via the early-exit / error paths.
//
// Pure ES module. Zero runtime deps. Node 18+ built-ins only:
//   node:child_process, node:fs, node:path, node:http, node:url.
// ---------------------------------------------------------------------------

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { findProvider, DEFAULT_PROVIDER_ID } from "./catalog.js";
import { runSetup } from "./setup.js";
import { runStartupMenu, loadConfigJson } from "./startup_menu.js";

// ─── Paths (same resolution as src/config.js + src/setup.js) ───────────────
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const CONFIG_PATH = path.join(PROJECT_ROOT, "config.json");
const ENV_PATH = path.join(PROJECT_ROOT, ".env");

// Every standard Claude model name Claude Code may request. In config.json
// mode we map ALL of these to the user's chosen backend model so requests
// never fall through to a stale default just because the SDK sent a newer
// Claude id we don't recognise. (The server's resolveModel() falls back to
// NIM_DEFAULT_MODEL for unmapped ids, so even future Claude ids are covered —
// but listing them explicitly is the safe, contract-compliant choice.)
const CLAUDE_MODEL_NAMES = [
  "claude-3-5-sonnet-20241022",
  "claude-3-5-sonnet-latest",
  "claude-3-5-haiku-20241022",
  "claude-3-5-haiku-latest",
  "claude-3-opus-20240229",
  "claude-3-opus-latest",
  "claude-3-haiku-20240307",
  "claude-3-sonnet-20240229",
  "claude-sonnet-4-5-20250929",
  "claude-sonnet-4-20250514",
  "claude-opus-4-20250514",
  "claude-3-7-sonnet-20250219",
  "claude-3-7-sonnet-latest",
];

// ─── Tunables ──────────────────────────────────────────────────────────────
const HEALTH_POLL_INTERVAL_MS = 200;
const HEALTH_TIMEOUT_MS = 10_000;
const HEALTH_PER_REQUEST_TIMEOUT_MS = 1_000;
const SERVER_SHUTDOWN_GRACE_MS = 2_000;
const SIGKILL_SETTLE_MS = 200;
const DEFAULT_PORT = "8082";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_LOG_LEVEL = "INFO";

const isWindows = process.platform === "win32";

// ─── Small helpers ─────────────────────────────────────────────────────────

/**
 * Detect legacy env-based configuration. Returns true if either:
 *   - process.env.NIM_API_KEY is already set to a non-empty value (user
 *     exported it in their shell), OR
 *   - a `.env` file exists at PROJECT_ROOT containing a non-empty
 *     `NIM_API_KEY=...` line.
 *
 * This preserves the pre-wizard workflow: existing users with a `.env` file
 * skip the setup wizard and the server just reads env vars as before.
 * @returns {boolean}
 */
function hasLegacyEnvConfig() {
  if (process.env.NIM_API_KEY && process.env.NIM_API_KEY.trim()) return true;
  try {
    if (!fs.existsSync(ENV_PATH)) return false;
    const text = fs.readFileSync(ENV_PATH, "utf8");
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      if (key !== "NIM_API_KEY") continue;
      let val = line.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (val) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Build the synthetic MODEL_MAP string: every standard Claude model name
 * maps to `targetModel`. Comma-joined `name=target` pairs, exactly the
 * format src/config.js's splitCsv parser expects.
 * @param {string} targetModel
 * @returns {string}
 */
function buildSyntheticModelMap(targetModel) {
  return CLAUDE_MODEL_NAMES.map((n) => `${n}=${targetModel}`).join(",");
}

/**
 * Build the env-var bundle for the bridge server child process when running
 * in config.json mode. Inherits process.env and overrides the NIM_* /
 * MODEL_MAP / PORT / HOST / LOG_LEVEL entries.
 *
 * v2 additions (passed to src/server.js so it can build a KeyRotator and
 * pick up the persisted last-used model):
 *   - `NIM_API_KEYS`: pipe-separated multi-key list. Falls back to a
 *     single-element array from the v1 `apiKey` field if `apiKeys` is
 *     missing/empty. `NIM_API_KEY` (singular) is still set to the first
 *     key for backward compat with v1 readers.
 *   - `NIM_LAST_USED_MODEL`: only set if `config.lastUsedModel` is truthy.
 *     Lets the server start with whatever model the user last selected
 *     (via either the startup menu or the runtime admin UI) rather than
 *     always the static `config.model`.
 *
 * @param {object} config
 * @returns {NodeJS.ProcessEnv}
 */
function buildServerEnvFromConfig(config) {
  const providerId = config.provider || DEFAULT_PROVIDER_ID;
  const provider =
    findProvider(providerId) || findProvider(DEFAULT_PROVIDER_ID);
  const baseUrl = (provider && provider.baseUrl) || "";

  // Multi-key support (v2): prefer the `apiKeys` array; fall back to a
  // single-element array from the v1 `apiKey` field. Empty array when
  // neither is set (the server will surface a clear error).
  const apiKeys =
    Array.isArray(config.apiKeys) && config.apiKeys.length > 0
      ? config.apiKeys
      : config.apiKey
        ? [config.apiKey]
        : [];

  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...process.env,
    NIM_API_KEY: config.apiKey || apiKeys[0] || "",
    NIM_API_KEYS: apiKeys.join("|"),
    NIM_BASE_URL: baseUrl,
    NIM_DEFAULT_MODEL: config.model || "",
    MODEL_MAP: buildSyntheticModelMap(config.model || ""),
    PORT: process.env.PORT || DEFAULT_PORT,
    HOST: process.env.HOST || DEFAULT_HOST,
    LOG_LEVEL: process.env.LOG_LEVEL || DEFAULT_LOG_LEVEL,
  };

  // Persisted last-used model (v2 runtime switching). The server uses
  // this as the initial active model; the admin UI can update it at runtime.
  if (config.lastUsedModel) {
    env.NIM_LAST_USED_MODEL = config.lastUsedModel;
  }
  return env;
}

/**
 * Tear down a child process: SIGTERM, then SIGKILL after a grace period if
 * still alive. Resolves once the child is gone (or after the grace period +
 * brief settle window). Never throws — safe to call from signal handlers
 * and `finally` blocks.
 * @param {import("node:child_process").ChildProcess | null | undefined} child
 * @param {number} [graceMs]
 * @returns {Promise<void>}
 */
function killChild(child, graceMs = SERVER_SHUTDOWN_GRACE_MS) {
  if (!child) return Promise.resolve();
  // Already dead — nothing to do.
  if (child.exitCode !== null || child.signalCode) return Promise.resolve();

  try {
    child.kill("SIGTERM");
  } catch {
    // Ignore — best effort; we'll try SIGKILL next.
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    child.once("exit", finish);
    const sigkillTimer = setTimeout(() => {
      if (child.exitCode === null && !child.signalCode) {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
      // Give SIGKILL a moment to take effect before resolving.
      setTimeout(finish, SIGKILL_SETTLE_MS);
    }, graceMs);
    // Don't let this housekeeping timer keep the event loop alive on its own.
    sigkillTimer.unref?.();
  });
}

/**
 * Attach line-buffered stdout/stderr readers to a server ChildProcess.
 *
 * Every stderr line is forwarded to our console.error with a `[server] `
 * prefix AND stored on `child._stderrLines` for post-mortem dumps (e.g. on
 * health-check timeout). stdout is throttled: only lines mentioning
 * ERROR/WARNING/WARN are printed, so we don't drown the launcher in routine
 * server INFO logs.
 *
 * @param {import("node:child_process").ChildProcess} child
 */
function attachServerPipes(child) {
  /** @type {string[]} */
  const stderrLines = [];
  // @ts-ignore — ad-hoc state on the child for post-mortem access.
  child._stderrLines = stderrLines;

  if (child.stderr) {
    let buf = "";
    child.stderr.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        if (!line) continue;
        stderrLines.push(line);
        console.error(`[server] ${line}`);
      }
    });
    // If the child exits with a partial line still buffered, flush it.
    child.stderr.on("end", () => {
      if (buf.trim()) {
        stderrLines.push(buf);
        console.error(`[server] ${buf}`);
        buf = "";
      }
    });
  }

  if (child.stdout) {
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        if (!line) continue;
        // Throttle: only surface server stdout lines that look like warnings
        // or errors. (Routine INFO logs would flood the launcher console.)
        if (/ERROR|WARNING|WARN/i.test(line)) {
          console.log(`[server] ${line}`);
        }
      }
    });
  }
}

/**
 * Poll `http://127.0.0.1:<port>/health` until it returns HTTP 200, or until
 * either the overall timeout elapses or `isAborted()` returns true (e.g.
 * because the server child died early). Resolves to true on healthy, false
 * otherwise. Never rejects — errors are treated as "not ready yet" and
 * retried until the timeout.
 *
 * @param {number} port
 * @param {() => boolean} [isAborted] — optional early-abort predicate.
 * @returns {Promise<boolean>}
 */
function waitForHealth(port, isAborted = () => false) {
  return new Promise((resolve) => {
    const start = Date.now();

    function attempt() {
      if (isAborted()) return resolve(false);
      if (Date.now() - start > HEALTH_TIMEOUT_MS) return resolve(false);

      let settled = false;
      const req = http.get(
        `http://127.0.0.1:${port}/health`,
        { timeout: HEALTH_PER_REQUEST_TIMEOUT_MS },
        (res) => {
          // Drain the body so the underlying socket can be reused / closed.
          res.resume();
          res.on("end", () => {
            if (settled) return;
            settled = true;
            if (res.statusCode === 200) return resolve(true);
            setTimeout(attempt, HEALTH_POLL_INTERVAL_MS);
          });
        }
      );
      req.on("error", () => {
        if (settled) return;
        settled = true;
        setTimeout(attempt, HEALTH_POLL_INTERVAL_MS);
      });
      req.on("timeout", () => {
        if (settled) return;
        settled = true;
        req.destroy();
        setTimeout(attempt, HEALTH_POLL_INTERVAL_MS);
      });
    }
    attempt();
  });
}

/**
 * Print the "Bridge is up" banner with provider + model + URL.
 * @param {string} providerName
 * @param {string} modelName
 * @param {number} port
 */
function printReadyBanner(providerName, modelName, port) {
  const url = `http://127.0.0.1:${port}`;
  const lines = [
    "  Claude Tamer is up. Ready to tame...",
    `  Provider: ${providerName}`,
    `  Model:    ${modelName}`,
    `  URL:      ${url}`,
    "  Press Ctrl+C in this window to stop.",
  ];
  const width = Math.max(...lines.map((s) => s.length), 30);
  const top = "╔" + "═".repeat(width) + "╗";
  const bottom = "╚" + "═".repeat(width) + "╝";
  const middle = lines.map((s) => "║" + s.padEnd(width) + "║").join("\n");
  console.log([top, middle, bottom].join("\n"));
}

/**
 * Spawn the `claude` CLI, pointing it at our bridge. Uses `shell: true` on
 * Windows (where claude ships as `claude.cmd`) and `shell: false` on POSIX.
 *
 * Resolves with the ChildProcess on successful spawn (the 'spawn' event
 * fires); rejects with the underlying error (e.g. ENOENT) on failure.
 *
 * @param {number} port
 * @returns {Promise<import("node:child_process").ChildProcess>}
 */
function spawnClaude(port) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      ANTHROPIC_AUTH_TOKEN: "anything",
    };
    const child = spawn("claude", [], {
      cwd: process.cwd(),
      env,
      stdio: "inherit",
      shell: isWindows,
    });

    let settled = false;
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      resolve(child);
    });
  });
}

/**
 * Wait for a child process to exit. Resolves to { code, signal }.
 * @param {import("node:child_process").ChildProcess} child
 * @returns {Promise<{ code: number | null, signal: string | null }>}
 */
function waitForExit(child) {
  return new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
}

// ─── main() ────────────────────────────────────────────────────────────────

/**
 * Check whether `claude` (Claude Code CLI) is installed and on PATH.
 * Uses spawnSync with --version (fast, no side effects). On Windows we
 * invoke via shell so it finds `claude.cmd`.
 *
 * @returns {{ installed: boolean, version: string | null, path: string | null }}
 */
function checkClaudeInstalled() {
  try {
    const result = spawnSync("claude", ["--version"], {
      shell: isWindows,
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
    });
    if (result.error || result.status !== 0) {
      // Try a fallback: `where claude` (Windows) / `which claude` (POSIX)
      const whichCmd = isWindows ? "where" : "which";
      const which = spawnSync(whichCmd, ["claude"], {
        shell: isWindows,
        encoding: "utf8",
        timeout: 3_000,
        windowsHide: true,
      });
      if (which.error || which.status !== 0 || !which.stdout.trim()) {
        return { installed: false, version: null, path: null };
      }
      return {
        installed: true,
        version: null,
        path: which.stdout.trim().split(/\r?\n/)[0],
      };
    }
    const version = (result.stdout || "").trim() || null;
    return { installed: true, version, path: null };
  } catch {
    return { installed: false, version: null, path: null };
  }
}

/**
 * Prompt the user to choose what to do after the bridge is up.
 * Returns "bridge" (just keep the server running) or "claude" (spawn claude
 * in the current directory). Falls back to "bridge" on Ctrl+C.
 *
 * If `--bridge` was passed on argv, returns "bridge" without prompting.
 * If `--claude` was passed on argv, returns "claude" without prompting.
 *
 * @param {string[]} argv
 * @returns {Promise<"bridge" | "claude">}
 */
async function promptAction(argv) {
  if (argv.includes("--bridge")) return "bridge";
  if (argv.includes("--claude")) return "claude";

  const rl = readline.createInterface({ input, output });
  try {
    while (true) {
      const ans = (
        await rl.question(
          "\nWhat do you want to do?\n" +
            "  1) Keep the bridge running only (no Claude Code)\n" +
            "  2) Launch Claude Code in this directory\n" +
            "Enter 1 or 2 [default: 2]: "
        )
      )
        .trim()
        .toLowerCase();

      if (ans === "" || ans === "2") return "claude";
      if (ans === "1") return "bridge";
      console.log("Please enter 1 or 2.");
    }
  } finally {
    rl.close();
  }
}

/**
 * Run the bridge server in the FOREGROUND — pipes its stdout/stderr straight
 * to our own stdio so the user sees live logs. Used when the user picks
 * "bridge only" mode (we don't spawn claude, we just babysit the server).
 *
 * Returns when the server exits (Ctrl+C in this window kills it).
 *
 * @param {import("node:child_process").ChildProcess} serverChild
 * @returns {Promise<number>} exit code
 */
async function runServerInForeground(serverChild) {
  // Re-attach: we want full stdout/stderr forwarding, not the throttled
  // version used during the health-check phase.
  serverChild.stdout?.on("data", (chunk) => process.stdout.write(chunk));
  serverChild.stderr?.on("data", (chunk) => process.stderr.write(chunk));

  let signalled = false;
  const handleSignal = (sig) => {
    if (signalled) return;
    signalled = true;
    console.error(`\n${sig} received — shutting down bridge.`);
    killChild(serverChild)
      .catch(() => {})
      .finally(() => process.exit(130));
  };
  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));

  const { code, signal } = await waitForExit(serverChild);
  if (signalled) return 130;
  if (code === null && signal) return 130;
  return code ?? 0;
}

/**
 * Orchestrator entry point. See the file header for the full flow.
 *
 * Decision tree for config + startup menu (v2):
 *   - `--setup` flag → run wizard with `force: true`. Skip the startup
 *     menu entirely.
 *   - config.json exists and parses cleanly → use it, then show the
 *     per-startup menu (src/startup_menu.js) so the user can change
 *     model / add keys / re-run setup before launching the bridge.
 *     If the user picks Exit at the menu, abort cleanly with code 0.
 *   - config.json exists but is corrupt → re-run wizard (loadConfigJson
 *     returns null, same as the missing-file path below).
 *   - else if NIM_API_KEY is in env (or .env has it) → legacy env mode,
 *     skip the wizard AND skip the startup menu (the menu writes to
 *     config.json, which doesn't exist in this mode). Pass process.env
 *     through to the server.
 *   - else → run wizard, then proceed (no menu — the wizard just
 *     gathered everything fresh).
 *
 * After the menu (or wizard), re-read config.json from disk so the
 * server is handed the persisted model/apiKeys/lastUsedModel values.
 *
 * @returns {Promise<number>} process exit code (0 = success, non-zero = failure).
 */
async function main() {
  const argv = process.argv.slice(2);
  const forceSetup = argv.includes("--setup");

  // ── 1. Resolve config + (optionally) show the startup menu ───────────
  /** @type {object | null} */
  let config = null;
  let legacyMode = false;

  if (forceSetup) {
    // --setup flag: skip the startup menu entirely and just run the wizard.
    // After it returns we proceed straight to building the server env.
    try {
      config = await runSetup({ force: true });
    } catch (err) {
      console.error("Setup failed:", err && err.message);
      return 1;
    }
    if (!config) {
      console.error("Setup did not produce a config. Aborting.");
      return 1;
    }
  } else {
    // Load existing config.json (null if missing or corrupt).
    config = loadConfigJson();
    if (!config && hasLegacyEnvConfig()) {
      // No config.json BUT the user has NIM_API_KEY in env / .env → run in
      // legacy env-var mode. Skip the wizard AND the startup menu (the
      // menu writes to config.json, which doesn't exist in this mode).
      legacyMode = true;
    }
    // No config and no legacy env → run the wizard to create one.
    if (!config && !legacyMode) {
      try {
        config = await runSetup({ force: true });
      } catch (err) {
        console.error("Setup failed:", err && err.message);
        return 1;
      }
      if (!config) {
        console.error("Setup did not produce a config. Aborting.");
        return 1;
      }
    }
    // If we have a config.json (not legacy mode), show the per-startup
    // menu so the user can change model / add keys / re-run setup before
    // the bridge starts. (The --bridge and --claude flags skip the
    // EXISTING post-bridge action menu, not this one — this menu runs
    // before the bridge is up.)
    if (!legacyMode && config) {
      let menuResult;
      try {
        menuResult = await runStartupMenu(config);
      } catch (err) {
        console.error("Startup menu failed:", err && err.message);
        return 1;
      }
      if (menuResult === null) {
        // User picked Exit (or Ctrl+C at the prompt).
        console.log("Exiting.");
        return 0;
      }
      config = menuResult;
    }
  }

  // Re-read config.json from disk in case the startup menu (or the
  // wizard) updated it. Falls back to the in-memory object if the file
  // isn't readable for any reason — the in-memory copy is still good.
  config = loadConfigJson() || config;

  // ── 2. Build env for the server child process ─────────────────────────
  /** @type {NodeJS.ProcessEnv} */
  let serverEnv;
  let providerName = "env (legacy)";
  let modelName = "";

  if (legacyMode) {
    // Legacy mode: just pass process.env through. The server's own
    // config.js loadDotEnv() will pick up .env if present.
    serverEnv = { ...process.env };
    modelName = process.env.NIM_DEFAULT_MODEL || "(env default)";
  } else {
    const providerId = config.provider || DEFAULT_PROVIDER_ID;
    const provider =
      findProvider(providerId) || findProvider(DEFAULT_PROVIDER_ID);
    if (!provider) {
      console.error(
        `Unknown provider id "${providerId}" and default provider missing from catalog.`
      );
      return 1;
    }
    serverEnv = buildServerEnvFromConfig(config);
    providerName = provider.name || providerId;
    modelName = config.displayName || config.model || "";
  }

  const port = parseInt(
    String(serverEnv.PORT || process.env.PORT || DEFAULT_PORT),
    10
  );

  // ── 3. Spawn bridge server ───────────────────────────────────────────
  let serverChild;
  let serverSpawnError = null;
  let serverExitedEarly = false;

  try {
    serverChild = spawn("node", ["src/server.js"], {
      cwd: PROJECT_ROOT,
      env: serverEnv,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
  } catch (err) {
    // spawn() is normally synchronous-returning; a throw here would be from
    // bad arguments. Treat it as a fatal spawn error.
    console.error("Failed to spawn bridge server:", err && err.message);
    return 1;
  }

  attachServerPipes(serverChild);
  serverChild.once("error", (err) => {
    serverSpawnError = err;
  });
  serverChild.once("exit", () => {
    serverExitedEarly = true;
  });

  // ── 4. Poll /health ──────────────────────────────────────────────────
  const healthy = await waitForHealth(port, () =>
    Boolean(serverSpawnError || serverExitedEarly)
  );

  if (!healthy) {
    if (serverSpawnError && serverSpawnError.code === "ENOENT") {
      console.error(
        "Could not spawn `node` to run the bridge server. Is Node.js installed and on PATH?"
      );
    } else if (serverExitedEarly) {
      console.error("Bridge server exited before becoming healthy.");
    } else {
      console.error(
        `\nBridge server did not become healthy within ${HEALTH_TIMEOUT_MS / 1000}s.`
      );
    }

    // Dump captured server stderr for diagnosis.
    // @ts-ignore — ad-hoc property set in attachServerPipes().
    const lines = serverChild._stderrLines || [];
    if (lines.length) {
      console.error("— captured server stderr (last 50 lines) —");
      for (const line of lines.slice(-50)) {
        console.error(`[server] ${line}`);
      }
    }
    await killChild(serverChild);
    return 1;
  }

  // ── 5. Print ready banner + admin UI hint ────────────────────────────
  printReadyBanner(providerName, modelName, port);
  console.log(
    `\n💡 To change model or add API keys while Claude Code is running,\n` +
      `   open http://127.0.0.1:${port}/admin in your browser.`
  );

  // ── 5b. Pre-flight: is `claude` installed? ───────────────────────────
  // We check this BEFORE asking the user what to do, so we can warn them
  // upfront if Claude Code isn't available. They can still pick "bridge
  // only" mode in that case.
  const claudeInfo = checkClaudeInstalled();
  if (!claudeInfo.installed) {
    console.error(
      "\n⚠️  Claude Code (`claude`) was not found on your PATH.\n" +
        "   Install it from: https://claude.com/claude-code\n" +
        "   or:              npm install -g @anthropic-ai/claude-code\n" +
        "   Continuing in bridge-only mode.\n"
    );
  } else if (claudeInfo.version) {
    console.error(`   Claude Code detected: v${claudeInfo.version}`);
  }

  // ── 5c. Ask the user what to do next ─────────────────────────────────
  let action;
  try {
    action = await promptAction(argv);
  } catch (err) {
    // User pressed Ctrl+C at the prompt → just start bridge mode.
    console.error("\nCancelled — starting bridge in foreground.");
    action = "bridge";
  }

  // If they asked for claude but it's not installed, fall back to bridge.
  if (action === "claude" && !claudeInfo.installed) {
    console.error(
      "\nCannot launch Claude Code — it's not installed. Starting bridge only.\n"
    );
    action = "bridge";
  }

  // ── 6. Bridge-only mode: foreground the server and exit when it does ─
  if (action === "bridge") {
    console.log(
      "\nClaude Tamer running in foreground. Press Ctrl+C to stop.\n" +
        "In another terminal, run Claude Code with:\n" +
        `  ANTHROPIC_BASE_URL=http://127.0.0.1:${port} \\\n` +
        `  ANTHROPIC_AUTH_TOKEN=anything \\\n` +
        `  claude\n`
    );
    return await runServerInForeground(serverChild);
  }

  // ── 7. Spawn claude ──────────────────────────────────────────────────
  /** @type {import("node:child_process").ChildProcess | null} */
  let claudeChild = null;
  try {
    claudeChild = await spawnClaude(port);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      console.error("Claude Code not found. Install it first:");
      console.error("  https://claude.com/claude-code");
      console.error("  or:  npm install -g @anthropic-ai/claude-code");
    } else {
      console.error("Failed to spawn claude:", err && err.message);
    }
    await killChild(serverChild);
    return 1;
  }

  // ── 8. Wire up signal handlers + wait for claude to exit ─────────────
  let signalled = false;
  const handleSignal = (sig) => {
    if (signalled) return;
    signalled = true;
    console.error(`\n${sig} received — shutting down.`);
    // Kill both children in parallel, then exit 130. We don't bother
    // awaiting main()'s normal return path — the user wants out now.
    Promise.all([killChild(claudeChild), killChild(serverChild)])
      .catch(() => {})
      .finally(() => process.exit(130));
  };
  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));

  const { code, signal } = await waitForExit(claudeChild);

  // ── 9. Kill server (claude has already exited at this point) ─────────
  await killChild(serverChild);

  // ── 10. Return exit code ─────────────────────────────────────────────
  if (signalled) return 130; // Shouldn't normally reach — handler exits.
  if (code === null && signal) return 130; // Killed by a signal.
  return code ?? 0;
}

// ─── Entry-point check ─────────────────────────────────────────────────────
// Use pathToFileURL so it works on Windows too (process.argv[1] uses
// backslashes on Windows; import.meta.url uses forward-slash file:// URLs —
// a naive string comparison never matches and the launcher would silently
// do nothing on Windows).
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code ?? 0));
}

export { main };
