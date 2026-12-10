// @ts-check
'use strict';

const { readJson, writeJsonAtomic } = require('../shared/config');
const { ACCOUNT_WIDE_PROVIDERS, ORG_PROVIDER_CLIENTS, claudeDesktopShares, localConversationTokens, resolveDeviceOwner } = require('./observe');
const { percentIncrease, projectPrimary, timeOf, windowChanged } = require('./projection');
const { ORG_PROVIDERS, OrgInputError, accountIdFor, parseAccountId } = require('./store');

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Samples are taken at most this often per account, except on a window reset. */
const SAMPLE_INTERVAL_MS = 5 * MINUTE_MS;
/** An unchanged reading is re-sampled only this often, so idle nights stay small. */
const FLAT_SAMPLE_INTERVAL_MS = 30 * MINUTE_MS;
const MAX_SAMPLES_PER_DAY = 288;
const RETENTION_DAYS = 120;
/** Raw samples kept; older days keep only their rollup. */
const SAMPLE_RETENTION_DAYS = 8;
const API_SAMPLE_DAYS = 7;
const DEFAULT_API_DAYS = 30;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * One limits reading of an account, as stored:
 * `[at, primaryPercent, primaryResetsAt, sessionPercent, sessionResetsAt]`
 * (times in epoch ms, missing values null). Tuples keep the file small.
 * @typedef {[number, number | null, number | null, number | null, number | null]} Sample
 * @typedef {{
 *   tokensByDevice: Record<string, number>,
 *   reportedTokens: number,
 *   maxPrimaryPercent: number | null,
 *   primaryConsumed: number,
 *   sessionCapHits: number
 * }} DayRollup
 * @typedef {{
 *   samples: Sample[],
 *   last: Sample | null,
 *   lastReadingAt: number,
 *   capWindow: number | 'none' | null,
 *   days: Record<string, DayRollup>
 * }} AccountHistory
 * @typedef {{ dayKey: string, tokens: number, accountId: string, desktop?: true }} TokenCursor
 *   `desktop`: on `dayKey` the device's Claude tokens were recorded as per-account snapshots (D20)
 * @typedef {{
 *   version: 1,
 *   updatedAt: string,
 *   accounts: Record<string, AccountHistory>,
 *   cursors: Record<string, Record<string, TokenCursor>>
 * }} HistoryDocument
 */

/** @param {unknown} value */
function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** @param {unknown} value */
function nonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** @param {unknown} raw @returns {Sample | null} */
function normalizeSample(raw) {
  if (!Array.isArray(raw) || finiteOrNull(raw[0]) === null) return null;
  return [raw[0], finiteOrNull(raw[1]), finiteOrNull(raw[2]), finiteOrNull(raw[3]), finiteOrNull(raw[4])];
}

/** @returns {DayRollup} */
function emptyDay() {
  return { tokensByDevice: {}, reportedTokens: 0, maxPrimaryPercent: null, primaryConsumed: 0, sessionCapHits: 0 };
}

/** @returns {AccountHistory} */
function emptyAccount() {
  return { samples: [], last: null, lastReadingAt: 0, capWindow: null, days: {} };
}

/**
 * Normalizes a persisted history file; invalid entries are dropped rather
 * than failing startup.
 * @param {any} raw
 * @returns {HistoryDocument}
 */
