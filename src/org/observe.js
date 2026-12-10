// @ts-check
'use strict';

const { ORG_PROVIDERS, accountIdFor, slugifyPerson } = require('./store');

/** Tracked-client ids whose tokens are attributed to each org provider's account. */
const ORG_PROVIDER_CLIENTS = /** @type {Record<string, string[]>} */ ({
  claude: ['claude'],
  cursor: ['cursor']
});

/**
 * Providers whose device usage is the whole account's usage, not the PC's own:
 * Cursor's comes from cursor.com, so every PC on a login reports all of it
 * (D19). Their tokens are credited per conversation instead.
 */
const ACCOUNT_WIDE_PROVIDERS = new Set(['cursor']);

/**
 * @typedef {(deviceId: string) => Set<string> | null} ConversationLookup
 *   the Cursor conversations a PC holds locally; null when it has not reported
 * @typedef {(deviceId: string) => import('./agentRoutes').ClaudeDesktopReport | null} ClaudeDesktopLookup
 *   the Claude account of each desktop-app session on a PC (D20); null when it has not reported
 * @typedef {{ kind?: string, label?: string, usedPercent?: number, resetsAt?: string | null }} LimitWindow
 * @typedef {{ usedPercent: number, resetsAt: string | null }} WindowReading
 */

/**
 * The window that decides whether an account runs dry: Claude's unlabelled
 * weekly window (labelled weekly windows are model-scoped extras), Cursor's
 * included-usage pool.
 * @param {string} provider
 * @param {LimitWindow[] | undefined} windows
 * @returns {WindowReading | null}
 */
function primaryWindow(provider, windows) {
  const list = Array.isArray(windows) ? windows : [];
  const match = provider === 'claude'
    ? list.find((w) => w?.kind === 'weekly' && !w.label)
    : list.find((w) => w?.label === 'Included usage');
  return reading(match);
}

/**
 * Claude's 5-hour window. Cursor has none.
 * @param {string} provider
 * @param {LimitWindow[] | undefined} windows
 */
function sessionWindow(provider, windows) {
  if (provider !== 'claude' || !Array.isArray(windows)) return null;
  return reading(windows.find((w) => w?.kind === 'session'));
}

/** @param {LimitWindow | undefined} window @returns {WindowReading | null} */
function reading(window) {
  if (!window || typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) return null;
  return { usedPercent: window.usedPercent, resetsAt: typeof window.resetsAt === 'string' ? window.resetsAt : null };
}

/** @param {unknown} value */
function timeOf(value) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : 0;
}

/**
 * Today's tokens for one provider. A device whose own day has already ended
 * (offline since yesterday) contributes nothing to today.
 * @param {any} device @param {string} provider @param {number} now
 */
function deviceProviderTokens(device, provider, now) {
  return dayEnded(device, now) ? 0 : clientTokens(device, provider);
}

/**
 * A device's cumulative counter for its current day, for one provider.
 * @param {any} device @param {string} provider
 */
function clientTokens(device, provider) {
  const clients = todayOf(device)?.clients || {};
  let total = 0;
  for (const client of ORG_PROVIDER_CLIENTS[provider] || []) total += positive(clients[client]);
  return total;
}

/**
 * Stored hub records keep periods under `periods`; raw ingest payloads (and
 * tests built from the wire example) carry them at the top level.
 * @param {any} device
 */
function todayOf(device) {
  return device?.periods?.today ?? device?.today;
}

/** @param {unknown} value */
function positive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * D20: a device's Claude tokens for its current day, by the account each
 * session ran under according to the desktop app. Usage the desktop app does
 * not list (Claude Code run outside it) goes to `homeAccountKey`: the
 * account of the PC's Claude Code login when it has one, else the account its
 * desktop app used last. That account is listed even at 0, so the PC shows on
 * it. Reads only session keys and token totals (D5).
 * @param {any} device
 * @param {import('./agentRoutes').ClaudeDesktopReport} report
 * @param {string | null} loginAccountKey
 * @returns {Map<string, number>} hashed account key → tokens
 */
