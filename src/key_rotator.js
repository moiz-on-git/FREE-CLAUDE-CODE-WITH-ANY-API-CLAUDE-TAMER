/**
 * key_rotator.js — Multi-key rotation manager for Claude Tamer.
 *
 * ROTATION STRATEGY (v2.1 — CIRCULAR LOOP)
 * -----------------------------------------
 * Maintains an ordered pool of API keys (string[]). When a request fails
 * with a "retryable" condition, the rotator first retries on the SAME key
 * (up to `maxRetriesPerKey` attempts), then rotates to the NEXT key.
 *
 * *** CIRCULAR LOOP BEHAVIOR ***
 * When the rotator reaches the END of the key pool, it WRAPS AROUND to
 * index 0 and keeps going. So with 3 keys, the rotation sequence is:
 *
 *   key1 → (fail) → key2 → (fail) → key3 → (fail) → key1 → (fail) → key2 → ...
 *
 * This continues until either:
 *   - A key SUCCEEDS → return that response (the loop stops)
 *   - The rotator has completed `maxFullLoops` complete cycles through all
 *     keys without any success → throw `AllKeysExhaustedError` (safety net
 *     so genuinely broken setups don't loop forever)
 *
 * Why circular? Free-tier API rate limits (especially NVIDIA NIM) reset
 * after a short window. By the time you cycle through all keys and come
 * back to key1, its rate limit may have replenished. This maximizes the
 * chance of eventual success without manual intervention.
 *
 * What counts as a FAIL (triggers retry/rotate):
 *   1. `fn` returns an object whose `.status` is a number AND that status is
 *      429, 503, 504, or any 5xx (500–599).
 *   2. `fn` throws a `RotationError` (the callback can use this to signal
 *      "give up on this key" even when there is no HTTP status to inspect).
 *
 * What counts as SUCCESS:
 *   1. `fn` returns an object with `.status` that is NOT in the retry set
 *      (e.g. 200, 400, 404).
 *   2. `fn` returns any other value (no `.status` field at all).
 *
 * What counts as PROPAGATE (immediate re-throw, no retry, no rotation):
 *   1. `fn` throws any error that is NOT a `RotationError`. This is treated
 *      as a real bug in the caller's code and is surfaced immediately.
 *
 * Retry budget per key per loop iteration:
 *   - `attempt = 1` is the first try on a key.
 *   - If `attempt < maxRetriesPerKey`, sleep `retryDelayMs` and retry the
 *     same key with `attempt + 1`.
 *   - When `attempt >= maxRetriesPerKey`, rotate to the next key (wrapping
 *     around to index 0 if at the end of the pool) and reset `attempt = 1`.
 *
 * Safety net: `maxFullLoops` (default 3). After this many complete cycles
 * through all keys with zero successes, give up and throw
 * `AllKeysExhaustedError`. Set to `Infinity` for truly infinite looping.
 *
 * Backoff: linear (constant `retryDelayMs`) for v2. No jitter.
 *
 * Pure ES module. Zero runtime deps. Node 18+ built-ins only.
 */

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Sleep for the given number of milliseconds.
 *
 * @param {number} ms - Milliseconds to sleep.
 * @returns {Promise<void>} Resolves after `ms` milliseconds.
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Returns true if a given HTTP status code should trigger a retry/rotation.
 *
 * Retryable statuses: 429 (Too Many Requests), 503 (Service Unavailable),
 * 504 (Gateway Timeout), and any 5xx (500–599).
 *
 * @param {number} status - HTTP status code.
 * @returns {boolean}
 */
function isRetryableStatus(status) {
  if (status === 429 || status === 503 || status === 504) return true;
  if (status >= 500 && status <= 599) return true;
  return false;
}

/**
 * Default logger used when no `options.logger` is supplied.
 *
 * Routes to `console.error` for ERROR, `console.warn` for WARNING, and
 * `console.log` for everything else. Always emits `(level, msg, extra)`.
 *
 * @param {string} level - One of: DEBUG, INFO, WARNING, ERROR.
 * @param {string} msg - Human-readable message.
 * @param {object} [extra] - Optional structured context.
 */