function normalizeHistory(raw) {
  /** @type {HistoryDocument} */
  const doc = { version: 1, updatedAt: '', accounts: {}, cursors: {} };
  if (!raw || typeof raw !== 'object') return doc;
  doc.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : '';
  for (const [id, account] of Object.entries(raw.accounts || {})) {
    if (!parseAccountId(id) || !account || typeof account !== 'object') continue;
    const entry = emptyAccount();
    /** @type {unknown[]} */
    const rawSamples = Array.isArray(account.samples) ? account.samples : [];
    entry.samples = /** @type {Sample[]} */ (rawSamples.map(normalizeSample).filter((s) => s !== null))
      .sort((a, b) => a[0] - b[0]);
    entry.last = normalizeSample(account.last);
    entry.lastReadingAt = nonNegative(account.lastReadingAt);
    entry.capWindow = account.capWindow === 'none' ? 'none' : finiteOrNull(account.capWindow);
    for (const [date, day] of Object.entries(account.days || {})) {
      if (!DATE_PATTERN.test(date) || !day || typeof day !== 'object') continue;
      const tokensByDevice = /** @type {Record<string, number>} */ ({});
      for (const [deviceId, tokens] of Object.entries(day.tokensByDevice || {})) {
        if (deviceId && nonNegative(tokens) > 0) tokensByDevice[deviceId] = /** @type {number} */ (tokens);
      }
      entry.days[date] = {
        tokensByDevice,
        reportedTokens: nonNegative(day.reportedTokens),
        maxPrimaryPercent: finiteOrNull(day.maxPrimaryPercent),
        primaryConsumed: nonNegative(day.primaryConsumed),
        sessionCapHits: Math.floor(nonNegative(day.sessionCapHits))
      };
    }
    doc.accounts[id] = entry;
  }
  for (const [deviceId, byProvider] of Object.entries(raw.cursors || {})) {
    if (!deviceId || !byProvider || typeof byProvider !== 'object') continue;
    for (const [provider, cursor] of Object.entries(byProvider)) {
      if (!ORG_PROVIDERS.includes(/** @type {any} */ (provider)) || !cursor || !DATE_PATTERN.test(cursor.dayKey)
        || !parseAccountId(cursor.accountId)) continue;
      (doc.cursors[deviceId] ||= {})[provider] = {
        dayKey: cursor.dayKey, tokens: nonNegative(cursor.tokens), accountId: cursor.accountId,
        ...(cursor.desktop === true ? { desktop: /** @type {const} */ (true) } : {})
      };
    }
  }
  return doc;
}

/**
 * `YYYY-MM-DD` in a time zone. The hub's own zone by default (the process
 * `TZ`), which in an office matches the agents' day keys.
 * @param {string | undefined} timeZone
 */
function createDateKey(timeZone) {
  const format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return {
    timeZone: format.resolvedOptions().timeZone,
    /** @param {number} at */
    of(at) {
      const parts = Object.fromEntries(format.formatToParts(new Date(at)).map((p) => [p.type, p.value]));
      return `${parts.year}-${parts.month}-${parts.day}`;
    }
  };
}

/** Calendar arithmetic on `YYYY-MM-DD` keys. @param {string} date @param {number} days */
function addDays(date, days) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/**
 * Per org provider, the account a device is on now (its newest limits row,
 * as in observe.js) and that provider's cumulative token counter for the
 * device's current day.
 * `tokens` is the device's own usage: for account-wide providers (D19) its own
 * conversations, or null when it has not said which are its own. `reported` is
 * the whole-account total such a device saw, 0 for other providers.
 * A device that lists its Claude desktop sessions (D20) gets one `snapshot`
 * entry per Claude account instead: its cumulative tokens on that account today.
 * @param {any} device
 * @param {import('./observe').ConversationLookup} conversations
 * @param {import('./observe').ClaudeDesktopLookup} [claudeDesktop]
 * @returns {Array<{ provider: string, accountId: string, dayKey: string, tokens: number | null, reported: number, snapshot?: true }>}
 */