function claudeDesktopShares(device, report, loginAccountKey) {
  /** @type {Map<string, number>} */
  const shares = new Map();
  let listed = 0;
  for (const [key, session] of Object.entries(todayOf(device)?.sessions || {})) {
    if (!key.startsWith('claude:')) continue;
    const accountKey = report.sessions.get(key.slice('claude:'.length));
    const tokens = positive(session?.totalTokens);
    if (!accountKey || !tokens) continue;
    shares.set(accountKey, (shares.get(accountKey) || 0) + tokens);
    listed += tokens;
  }
  const homeAccountKey = loginAccountKey || report.currentAccountKey;
  if (homeAccountKey) {
    shares.set(homeAccountKey, (shares.get(homeAccountKey) || 0) + Math.max(0, clientTokens(device, 'claude') - listed));
  }
  return shares;
}

/** @param {any} device @param {number} now */
function dayEnded(device, now) {
  const endsAt = timeOf(device?.periodWindows?.today?.endsAt);
  return Boolean(endsAt && endsAt <= now);
}

/**
 * Today's tokens of the Cursor conversations this PC holds locally. Ids in
 * `claimed` are skipped and the counted ones added to it, so a conversation is
 * credited once per account even if two PCs list it. Reads only session keys
 * and token totals, never titles (D5).
 * @param {any} device @param {Set<string>} localIds @param {Set<string>} [claimed]
 */
function localConversationTokens(device, localIds, claimed = new Set()) {
  const sessions = todayOf(device)?.sessions;
  if (!sessions || typeof sessions !== 'object') return 0;
  let total = 0;
  for (const [key, session] of Object.entries(sessions)) {
    if (!key.startsWith('cursor:')) continue;
    const id = key.slice('cursor:'.length);
    if (!localIds.has(id) || claimed.has(id)) continue;
    const tokens = session?.totalTokens;
    if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) continue;
    claimed.add(id);
    total += tokens;
  }
  return total;
}

/**
 * Tokens a device used itself for one provider today. For account-wide
 * providers that is its own conversations, or null when the PC has not said
 * which conversations are its own.
 * @param {any} device @param {string} provider @param {number} now
 * @param {ConversationLookup} conversations @param {Set<string>} [claimed]
 * @returns {number | null}
 */
function deviceOwnTokens(device, provider, now, conversations, claimed) {
  if (!ACCOUNT_WIDE_PROVIDERS.has(provider)) return deviceProviderTokens(device, provider, now);
  const localIds = conversations(String(device?.deviceId || ''));
  if (!localIds) return null;
  return dayEnded(device, now) ? 0 : localConversationTokens(device, localIds, claimed);
}

/**
 * The person a device belongs to: a manual override, else the part of the
 * device id before "@" when that names a known person (D2).
 * @param {string} deviceId
 * @param {import('./store').OrgDocument} doc
 * @returns {{ personId: string | null, source: 'manual' | 'auto' | null, proposed: string | null }}
 */
function resolveDeviceOwner(deviceId, doc) {
  const manual = doc.deviceOwners[deviceId];
  if (manual && doc.people[manual.personId]) return { personId: manual.personId, source: 'manual', proposed: null };
  const at = deviceId.indexOf('@');
  if (at <= 0) return { personId: null, source: null, proposed: null };
  const slug = slugifyPerson(deviceId.slice(0, at));
  if (!slug) return { personId: null, source: null, proposed: null };
  if (doc.people[slug]) return { personId: slug, source: 'auto', proposed: null };
  return { personId: null, source: null, proposed: slug };
}

/**
 * Builds the live overview (docs/org/CONTRACTS.md "Overview shape") from hub
 * device records and the org document. Pure: no I/O, no clock reads.
 * It reads session keys and token totals for Cursor (D19) and Claude desktop
 * (D20) attribution, never projects or titles (D5).
 * @param {any[]} devices records from hub.getDevices()
 * @param {import('./store').OrgDocument} doc
 * @param {{
 *   now: number, staleAfterMs: number,
 *   cursorConversations?: ConversationLookup, claudeDesktop?: ClaudeDesktopLookup
 * }} options
 */
