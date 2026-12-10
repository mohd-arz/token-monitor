'use strict';

// Pure helpers shared by the dashboard scripts: formatting, account risk and
// ordering. No DOM access here, so tests/org/dashboard.test.js can load this
// file in a bare VM context.
(function (root) {
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;

  /** @param {unknown} value */
  function timeOf(value) {
    const t = typeof value === 'string' ? Date.parse(value) : NaN;
    return Number.isFinite(t) ? t : null;
  }

  /** 14.6M, 950K, 1.2B. */
  function fmtTokens(n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
    const abs = Math.abs(n);
    if (abs >= 1e9) return `${trim(n / 1e9)}B`;
    if (abs >= 1e6) return `${trim(n / 1e6)}M`;
    if (abs >= 1e3) return `${trim(n / 1e3)}K`;
    return String(Math.round(n));
  }

  function trim(x) {
    const s = Math.abs(x) >= 100 ? x.toFixed(0) : Math.abs(x) >= 10 ? x.toFixed(1) : x.toFixed(2);
    return s.includes('.') ? s.replace(/\.?0+$/, '') : s;
  }

  function fmtPct(n) {
    return typeof n === 'number' && Number.isFinite(n) ? `${Math.round(n)}%` : '—';
  }

  /** "45m", "2h 30m", "3d 4h": a duration, always positive. */
  function fmtDuration(ms) {
    const abs = Math.max(0, Math.abs(ms));
    if (abs < HOUR) return `${Math.max(1, Math.round(abs / MINUTE))}m`;
    if (abs < DAY) {
      const h = Math.floor(abs / HOUR);
      const m = Math.round((abs - h * HOUR) / MINUTE);
      return m && h < 10 ? `${h}h ${m}m` : `${h}h`;
    }
    const d = Math.floor(abs / DAY);
    const h = Math.round((abs - d * DAY) / HOUR);
    return h ? `${d}d ${h}h` : `${d}d`;
  }

  /** "just now", "5m ago", "in 2h 30m". */
  function fmtRelative(t, now) {
    if (t === null || t === undefined) return '—';
    const diff = t - now;
    if (Math.abs(diff) < MINUTE) return 'just now';
    return diff > 0 ? `in ${fmtDuration(diff)}` : `${fmtDuration(diff)} ago`;
  }

  /** "14:20" today, "Fri 06:34" this week, "Dec 22" further out. */
  function fmtWhen(t, now) {
    if (t === null || t === undefined) return '—';
    const date = new Date(t);
    const time = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    if (new Date(now).toDateString() === date.toDateString()) return time;
    if (Math.abs(t - now) < 6 * DAY) return `${date.toLocaleDateString(undefined, { weekday: 'short' })} ${time}`;
    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function fmtMoney(cost) {
    if (!cost || typeof cost.amount !== 'number') return '';
    try {
      return new Intl.NumberFormat(undefined, { style: 'currency', currency: cost.currency || 'USD', maximumFractionDigits: 0 }).format(cost.amount);
    } catch (_) {
      return `${cost.amount} ${cost.currency || ''}`.trim();
    }
  }

  /** Lowercase slug, same rule as the store's slugifyPerson(). */
  function slugify(value) {
    return String(value || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  }

  /** "farhan" → "Farhan", "mary-ann" → "Mary Ann". */
  function nameFromSlug(slug) {
    return String(slug || '').split('-').filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
  }

  /**
   * Length of the account's primary window: Claude's weekly window is 7 days;
   * Cursor's included usage is a billing month ending at resetsAt.
   */
  function windowStart(provider, resetsAt) {
    if (provider === 'cursor') {
      const d = new Date(resetsAt);
      d.setMonth(d.getMonth() - 1);
      return d.getTime();
    }
    return resetsAt - 7 * DAY;
  }

  /**
   * Fraction of the primary window already elapsed, 0–1, or null.
   * @param {any} account overview account row
   */
  function windowElapsed(account, now) {
    const resetsAt = timeOf(account?.observed?.primary?.resetsAt);
    if (resetsAt === null) return null;
    const start = windowStart(account.provider, resetsAt);
    const length = resetsAt - start;
    if (length <= 0) return null;
    return Math.min(1, Math.max(0, (now - start) / length));
  }

  /**
   * The account's projection: workstream A's `projection` field when the hub
   * provides it, otherwise a straight-line estimate from the window average
   * (used % ÷ elapsed time), marked `estimated: true`.
   * @returns {{ projectedUsedAtReset: number | null, runOutAt: number | null, pace: number | null, estimated: boolean } | null}
   */
  function projectionOf(account, now) {
    const primary = account?.observed?.primary;
    const p = account?.projection;
    if (p && typeof p === 'object') {
      return {
        projectedUsedAtReset: typeof p.projectedUsedAtReset === 'number' ? p.projectedUsedAtReset : null,
        runOutAt: timeOf(p.runOutAt),
        pace: typeof p.pace === 'number' ? p.pace : null,
        estimated: false
      };
    }
    if (!primary || typeof primary.usedPercent !== 'number') return null;
    const resetsAt = timeOf(primary.resetsAt);
    const elapsed = windowElapsed(account, now);
    if (resetsAt === null || elapsed === null || elapsed <= 0.02) return null;
    const start = windowStart(account.provider, resetsAt);
    const rate = primary.usedPercent / Math.max(HOUR, now - start); // % per ms
    const used = primary.usedPercent;
    const projected = used + rate * Math.max(0, resetsAt - now);
    const runOut = used >= 100 ? now : rate > 0 ? now + (100 - used) / rate : null;
    return {
      projectedUsedAtReset: Math.round(projected),
      runOutAt: runOut !== null && runOut < resetsAt ? runOut : null,
      pace: Math.round((used / (elapsed * 100)) * 100) / 100,
      estimated: true
    };
  }

  /**
   * Risk level for colour and ordering.
   * out: runs out before reset · tight: projected ≥ 90 % · ok · none: no reading.
   */
  function riskOf(account, now) {
    const primary = account?.observed?.primary;
    if (!primary) return 'none';
    if (primary.usedPercent >= 100) return 'out';
    const projection = projectionOf(account, now);
    if (projection?.runOutAt) return 'out';
    if ((projection?.projectedUsedAtReset ?? primary.usedPercent) >= 90) return 'tight';
    return 'ok';
  }

  /**
   * Board order: soonest projected run-out first, then highest projected use
   * at reset, accounts without readings next, archived last.
   */
  function sortAccounts(accounts, now) {
    const key = (a) => {
      const projection = projectionOf(a, now);
      const runOut = a.observed?.primary?.usedPercent >= 100 ? now : projection?.runOutAt ?? null;
      const projected = projection?.projectedUsedAtReset ?? a.observed?.primary?.usedPercent ?? -1;
      return { archived: a.archived ? 1 : 0, noData: a.observed?.primary ? 0 : 1, runOut, projected };
    };
    return [...accounts].sort((a, b) => {
      const x = key(a);
      const y = key(b);
      if (x.archived !== y.archived) return x.archived - y.archived;
      if (x.noData !== y.noData) return x.noData - y.noData;
      if (x.runOut !== null || y.runOut !== null) {
        if (x.runOut === null) return 1;
        if (y.runOut === null) return -1;
        if (x.runOut !== y.runOut) return x.runOut - y.runOut;
      }
      if (x.projected !== y.projected) return y.projected - x.projected;
      return String(a.displayName).localeCompare(String(b.displayName));
    });
  }

  const PROVIDER_NAMES = { claude: 'Claude', cursor: 'Cursor' };
  const PRIMARY_NAMES = { claude: 'Weekly limit', cursor: 'Included usage' };

  root.OrgCore = {
    MINUTE, HOUR, DAY,
    timeOf, fmtTokens, fmtPct, fmtDuration, fmtRelative, fmtWhen, fmtMoney,
    slugify, nameFromSlug, windowElapsed, projectionOf, riskOf, sortAccounts,
    PROVIDER_NAMES, PRIMARY_NAMES
  };
})(globalThis);
