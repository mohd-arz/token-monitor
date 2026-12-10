// @ts-check
'use strict';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Two `resetsAt` readings within this distance name the same window (APIs jitter by seconds). */
const WINDOW_TOLERANCE_MS = HOUR_MS;
/** Burn rates need at least this much sample history to mean anything. */
const MIN_RATE_SPAN_MS = HOUR_MS;
/** Below this elapsed share of a window, `pace` is noise and reported as null. */
const MIN_PACE_ELAPSED_PERCENT = 1;

/**
 * @typedef {{ at: number, percent: number, resetsAt: number | null }} PercentPoint
 * @typedef {'window' | '24h' | 'window-average' | 'none'} RateBasis
 * @typedef {{
 *   usedPercent: number,
 *   resetsAt: string | null,
 *   windowStartsAt: string | null,
 *   elapsedPercent: number | null,
 *   pace: number | null,
 *   burnRatePerHour: number | null,
 *   basis: RateBasis,
 *   projectedUsedAtReset: number | null,
 *   runOutAt: string | null
 * }} Projection
 */

/** @param {unknown} value @returns {number | null} */
function timeOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : null;
}

/**
 * True when two known `resetsAt` values name different windows. Unknown
 * (null) values never prove a change on their own.
 * @param {number | null} a @param {number | null} b
 */
function windowChanged(a, b) {
  return a !== null && b !== null && Math.abs(a - b) > WINDOW_TOLERANCE_MS;
}

/**
 * Percentage points consumed between two readings of one limit window. A
 * window change means the meter restarted from 0, so everything shown after it
 * was consumed since. A drop without a known window change is a reset only
 * when either reading lacks `resetsAt`; with the same known window it is a
 * provider-side correction and counts as nothing.
 * @param {{ percent: number, resetsAt: number | null }} previous
 * @param {{ percent: number, resetsAt: number | null }} next
 */
function percentIncrease(previous, next) {
  if (windowChanged(previous.resetsAt, next.resetsAt)) return Math.max(0, next.percent);
  if (next.percent < previous.percent) {
    return previous.resetsAt === null || next.resetsAt === null ? Math.max(0, next.percent) : 0;
  }
  return next.percent - previous.percent;
}

/**
 * When the primary window that ends at `resetsAt` began: Claude's weekly
 * window is 7 days; Cursor's included usage is one billing month.
 * @param {string} provider @param {number} resetsAt
 */
function windowStartFor(provider, resetsAt) {
  if (provider === 'cursor') {
    // One calendar month back, clamped to the shorter month (Dec 31 → Nov 30).
    const end = new Date(resetsAt);
    const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 0)).getUTCDate();
    const start = new Date(end);
    start.setUTCDate(1);
    start.setUTCMonth(end.getUTCMonth() - 1);
    start.setUTCDate(Math.min(end.getUTCDate(), lastDay));
    return start.getTime();
  }
  return resetsAt - 7 * DAY_MS;
}

/** @param {number} value @param {number} digits */
function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * Burn rate in percentage points per hour, from the best evidence available:
 * samples of the current window, else the last 24 h of samples (across a
 * reset), else the window's average since it started.
 * @param {{ points: PercentPoint[], current: PercentPoint, startsAt: number | null, now: number }} input
 * @returns {{ rate: number | null, basis: RateBasis }}
 */
