/**
 * Resilience primitives to guarantee fast, predictable responses even when
 * querying multiple torrent and subtitle providers in parallel:
 *
 * 1. CircuitBreaker: temporarily cools down failing/hanging upstreams (default:
 *    3 consecutive failures -> 2 min cooldown -> half-open probe).
 * 2. settleWithSoftDeadline: runs tasks in parallel and returns promptly once
 *    at least one task yields usable data + a short grace window (`graceMs`),
 *    never hanging on slow stragglers up to `overallTimeoutMs`.
 */

export class CircuitBreaker {
  constructor({ failureThreshold = 3, cooldownMs = 120_000 } = {}) {
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.states = new Map();
  }

  canRequest(key) {
    const state = this.states.get(key);
    if (!state) return true;
    if (state.openUntil > 0) {
      if (Date.now() < state.openUntil) {
        return false;
      }
      // Cooldown expired: allow one half-open probe
      state.openUntil = 0;
      state.failures = Math.max(0, this.failureThreshold - 1);
    }
    return true;
  }

  recordSuccess(key) {
    this.states.set(key, {
      failures: 0,
      openUntil: 0,
      lastOkAt: Date.now(),
      lastError: null,
    });
  }

  recordFailure(key, errMsg = "") {
    const prev = this.states.get(key) || {
      failures: 0,
      openUntil: 0,
      lastOkAt: 0,
      lastError: null,
    };
    const failures = prev.failures + 1;
    const openUntil =
      failures >= this.failureThreshold ? Date.now() + this.cooldownMs : 0;

    this.states.set(key, {
      failures,
      openUntil,
      lastOkAt: prev.lastOkAt,
      lastError: String(errMsg || "error").slice(0, 120),
    });
  }

  snapshot() {
    const out = {};
    const now = Date.now();
    for (const [key, st] of this.states.entries()) {
      out[key] = {
        status: st.openUntil > now ? "cooldown" : "healthy",
        failures: st.failures,
        cooldownRemainingSec:
          st.openUntil > now ? Math.ceil((st.openUntil - now) / 1000) : 0,
        lastError: st.lastError,
      };
    }
    return out;
  }
}

/**
 * Runs an array of async `taskFns` (each receiving an `AbortSignal`) in parallel
 * with a fast-return soft deadline:
 * - Resolves immediately when all tasks finish.
 * - As soon as at least one task returns a result satisfying `hasData(result)`,
 *   starts a `graceMs` countdown to collect other fast providers, then resolves
 *   and aborts slow stragglers.
 * - Never exceeds `overallTimeoutMs` total wait time.
 */
export function settleWithSoftDeadline(
  taskFns,
  {
    graceMs = 1200,
    overallTimeoutMs = 4500,
    hasData = (val) => Array.isArray(val) && val.length > 0,
  } = {}
) {
  if (!Array.isArray(taskFns) || taskFns.length === 0) {
    return Promise.resolve([]);
  }

  return new Promise((resolve) => {
    const controller = new AbortController();
    const results = new Array(taskFns.length).fill(null);
    let completedCount = 0;
    let settled = false;
    let graceTimer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      if (graceTimer) clearTimeout(graceTimer);
      controller.abort();
      resolve(results.filter((item) => item !== null));
    };

    const overallTimer = setTimeout(finish, Math.max(200, overallTimeoutMs));
    overallTimer.unref?.();

    taskFns.forEach((fn, index) => {
      Promise.resolve()
        .then(() => fn(controller.signal))
        .then((val) => {
          if (settled) return;
          results[index] = val;
          completedCount += 1;

          if (completedCount >= taskFns.length) {
            finish();
            return;
          }

          if (!graceTimer && hasData(val)) {
            graceTimer = setTimeout(finish, Math.max(100, graceMs));
            graceTimer.unref?.();
          }
        })
        .catch(() => {
          if (settled) return;
          completedCount += 1;
          if (completedCount >= taskFns.length) {
            finish();
          }
        });
    });
  });
}