function deviceAccountTokens(device, conversations, claudeDesktop = () => null) {
  const dayKey = device?.periodWindows?.today?.key;
  if (typeof dayKey !== 'string' || !DATE_PATTERN.test(dayKey)) return [];
  const deviceTime = timeOf(device?.updatedAt) || 0;
  /** @type {Map<string, { accountId: string, rowTime: number }>} */
  const current = new Map();
  for (const row of device?.limits?.providers || []) {
    const provider = row?.provider;
    if (!ORG_PROVIDERS.includes(provider) || typeof row.accountKey !== 'string' || !row.accountKey) continue;
    const rowTime = timeOf(row.updatedAt) || deviceTime;
    const previous = current.get(provider);
    if (!previous || rowTime > previous.rowTime) current.set(provider, { accountId: accountIdFor(provider, row.accountKey), rowTime });
  }
  const clients = (device?.periods?.today ?? device?.today)?.clients || {};
  const desktop = claudeDesktop(String(device?.deviceId || ''));
  /** @type {ReturnType<typeof deviceAccountTokens>} */
  const desktopEntries = [];
  if (desktop) {
    const loginAccountId = current.get('claude')?.accountId;
    const loginKey = loginAccountId ? /** @type {{ accountKey: string }} */ (parseAccountId(loginAccountId)).accountKey : null;
    current.delete('claude');
    for (const [accountKey, tokens] of claudeDesktopShares(device, desktop, loginKey)) {
      desktopEntries.push({ provider: 'claude', accountId: accountIdFor('claude', accountKey), dayKey, tokens, reported: 0, snapshot: true });
    }
  }
  return [...[...current].map(([provider, { accountId }]) => {
    let clientTokens = 0;
    for (const client of ORG_PROVIDER_CLIENTS[provider] || []) clientTokens += nonNegative(clients[client]);
    if (!ACCOUNT_WIDE_PROVIDERS.has(provider)) return { provider, accountId, dayKey, tokens: clientTokens, reported: 0 };
    const localIds = conversations(String(device?.deviceId || ''));
    return { provider, accountId, dayKey, tokens: localIds ? localConversationTokens(device, localIds) : null, reported: clientTokens };
  }), ...desktopEntries];
}

/** @param {Sample} a @param {Sample} b */
function sameReading(a, b) {
  return a[1] === b[1] && a[2] === b[2] && a[3] === b[3] && a[4] === b[4];
}

/**
 * A window boundary between two samples: a known `resetsAt` moved, or one
 * appeared or disappeared (Claude's 5-hour window has none while idle).
 * @param {number | null} a @param {number | null} b
 */
function boundaryBetween(a, b) {
  return windowChanged(a, b) || (a === null) !== (b === null);
}

/**
 * Per-account history and daily rollups for the org dashboard (workstream A,
 * docs/org/CONTRACTS.md "History"). Fed from the extension tick, never from
 * hub stats listeners; persisted to its own file (D12).
 * @param {{ file: string, timeZone?: string, logger?: Pick<Console, 'error'> }} options
 */