function burnRate({ points, current, startsAt, now }) {
  const inWindow = points.filter((p) => p.at <= now
    && (startsAt === null || p.at >= startsAt)
    && !windowChanged(p.resetsAt, current.resetsAt));
  if (inWindow.length && now - inWindow[0].at >= MIN_RATE_SPAN_MS) {
    const first = inWindow[0];
    return { rate: Math.max(0, current.percent - first.percent) / ((now - first.at) / HOUR_MS), basis: 'window' };
  }

  const recent = points.filter((p) => p.at >= now - DAY_MS && p.at <= now);
  if (recent.length && now - recent[0].at >= MIN_RATE_SPAN_MS) {
    let consumed = 0;
    const series = [...recent, current];
    for (let i = 1; i < series.length; i += 1) consumed += percentIncrease(series[i - 1], series[i]);
    return { rate: consumed / ((now - recent[0].at) / HOUR_MS), basis: '24h' };
  }

  if (startsAt !== null && now - startsAt >= MIN_RATE_SPAN_MS) {
    return { rate: Math.max(0, current.percent) / ((now - startsAt) / HOUR_MS), basis: 'window-average' };
  }
  return { rate: null, basis: 'none' };
}

/**
 * Projects an account's primary window (weekly for Claude, included usage for
 * Cursor) to its reset. Pure: callers pass the clock.
 *
 * - `pace` = used % ÷ elapsed % of the window (1 = on track to finish exactly
 *   at reset; null until 1 % of the window has elapsed).
 * - `runOutAt` is null when the account does not reach 100 % before reset;
 *   an account already at 100 % reports `now`.
 * @param {{
 *   provider: string,
 *   current: { usedPercent: number, resetsAt: string | null } | null | undefined,
 *   samples: Array<{ at: number, percent: number | null, resetsAt: number | null }>,
 *   now: number
 * }} input
 * @returns {Projection | null}
 */
function projectPrimary({ provider, current, samples, now }) {
  if (!current || typeof current.usedPercent !== 'number' || !Number.isFinite(current.usedPercent)) return null;
  const used = current.usedPercent;
  const resetsAt = timeOf(current.resetsAt);
  const startsAt = resetsAt === null ? null : windowStartFor(provider, resetsAt);
  const points = /** @type {PercentPoint[]} */ (samples
    .filter((s) => typeof s.percent === 'number' && Number.isFinite(s.percent))
    .sort((a, b) => a.at - b.at));
  const currentPoint = { at: now, percent: used, resetsAt };
  const { rate, basis } = burnRate({ points, current: currentPoint, startsAt, now });

  let elapsedPercent = null;
  if (resetsAt !== null && startsAt !== null && resetsAt > startsAt) {
    elapsedPercent = Math.min(100, Math.max(0, ((now - startsAt) / (resetsAt - startsAt)) * 100));
  }
  const pace = elapsedPercent !== null && elapsedPercent >= MIN_PACE_ELAPSED_PERCENT ? used / elapsedPercent : null;

  let projectedUsedAtReset = null;
  let runOutAt = null;
  if (used >= 100) {
    runOutAt = now;
    projectedUsedAtReset = resetsAt === null || rate === null ? null : used + rate * (Math.max(0, resetsAt - now) / HOUR_MS);
  } else if (resetsAt !== null && rate !== null) {
    const hoursLeft = Math.max(0, resetsAt - now) / HOUR_MS;
    projectedUsedAtReset = used + rate * hoursLeft;
    if (rate > 0) {
      const outAt = now + ((100 - used) / rate) * HOUR_MS;
      if (outAt < resetsAt) runOutAt = outAt;
    }
  }

  return {
    usedPercent: used,
    resetsAt: resetsAt === null ? null : new Date(resetsAt).toISOString(),
    windowStartsAt: startsAt === null ? null : new Date(startsAt).toISOString(),
    elapsedPercent: elapsedPercent === null ? null : round(elapsedPercent, 1),
    pace: pace === null ? null : round(pace, 2),
    burnRatePerHour: rate === null ? null : round(rate, 3),
    basis,
    projectedUsedAtReset: projectedUsedAtReset === null ? null : round(projectedUsedAtReset, 1),
    runOutAt: runOutAt === null ? null : new Date(Math.floor(runOutAt)).toISOString()
  };
}

module.exports = { WINDOW_TOLERANCE_MS, percentIncrease, projectPrimary, timeOf, windowChanged, windowStartFor };
