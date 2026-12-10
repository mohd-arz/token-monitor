// @ts-check
'use strict';

const { ORG_PROVIDERS, accountIdFor, slugifyPerson } = require('./store');

/** Tracked-client ids whose tokens are attributed to each org provider's account. */
const ORG_PROVIDER_CLIENTS = /** @type {Record<string, string[]>} */ ({
  claude: ['claude'],
  cursor: ['cursor']
});

/**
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
  const endsAt = timeOf(device?.periodWindows?.today?.endsAt);
  if (endsAt && endsAt <= now) return 0;
  // Stored hub records keep periods under `periods`; raw ingest payloads (and
  // tests built from the wire example) carry them at the top level.
  const today = device?.periods?.today ?? device?.today;
  const clients = today?.clients || {};
  let total = 0;
  for (const client of ORG_PROVIDER_CLIENTS[provider] || []) {
    const value = clients[client];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) total += value;
  }
  return total;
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
 * This is the only org code that reads the upstream wire shape, and it never
 * reads sessions, projects or titles (D5).
 * @param {any[]} devices records from hub.getDevices()
 * @param {import('./store').OrgDocument} doc
 * @param {{ now: number, staleAfterMs: number }} options
 */
function buildOverview(devices, doc, { now, staleAfterMs }) {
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
      entry = { id, provider, accountKey, readings: [], people: new Map(), devices: new Set(), todayTokens: 0 };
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

    let deviceTokens = 0;
    for (const [provider, { id }] of current) {
      const tokens = deviceProviderTokens(device, provider, now);
      deviceTokens += tokens;
      const entry = accounts.get(id);
      entry.todayTokens += tokens;
      const personKey = owner.personId || `device:${deviceId}`;
      const person = entry.people.get(personKey) || {
        personId: owner.personId, deviceIds: [], todayTokens: 0, ambiguous: false
      };
      person.deviceIds.push(deviceId);
      person.todayTokens += tokens;
      if ((seenPerProvider.get(provider) || 0) > 1) person.ambiguous = true;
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
    const people = [...entry.people.values()].sort((a, b) => b.todayTokens - a.todayTokens);
    const users = new Set(people.filter((p) => p.personId && p.todayTokens > 0).map((p) => p.personId));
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
      devices: [...entry.devices].sort(),
      rosterMismatch: {
        unlistedUsers: [...users].filter((id) => !roster.includes(id)).sort(),
        idleRostered: roster.filter((id) => !users.has(id))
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

module.exports = { ORG_PROVIDER_CLIENTS, buildOverview, primaryWindow, resolveDeviceOwner, sessionWindow };