function buildOverview(devices, doc, { now, staleAfterMs, cursorConversations = () => null, claudeDesktop = () => null }) {
  /** @type {Map<string, any>} */
  const accounts = new Map();
  const unassignedDevices = [];
  const unregisteredPeople = new Set();
  /** @type {any[]} */
  const deviceRows = [];

  /** @param {string} id @param {string} provider @param {string} accountKey */
  function accountEntry(id, provider, accountKey) {
    let entry = accounts.get(id);
    if (!entry) {
      entry = {
        id, provider, accountKey, readings: [], people: new Map(), devices: new Set(), todayTokens: 0,
        // Account-wide providers: the largest total any PC reported, the
        // conversations already credited, and PCs that have not said which are theirs.
        reportedTokens: 0, claimed: new Set(), unreported: new Set()
      };
      accounts.set(id, entry);
    }
    return entry;
  }

  for (const [id, account] of Object.entries(doc.accounts)) accountEntry(id, account.provider, account.accountKey);

  for (const device of devices) {
    const deviceId = String(device?.deviceId || '');
    if (!deviceId) continue;
    const updatedAt = timeOf(device.updatedAt);
    const stale = !updatedAt || now - updatedAt > staleAfterMs;
    const owner = resolveDeviceOwner(deviceId, doc);
    if (!owner.personId) unassignedDevices.push(deviceId);
    if (owner.proposed) unregisteredPeople.add(owner.proposed);

    // Per provider, the account this device is on now: newest reading wins.
    /** @type {Map<string, { id: string, row: any, rowTime: number }>} */
    const current = new Map();
    /** @type {Map<string, number>} */
    const seenPerProvider = new Map();
    const deviceAccountIds = [];
    for (const row of device?.limits?.providers || []) {
      const provider = row?.provider;
      if (!ORG_PROVIDERS.includes(provider) || typeof row.accountKey !== 'string' || !row.accountKey) continue;
      const id = accountIdFor(provider, row.accountKey);
      const entry = accountEntry(id, provider, row.accountKey);
      entry.devices.add(deviceId);
      deviceAccountIds.push(id);
      seenPerProvider.set(provider, (seenPerProvider.get(provider) || 0) + 1);
      const rowTime = timeOf(row.updatedAt) || updatedAt;
      if (!stale) entry.readings.push({ row, rowTime });
      const previous = current.get(provider);
      if (!previous || rowTime > previous.rowTime) current.set(provider, { id, row, rowTime });
    }

    /** @type {Array<{ id: string, own: number | null, ambiguous: boolean }>} */
    const shares = [];
    const desktop = claudeDesktop(deviceId);
    for (const [provider, { id }] of current) {
      // D20: a PC that lists its desktop sessions is credited per session below.
      if (provider === 'claude' && desktop) continue;
      const entry = accounts.get(id);
      const own = deviceOwnTokens(device, provider, now, cursorConversations, entry.claimed);
      if (ACCOUNT_WIDE_PROVIDERS.has(provider)) {
        entry.reportedTokens = Math.max(entry.reportedTokens, deviceProviderTokens(device, provider, now));
        if (own === null) entry.unreported.add(deviceId);
      }
      shares.push({ id, own, ambiguous: (seenPerProvider.get(provider) || 0) > 1 });
    }
    if (desktop) {
      const ended = dayEnded(device, now);
      for (const [accountKey, tokens] of claudeDesktopShares(device, desktop, current.get('claude')?.row.accountKey || null)) {
        const id = accountIdFor('claude', accountKey);
        accountEntry(id, 'claude', accountKey).devices.add(deviceId);
        deviceAccountIds.push(id);
        shares.push({ id, own: ended ? 0 : tokens, ambiguous: false });
      }
    }

    let deviceTokens = 0;
    for (const { id, own, ambiguous } of shares) {
      const entry = accounts.get(id);
      const tokens = own ?? 0;
      deviceTokens += tokens;
      entry.todayTokens += tokens;
      const personKey = owner.personId || `device:${deviceId}`;
      const person = entry.people.get(personKey) || {
        personId: owner.personId, deviceIds: [], todayTokens: 0, ambiguous: false
      };
      person.deviceIds.push(deviceId);
      person.todayTokens += tokens;
      // Their own share is unknown, not zero: it sits in the unmatched row.
      if (own === null) person.unreported = true;
      if (ambiguous) person.ambiguous = true;
      entry.people.set(personKey, person);
    }

    deviceRows.push({
      deviceId,
      personId: owner.personId,
      personSource: owner.source,
      hostname: typeof device.hostname === 'string' ? device.hostname : '',
      platform: typeof device.platform === 'string' ? device.platform : '',
      lastSeenAt: typeof device.updatedAt === 'string' ? device.updatedAt : null,
      stale,
      accountIds: [...new Set(deviceAccountIds)],
      todayTokens: deviceTokens
    });
  }

  const accountRows = [...accounts.values()].map((entry) => {
    const meta = doc.accounts[entry.id];
    entry.readings.sort((/** @type {any} */ a, /** @type {any} */ b) => b.rowTime - a.rowTime);
    const newest = entry.readings[0]?.row;
    const roster = meta?.roster || [];
    if (ACCOUNT_WIDE_PROVIDERS.has(entry.provider)) {
      // Usage no PC claims: conversations on a PC without an updated agent,
      // or Cursor used where no agent runs at all.
      const unmatched = Math.max(0, entry.reportedTokens - entry.todayTokens);
      if (unmatched > 0) {
        entry.people.set('unmatched', { personId: null, deviceIds: [], todayTokens: unmatched, ambiguous: false, unmatched: true });
        entry.todayTokens += unmatched;
      }
    }
    const people = [...entry.people.values()].sort((a, b) => b.todayTokens - a.todayTokens);
    const users = new Set(people.filter((p) => p.personId && p.todayTokens > 0).map((p) => p.personId));
    const unknown = new Set(people.filter((p) => p.personId && p.unreported).map((p) => p.personId));
    const email = newest && typeof newest.accountEmail === 'string' ? newest.accountEmail : '';
    const planLabel = newest ? String(newest.planLabel || newest.accountLabel || '') : '';
    const label = meta?.label || '';
    return {
      id: entry.id,
      provider: entry.provider,
      label,
      displayName: label || email || planLabel || `${entry.provider} ${entry.accountKey.slice(-6)}`,
      plan: meta?.plan || '',
      monthlyCost: meta?.monthlyCost || null,
      roster,
      archived: meta?.archived === true,
      notes: meta?.notes || '',
      observed: newest ? {
        email,
        planLabel,
        updatedAt: new Date(entry.readings[0].rowTime).toISOString(),
        status: typeof newest.status === 'string' ? newest.status : 'unknown',
        source: 'device',
        primary: primaryWindow(entry.provider, newest.windows),
        session: sessionWindow(entry.provider, newest.windows)
      } : null,
      todayTokens: entry.todayTokens,
      people,
      unreportedDeviceIds: [...entry.unreported].sort(),
      devices: [...entry.devices].sort(),
      rosterMismatch: {
        unlistedUsers: [...users].filter((id) => !roster.includes(id)).sort(),
        idleRostered: roster.filter((id) => !users.has(id) && !unknown.has(id))
      }
    };
  });

  accountRows.sort((a, b) => Number(a.archived) - Number(b.archived) || a.provider.localeCompare(b.provider) || a.displayName.localeCompare(b.displayName));

  const people = Object.values(doc.people).map((person) => ({
    ...person,
    deviceIds: deviceRows.filter((d) => d.personId === person.id).map((d) => d.deviceId),
    accountIds: accountRows.filter((a) => a.people.some((p) => p.personId === person.id)).map((a) => a.id)
  })).sort((a, b) => a.name.localeCompare(b.name));

  return {
    generatedAt: new Date(now).toISOString(),
    accounts: accountRows,
    people,
    devices: deviceRows.sort((a, b) => a.deviceId.localeCompare(b.deviceId)),
    unassignedDevices: unassignedDevices.sort(),
    unregisteredPeople: [...unregisteredPeople].sort()
  };
}

module.exports = {
  ACCOUNT_WIDE_PROVIDERS, ORG_PROVIDER_CLIENTS, buildOverview, claudeDesktopShares, clientTokens, deviceOwnTokens,
  deviceProviderTokens, localConversationTokens,
  primaryWindow, resolveDeviceOwner, sessionWindow
};