function defaultLogger(level, msg, extra) {
  const tag = `[${level}]`;
  if (level === "ERROR") {
    console.error(tag, msg, extra === undefined ? "" : extra);
  } else if (level === "WARNING") {
    console.warn(tag, msg, extra === undefined ? "" : extra);
  } else {
    console.log(tag, msg, extra === undefined ? "" : extra);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Errors
// ────────────────────────────────────────────────────────────────────────────

/**
 * Thrown by the user's callback (`fn`) to signal that the rotator should
 * treat the current call as a failure and retry/rotate.
 *
 * This is the ONLY error type that triggers rotation when thrown — any
 * other error type propagates immediately without retry.
 */
class RotationError extends Error {
  /**
   * @param {string} message - Human-readable reason for the rotation request.
   * @param {object} [extra] - Optional extra context (e.g. `{ status }`).
   */
  constructor(message, extra) {
    super(message);
    this.name = "RotationError";
    if (extra && typeof extra === "object") {
      for (const k of Object.keys(extra)) {
        this[k] = extra[k];
      }
    }
  }
}

/**
 * Thrown when every key in the pool has been exhausted — i.e. each key hit
 * its `maxRetriesPerKey` retry budget and none succeeded.
 *
 * The error instance carries `stats` (final rotator stats), `lastError`
 * (the last RotationError thrown, if any), `lastStatus` (the last retryable
 * HTTP status, if any), and `keysTried` (total keys in the pool).
 */
class AllKeysExhaustedError extends Error {
  /**
   * @param {string} message - Summary message.
   * @param {object} [extra] - Optional extra context.
   */
  constructor(message, extra) {
    super(message);
    this.name = "AllKeysExhaustedError";
    if (extra && typeof extra === "object") {
      for (const k of Object.keys(extra)) {
        this[k] = extra[k];
      }
    }
  }
}

// ────────────────────────────────────────────────────────────────────────────
// KeyRotator
// ────────────────────────────────────────────────────────────────────────────

/**
 * KeyRotator — manages a pool of API keys and rotates through them when one
 * fails with a retryable error (429 / 503 / 504 / 5xx, or an explicit
 * `RotationError` thrown by the caller).
 */
class KeyRotator {
  /**
   * @param {string[]} keys - Array of API key strings. Must be non-empty.
   * @param {object} [options]
   * @param {number} [options.maxRetriesPerKey=2] - Max attempts per key
   *   before rotating to the next key. `attempt = 1` is the first try, so
   *   `maxRetriesPerKey = 2` means up to 2 calls per key (1 initial + 1 retry).
   * @param {number} [options.retryDelayMs=500] - Milliseconds to sleep between
   *   every retry and every rotation.
   * @param {number} [options.maxFullLoops=3] - Safety net: max number of
   *   complete cycles through all keys before giving up. With 3 keys and
   *   `maxFullLoops=3`, the rotator will try up to 3 × 3 × maxRetriesPerKey
   *   total calls before throwing `AllKeysExhaustedError`. Set to
   *   `Infinity` for truly infinite looping (not recommended — can hang
   *   forever if all keys are genuinely invalid).
   * @param {(level: string, msg: string, extra?: object) => void} [options.logger]
   *   Optional structured logger. If omitted, a default console-based logger
   *   is used.
   */
  constructor(keys, options = {}) {
    if (!Array.isArray(keys)) {
      throw new TypeError("KeyRotator: `keys` must be an array of strings");
    }
    if (keys.length === 0) {
      throw new Error("KeyRotator: `keys` must contain at least one key");
    }
    this._keys = keys.slice();

    this._maxRetriesPerKey =
      typeof options.maxRetriesPerKey === "number"
        ? options.maxRetriesPerKey
        : 2;
    this._retryDelayMs =
      typeof options.retryDelayMs === "number" ? options.retryDelayMs : 500;
    this._maxFullLoops =
      typeof options.maxFullLoops === "number" ? options.maxFullLoops : 3;
    this._logger =
      typeof options.logger === "function" ? options.logger : defaultLogger;

    /** @type {number} */
    this._currentKeyIndex = 0;

    // Stats
    /** @type {Record<string, number>} */
    this._attemptsPerKey = {};
    /** @type {number} */
    this._rotations = 0;
    /** @type {number} */
    this._fullLoopsCompleted = 0;
    /** @type {number} */
    this._totalCalls = 0;
    /** @type {number} */
    this._successes = 0;
    /** @type {number} */
    this._failures = 0;
  }

  /**
   * Returns the current key string.
   * @returns {string}
   */
  getCurrentKey() {
    return this._keys[this._currentKeyIndex];
  }

  /**
   * Returns the current key index (0-based).
   * @returns {number}
   */
  getCurrentKeyIndex() {
    return this._currentKeyIndex;
  }

  /**
   * Returns the total number of keys in the pool.
   * @returns {number}
   */
  getKeyCount() {
    return this._keys.length;
  }

  /**
   * Appends a new API key to the pool. Useful for runtime key addition via
   * the admin UI.
   *
   * @param {string} key - The new API key (non-empty string).
   * @returns {number} New total key count.
   */
  addKey(key) {
    if (typeof key !== "string" || key.length === 0) {
      throw new TypeError(
        "KeyRotator.addKey: `key` must be a non-empty string"
      );
    }
    this._keys.push(key);
    return this._keys.length;
  }

  /**
   * Returns a snapshot of stats.
   *
   * @returns {{
   *   currentKeyIndex: number,
   *   attemptsPerKey: Record<string, number>,
   *   rotations: number,
   *   fullLoopsCompleted: number,
   *   totalCalls: number,
   *   successes: number,
   *   failures: number
   * }}
   */
  getStats() {
    return {
      currentKeyIndex: this._currentKeyIndex,
      attemptsPerKey: { ...this._attemptsPerKey },
      rotations: this._rotations,
      fullLoopsCompleted: this._fullLoopsCompleted,
      totalCalls: this._totalCalls,
      successes: this._successes,
      failures: this._failures,
    };
  }

  /**
   * Internal: bump per-key attempt counter and totalCalls. Called on every
   * FAIL or SUCCESS outcome (not on PROPAGATE — propagating errors abort
   * the rotation entirely and aren't counted as a fail).
   *
   * @private
   */
  _bumpAttempt() {
    this._attemptsPerKey[this._currentKeyIndex] =
      (this._attemptsPerKey[this._currentKeyIndex] || 0) + 1;
    this._totalCalls += 1;
  }

  /**
   * Calls `fn` with the current key, retrying/rotating as needed.
   *
   * Decision matrix for `fn`'s outcome:
   *   - Returns object with numeric `.status` AND status is retryable
   *     (429/503/504/5xx) → FAIL (retry/rotate).
   *   - Returns object with numeric `.status` that is NOT retryable → SUCCESS.
   *   - Returns anything else (no `.status`, non-numeric `.status`, or
   *     non-object) → SUCCESS.
   *   - Throws `RotationError` → FAIL (retry/rotate).
   *   - Throws any other error → PROPAGATE immediately (no retry, no rotation,
   *     no stats update).
   *
   * @template T
   * @param {(key: string, attempt: number) => Promise<T>} fn - The async
   *   callback to invoke. Receives `(key, attempt)` where `attempt` starts at
   *   1 and increments on each retry (resets to 1 on rotation).
   * @returns {Promise<T>} The successful result from `fn`.
   * @throws {AllKeysExhaustedError} When all keys fail.
   */
  async callWithRotation(fn) {
    let attempt = 1;
    let lastReason = "unknown";
    let lastStatus = null;
    let lastError = null;

    // Outer loop: each iteration is one call to `fn`.
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const key = this.getCurrentKey();
      let result = undefined;
      let failed = false;
      let propagateError = null;

      try {
        result = await fn(key, attempt);
      } catch (err) {
        if (err instanceof RotationError) {
          failed = true;
          lastReason = `RotationError: ${err.message}`;
          lastError = err;
          lastStatus =
            typeof err.status === "number" ? err.status : lastStatus;
        } else {
          // PROPAGATE — could be a real bug. Don't rotate, don't touch stats.
          propagateError = err;
        }
      }

      if (propagateError) {
        throw propagateError;
      }

      // If `fn` returned a value (not a FAIL), inspect it to decide
      // SUCCESS vs FAIL based on `.status`.
      if (!failed) {
        if (
          result !== null &&
          result !== undefined &&
          typeof result === "object" &&
          typeof result.status === "number"
        ) {
          if (isRetryableStatus(result.status)) {
            failed = true;
            lastStatus = result.status;
            lastReason = `HTTP ${result.status}`;
          }
        }
      }

      // Stats accounting (skipped only on PROPAGATE).
      this._bumpAttempt();

      if (!failed) {
        this._successes += 1;
        this._logger("DEBUG", "KeyRotator: success", {
          keyIndex: this._currentKeyIndex,
          attempt,
        });
        return result;
      }

      this._failures += 1;

      // FAIL handling — retry on the same key, or rotate (with wrap-around).
      if (attempt < this._maxRetriesPerKey) {
        // Retry on the same key.
        this._logger("INFO", "KeyRotator: retrying", {
          keyIndex: this._currentKeyIndex,
          attempt,
          status: lastStatus,
          willRotate: false,
        });
        await sleep(this._retryDelayMs);
        attempt += 1;
        continue;
      }

      // Retries exhausted on this key — rotate to the next key.
      // CIRCULAR LOOP: if we're at the last key, wrap around to index 0
      // and increment `fullLoopsCompleted`. If we've hit `maxFullLoops`,
      // give up (safety net to avoid infinite loops on genuinely broken
      // setups).
      const atEndOfPool = this._currentKeyIndex + 1 >= this._keys.length;
      if (atEndOfPool) {
        // About to wrap around — check the safety net.
        if (this._fullLoopsCompleted + 1 > this._maxFullLoops) {
          // Safety net tripped — give up.
          const stats = this.getStats();
          const message =
            `All ${this._keys.length} API key(s) exhausted after ` +
            `${this._fullLoopsCompleted} full loop(s). ` +
            `Last failure: ${lastReason}. ` +
            `Stats: ${JSON.stringify(stats)}`;
          this._logger("ERROR", "KeyRotator: all keys exhausted (maxFullLoops reached)", { stats });
          throw new AllKeysExhaustedError(message, {
            stats,
            lastError,
            lastStatus,
            keysTried: this._keys.length,
            fullLoopsCompleted: this._fullLoopsCompleted,
          });
        }
        // Wrap around to index 0.
        const fromIndex = this._currentKeyIndex;
        this._fullLoopsCompleted += 1;
        this._logger("WARNING", "KeyRotator: wrapping around to first key (circular loop)", {
          fromIndex,
          toIndex: 0,
          fullLoopsCompleted: this._fullLoopsCompleted,
          maxFullLoops: this._maxFullLoops,
          reason: lastReason,
        });
        this._currentKeyIndex = 0;
        this._rotations += 1;
        attempt = 1;
        await sleep(this._retryDelayMs);
        continue;
      }

      // Normal rotation: advance to the next key (no wrap-around).
      const fromIndex = this._currentKeyIndex;
      const toIndex = this._currentKeyIndex + 1;
      this._logger("WARNING", "KeyRotator: rotating to next key", {
        fromIndex,
        toIndex,
        reason: lastReason,
      });
      this._currentKeyIndex = toIndex;
      this._rotations += 1;
      attempt = 1;
      await sleep(this._retryDelayMs);
    }
  }
}

export { KeyRotator, RotationError, AllKeysExhaustedError };