function createOrgHistory({ file, timeZone, logger = console }) {
  let doc = normalizeHistory(readJson(file, null));
  const dates = createDateKey(timeZone);
  let dirty = false;
  let prunedFor = '';

  /** @param {string} id */
  function accountOf(id) {
    return (doc.accounts[id] ||= emptyAccount());
  }

  /** @param {AccountHistory} entry @param {string} date */
  function dayOf(entry, date) {
    return (entry.days[date] ||= emptyDay());
  }

  /**
   * @param {string} id
   * @param {{ primary?: { usedPercent: number, resetsAt: string | null } | null, session?: { usedPercent: number, resetsAt: string | null } | null, updatedAt?: string } | null | undefined} observed
   * @param {number} at
   */
  function recordReading(id, observed, at) {
    const primary = observed?.primary || null;
    const session = observed?.session || null;
    if (!primary && !session) return false;
    let changed = false;
    const today = dates.of(at);

    // Session cap: counted on every tick (not only on samples), once per window.
    if (session && session.usedPercent >= 100) {
      const window = timeOf(session.resetsAt);
      const known = doc.accounts[id]?.capWindow ?? null;
      const counted = known !== null && (window === null
        ? known === 'none' || (typeof known === 'number' && at < known)
        : known === 'none' || !windowChanged(known, window));
      if (!counted) {
        const entry = accountOf(id);
        dayOf(entry, today).sessionCapHits += 1;
        entry.capWindow = window ?? 'none';
        changed = true;
      }
    } else if (session && doc.accounts[id]?.capWindow === 'none') {
      accountOf(id).capWindow = null;
      changed = true;
    }

    /** @type {Sample} */
    const sample = [at, primary ? primary.usedPercent : null, primary ? timeOf(primary.resetsAt) : null,
      session ? session.usedPercent : null, session ? timeOf(session.resetsAt) : null];
    const readingAt = timeOf(observed?.updatedAt) || at;
    const last = doc.accounts[id]?.last || null;
    if (last) {
      const boundary = boundaryBetween(last[2], sample[2]) || boundaryBetween(last[4], sample[4]);
      const fresh = readingAt > (doc.accounts[id]?.lastReadingAt || 0);
      const due = at - last[0] >= (sameReading(last, sample) ? FLAT_SAMPLE_INTERVAL_MS : SAMPLE_INTERVAL_MS);
      if (!boundary && !(fresh && due)) return changed;
      if (at <= last[0]) return changed;
    }
    const entry = accountOf(id);
    const takenToday = entry.samples.filter((s) => s[0] >= at - DAY_MS && dates.of(s[0]) === today).length;
    if (takenToday >= MAX_SAMPLES_PER_DAY) return changed;

    const day = dayOf(entry, today);
    if (sample[1] !== null) {
      day.maxPrimaryPercent = Math.max(day.maxPrimaryPercent ?? sample[1], sample[1]);
      if (last && last[1] !== null) {
        day.primaryConsumed += percentIncrease({ percent: last[1], resetsAt: last[2] }, { percent: sample[1], resetsAt: sample[2] });
      }
    }
    entry.samples.push(sample);
    entry.last = sample;
    entry.lastReadingAt = readingAt;
    return true;
  }

  /**
   * Adds each device's token growth since the last tick to the account it is
   * on now. Device `today` counters are cumulative per device-day, so the sum
   * of deltas equals the max per device per day key, and a device that
   * switches accounts mid-day splits its day between them correctly.
   *
   * Claude on a device that lists its desktop sessions (D20) is recorded per
   * account as the day's largest snapshot instead: its sessions belong to
   * their accounts for good, and a session the hub learns about a minute late
   * moves from the PC's home account to its own without being counted twice
   * when both are the same account. Once a device-day is recorded that way, a
   * tick without its desktop report (a restarted hub) records nothing for it
   * rather than counting the whole day again through the running counter.
   * @param {any[]} devices @param {string} cutoff
   * @param {import('./observe').ConversationLookup} conversations
   * @param {import('./observe').ClaudeDesktopLookup} claudeDesktop
   */
  function recordTokens(devices, cutoff, conversations, claudeDesktop) {
    let changed = false;
    for (const device of devices) {
      const deviceId = typeof device?.deviceId === 'string' ? device.deviceId : '';
      if (!deviceId) continue;
      for (const { provider, accountId, dayKey, tokens, reported, snapshot } of deviceAccountTokens(device, conversations, claudeDesktop)) {
        if (dayKey < cutoff) continue;
        if (snapshot) {
          const day = dayOf(accountOf(accountId), dayKey);
          if ((tokens || 0) > (day.tokensByDevice[deviceId] || 0)) {
            day.tokensByDevice[deviceId] = tokens || 0;
            changed = true;
          }
          const mark = doc.cursors[deviceId]?.[provider];
          if (!mark?.desktop || mark.dayKey !== dayKey) {
            (doc.cursors[deviceId] ||= {})[provider] = { dayKey, tokens: 0, accountId, desktop: true };
            changed = true;
          }
          continue;
        }
        if (doc.cursors[deviceId]?.[provider]?.desktop && doc.cursors[deviceId][provider].dayKey === dayKey) continue;
        if (reported > (doc.accounts[accountId]?.days[dayKey]?.reportedTokens || 0)) {
          dayOf(accountOf(accountId), dayKey).reportedTokens = reported;
          changed = true;
        }
        if (tokens === null) continue;
        const cursor = doc.cursors[deviceId]?.[provider];
        if (cursor && cursor.dayKey > dayKey) continue;
        const sameDay = cursor?.dayKey === dayKey;
        const delta = tokens - (sameDay ? cursor.tokens : 0);
        if (delta <= 0 && sameDay && cursor.accountId === accountId) continue;
        if (delta > 0) {
          const day = dayOf(accountOf(accountId), dayKey);
          day.tokensByDevice[deviceId] = (day.tokensByDevice[deviceId] || 0) + delta;
        }
        (doc.cursors[deviceId] ||= {})[provider] = {
          dayKey, tokens: Math.max(tokens, sameDay ? cursor.tokens : 0), accountId
        };
        changed = true;
      }
    }
    return changed;
  }

  /** Retention: 120 days of rollups, 8 days of samples. Runs once per hub day. @param {number} at @param {string} cutoff */
  function prune(at, cutoff) {
    const today = dates.of(at);
    if (prunedFor === today) return false;
    prunedFor = today;
    let changed = false;
    const sampleCutoff = at - SAMPLE_RETENTION_DAYS * DAY_MS;
    for (const [id, entry] of Object.entries(doc.accounts)) {
      for (const date of Object.keys(entry.days)) {
        if (date < cutoff) { delete entry.days[date]; changed = true; }
      }
      const kept = entry.samples.filter((s) => s[0] >= sampleCutoff);
      if (kept.length !== entry.samples.length) { entry.samples = kept; changed = true; }
      if (!Object.keys(entry.days).length && !entry.samples.length && (!entry.last || entry.last[0] < at - RETENTION_DAYS * DAY_MS)) {
        delete doc.accounts[id];
        changed = true;
      }
    }
    for (const [deviceId, byProvider] of Object.entries(doc.cursors)) {
      for (const [provider, cursor] of Object.entries(byProvider)) {
        if (cursor.dayKey < cutoff) { delete byProvider[provider]; changed = true; }
      }
      if (!Object.keys(byProvider).length) delete doc.cursors[deviceId];
    }
    return changed;
  }

  function flush() {
    if (!dirty) return;
    try {
      writeJsonAtomic(file, doc, 0);
      dirty = false;
    } catch (error) {
      // Memory keeps the data; the next tick retries the write.
      logger.error('Org history write failed:', error);
    }
  }

  /**
   * One extension tick: samples limits, accrues tokens, prunes, and writes the
   * file only when something changed.
   * @param {{
   *   at: number, devices: any[], accounts: Array<{ id: string, observed: any }>,
   *   cursorConversations?: import('./observe').ConversationLookup,
   *   claudeDesktop?: import('./observe').ClaudeDesktopLookup
   * }} input
   * @returns {boolean} whether anything changed
   */
  function tick({ at, devices, accounts, cursorConversations = () => null, claudeDesktop = () => null }) {
    const cutoff = addDays(dates.of(at), -(RETENTION_DAYS - 1));
    let changed = prune(at, cutoff);
    for (const account of accounts) {
      if (parseAccountId(account.id) && recordReading(account.id, account.observed, at)) changed = true;
    }
    if (recordTokens(devices, cutoff, cursorConversations, claudeDesktop)) changed = true;
    if (changed) {
      doc.updatedAt = new Date(at).toISOString();
      dirty = true;
    }
    flush();
    return changed;
  }

  /** @param {string} accountId @param {number} since */
  function samplesSince(accountId, since) {
    return (doc.accounts[accountId]?.samples || []).filter((s) => s[0] >= since);
  }

  /**
   * Session-cap hits over the last `days` hub days including today; null for
   * providers without a 5-hour window.
   * @param {string} accountId @param {number} at @param {number} [days]
   */
  function sessionCapHits(accountId, at, days = 7) {
    if (!accountId.startsWith('claude:')) return null;
    const from = addDays(dates.of(at), -(days - 1));
    let hits = 0;
    for (const [date, day] of Object.entries(doc.accounts[accountId]?.days || {})) {
      if (date >= from) hits += day.sessionCapHits;
    }
    return hits;
  }

  /**
   * Adds `projection` and `sessionCapHits7d` to every overview account.
   * @param {{ accounts: any[] }} overview @param {number} at
   */
  function decorate(overview, at) {
    for (const account of overview.accounts) {
      const samples = samplesSince(account.id, at - SAMPLE_RETENTION_DAYS * DAY_MS)
        .map((s) => ({ at: s[0], percent: s[1], resetsAt: s[2] }));
      account.projection = projectPrimary({ provider: account.provider, current: account.observed?.primary, samples, now: at });
      account.sessionCapHits7d = sessionCapHits(account.id, at);
    }
  }

  /**
   * `GET /admin/api/history` body.
   * @param {URLSearchParams} params
   * @param {import('./store').OrgDocument} orgDoc
   * @param {number} at
   */
  function query(params, orgDoc, at) {
    const accountId = params.get('accountId') || '';
    const parsed = parseAccountId(accountId);
    if (!parsed) throw new OrgInputError('accountId must be "<claude|cursor>:<accountKey>"');
    const rawDays = params.get('days');
    const days = rawDays === null || rawDays === '' ? DEFAULT_API_DAYS : Number(rawDays);
    if (!Number.isInteger(days) || days < 1 || days > RETENTION_DAYS) {
      throw new OrgInputError(`days must be an integer from 1 to ${RETENTION_DAYS}`);
    }
    const entry = doc.accounts[accountId];
    if (!entry && !orgDoc.accounts[accountId]) throw new OrgInputError('account not found', 'not_found');

    const hasSession = parsed.provider === 'claude';
    const today = dates.of(at);
    const rows = [];
    for (let offset = days - 1; offset >= 0; offset -= 1) {
      const date = addDays(today, -offset);
      const day = entry?.days[date] || emptyDay();
      /** @type {Record<string, number>} */
      const tokensByPerson = {};
      let tokens = 0;
      let unassignedTokens = 0;
      for (const [deviceId, count] of Object.entries(day.tokensByDevice)) {
        tokens += count;
        // Attribution uses today's device → person mapping, so a manager's
        // correction also fixes past days.
        const { personId } = resolveDeviceOwner(deviceId, orgDoc);
        if (personId) tokensByPerson[personId] = (tokensByPerson[personId] || 0) + count;
        else unassignedTokens += count;
      }
      // Account-wide usage no PC claimed as its own conversations (D19).
      const unmatchedTokens = Math.max(0, day.reportedTokens - tokens);
      tokens += unmatchedTokens;
      unassignedTokens += unmatchedTokens;
      rows.push({
        date,
        tokens,
        unmatchedTokens,
        tokensByPerson,
        tokensByDevice: { ...day.tokensByDevice },
        unassignedTokens,
        maxPrimaryPercent: day.maxPrimaryPercent,
        primaryConsumed: Math.round(day.primaryConsumed * 100) / 100,
        sessionCapHits: hasSession ? day.sessionCapHits : null
      });
    }

    const samples = samplesSince(accountId, at - API_SAMPLE_DAYS * DAY_MS).map((s) => ({
      at: new Date(s[0]).toISOString(),
      primaryPercent: s[1],
      primaryResetsAt: s[2] === null ? null : new Date(s[2]).toISOString(),
      sessionPercent: s[3],
      sessionResetsAt: s[4] === null ? null : new Date(s[4]).toISOString()
    }));

    return { accountId, generatedAt: new Date(at).toISOString(), timeZone: dates.timeZone, days: rows, samples };
  }

  return {
    tick,
    decorate,
    query,
    sessionCapHits,
    get: () => doc
  };
}

module.exports = {
  MAX_SAMPLES_PER_DAY,
  RETENTION_DAYS,
  SAMPLE_INTERVAL_MS,
  addDays,
  createOrgHistory,
  deviceAccountTokens,
  normalizeHistory
};
