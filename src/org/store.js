// @ts-check
'use strict';

const { readJson, writeJsonAtomic } = require('../shared/config');

const ORG_PROVIDERS = /** @type {const} */ (['claude', 'cursor']);
const PERSON_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const MAX_TEXT = 200;
const MAX_NOTES = 2000;

/**
 * @typedef {{ id: string, name: string, active: boolean, createdAt: string }} Person
 * @typedef {{ personId: string, source: 'manual' }} DeviceOwner
 * @typedef {{ amount: number, currency: string }} Money
 * @typedef {{
 *   id: string, provider: string, accountKey: string, label: string, plan: string,
 *   monthlyCost: Money | null, roster: string[], notes: string, archived: boolean, firstSeenAt: string
 * }} Account
 * @typedef {{
 *   version: 1, updatedAt: string,
 *   people: Record<string, Person>,
 *   deviceOwners: Record<string, DeviceOwner>,
 *   accounts: Record<string, Account>
 * }} OrgDocument
 */

class OrgInputError extends Error {
  /** @param {string} message @param {'bad_request' | 'not_found'} [code] */
  constructor(message, code = 'bad_request') {
    super(message);
    this.code = code;
  }
}

/** @param {unknown} value */
function slugifyPerson(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
}

/** @param {unknown} id */
function isPersonId(id) {
  return typeof id === 'string' && PERSON_ID_PATTERN.test(id);
}

/** @param {string} provider @param {string} accountKey */
function accountIdFor(provider, accountKey) {
  return `${provider}:${accountKey}`;
}

/** @param {unknown} accountId */
function parseAccountId(accountId) {
  const text = String(accountId ?? '');
  const index = text.indexOf(':');
  if (index <= 0) return null;
  const provider = text.slice(0, index);
  const accountKey = text.slice(index + 1);
  if (!ORG_PROVIDERS.includes(/** @type {any} */ (provider)) || !accountKey || accountKey.length > 200) return null;
  return { provider, accountKey };
}

/** @param {unknown} value @param {number} max @param {string} field */
function text(value, max, field) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new OrgInputError(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new OrgInputError(`${field} is longer than ${max} characters`);
  return trimmed;
}

/** @param {unknown} value @returns {Money | null} */
function money(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object') throw new OrgInputError('monthlyCost must be an object');
  const { amount, currency } = /** @type {{ amount?: unknown, currency?: unknown }} */ (value);
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0 || amount > 1e6) {
    throw new OrgInputError('monthlyCost.amount must be a non-negative number');
  }
  const code = typeof currency === 'string' && /^[A-Za-z]{3}$/.test(currency) ? currency.toUpperCase() : null;
  if (!code) throw new OrgInputError('monthlyCost.currency must be a 3-letter code');
  return { amount, currency: code };
}

/** @returns {OrgDocument} */
function emptyDocument() {
  return { version: 1, updatedAt: '', people: {}, deviceOwners: {}, accounts: {} };
}

/**
 * Normalizes a persisted document. Invalid entries are dropped rather than
 * failing startup: the file is ours, but it may have been edited by hand.
 * @param {any} raw
 * @returns {OrgDocument}
 */
function normalizeDocument(raw) {
  const doc = emptyDocument();
  if (!raw || typeof raw !== 'object') return doc;
  doc.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : '';
  for (const [id, person] of Object.entries(raw.people || {})) {
    if (!isPersonId(id) || !person || typeof person !== 'object') continue;
    doc.people[id] = {
      id,
      name: typeof person.name === 'string' && person.name.trim() ? person.name.trim().slice(0, MAX_TEXT) : id,
      active: person.active !== false,
      createdAt: typeof person.createdAt === 'string' ? person.createdAt : ''
    };
  }
  for (const [deviceId, owner] of Object.entries(raw.deviceOwners || {})) {
    if (!deviceId || !owner || !doc.people[owner.personId]) continue;
    doc.deviceOwners[deviceId] = { personId: owner.personId, source: 'manual' };
  }
  for (const [id, account] of Object.entries(raw.accounts || {})) {
    const parsed = parseAccountId(id);
    if (!parsed || !account || typeof account !== 'object') continue;
    let monthlyCost;
    try { monthlyCost = money(account.monthlyCost); } catch (_) { monthlyCost = null; }
    doc.accounts[id] = {
      id,
      provider: parsed.provider,
      accountKey: parsed.accountKey,
      label: typeof account.label === 'string' ? account.label.slice(0, MAX_TEXT) : '',
      plan: typeof account.plan === 'string' ? account.plan.slice(0, MAX_TEXT) : '',
      monthlyCost,
      roster: Array.isArray(account.roster) ? [...new Set(account.roster.filter((/** @type {unknown} */ p) => typeof p === 'string' && doc.people[p]))] : [],
      notes: typeof account.notes === 'string' ? account.notes.slice(0, MAX_NOTES) : '',
      archived: account.archived === true,
      firstSeenAt: typeof account.firstSeenAt === 'string' ? account.firstSeenAt : ''
    };
  }
  return doc;
}

/**
 * Org roster store: people, manual device owners and account metadata, kept
 * in its own file beside the hub's device records (D12).
 * @param {{ dataFile: string, now?: () => Date }} options
 */
function createOrgStore({ dataFile, now = () => new Date() }) {
  let doc = normalizeDocument(readJson(dataFile, null));

  /**
   * Applies a mutation to a copy and persists it before it becomes visible, so
   * a failed write leaves the in-memory state untouched.
   * @template T
   * @param {(draft: OrgDocument) => T} mutate
   * @returns {T}
   */
  function update(mutate) {
    const draft = /** @type {OrgDocument} */ (structuredClone(doc));
    const result = mutate(draft);
    draft.updatedAt = now().toISOString();
    writeJsonAtomic(dataFile, draft, 2);
    doc = draft;
    return result;
  }

  /** @param {string} id @param {{ name?: unknown, active?: unknown }} input */
  function upsertPerson(id, input) {
    if (!isPersonId(id)) throw new OrgInputError('person id must be a lowercase slug (a-z, 0-9, -)');
    const name = text(input?.name, MAX_TEXT, 'name');
    if (input?.active !== undefined && typeof input.active !== 'boolean') throw new OrgInputError('active must be a boolean');
    return update((draft) => {
      const previous = draft.people[id];
      const person = {
        id,
        name: name || previous?.name || id,
        active: typeof input?.active === 'boolean' ? input.active : previous?.active ?? true,
        createdAt: previous?.createdAt || now().toISOString()
      };
      draft.people[id] = person;
      return person;
    });
  }

  /** @param {string} id */
  function deletePerson(id) {
    if (!doc.people[id]) throw new OrgInputError('person not found', 'not_found');
    update((draft) => {
      delete draft.people[id];
      for (const [deviceId, owner] of Object.entries(draft.deviceOwners)) {
        if (owner.personId === id) delete draft.deviceOwners[deviceId];
      }
      for (const account of Object.values(draft.accounts)) {
        account.roster = account.roster.filter((personId) => personId !== id);
      }
    });
  }

  /** @param {string} deviceId @param {unknown} personId */
  function setDeviceOwner(deviceId, personId) {
    const device = text(deviceId, MAX_TEXT, 'deviceId');
    if (!device) throw new OrgInputError('deviceId is required');
    if (personId !== null && (typeof personId !== 'string' || !doc.people[personId])) {
      throw new OrgInputError('personId must name an existing person or be null');
    }
    return update((draft) => {
      if (personId === null) {
        delete draft.deviceOwners[device];
        return null;
      }
      const owner = /** @type {DeviceOwner} */ ({ personId, source: 'manual' });
      draft.deviceOwners[device] = owner;
      return owner;
    });
  }

  /** @param {string} accountId @param {Record<string, unknown>} input */
  function updateAccount(accountId, input) {
    const parsed = parseAccountId(accountId);
    if (!parsed) throw new OrgInputError('accountId must be "<claude|cursor>:<accountKey>"');
    if (!input || typeof input !== 'object') throw new OrgInputError('body must be an object');
    /** @type {Partial<Account>} */
    const patch = {};
    if ('label' in input) patch.label = text(input.label, MAX_TEXT, 'label');
    if ('plan' in input) patch.plan = text(input.plan, MAX_TEXT, 'plan');
    if ('notes' in input) patch.notes = text(input.notes, MAX_NOTES, 'notes');
    if ('monthlyCost' in input) patch.monthlyCost = money(input.monthlyCost);
    if ('archived' in input) {
      if (typeof input.archived !== 'boolean') throw new OrgInputError('archived must be a boolean');
      patch.archived = input.archived;
    }
    if ('roster' in input) {
      if (!Array.isArray(input.roster)) throw new OrgInputError('roster must be an array of person ids');
      const unknown = input.roster.find((p) => typeof p !== 'string' || !doc.people[p]);
      if (unknown !== undefined) throw new OrgInputError(`roster names an unknown person: ${String(unknown)}`);
      patch.roster = [...new Set(/** @type {string[]} */ (input.roster))];
    }
    return update((draft) => {
      const account = draft.accounts[accountId] || blankAccount(accountId, parsed.provider, parsed.accountKey);
      Object.assign(account, patch);
      draft.accounts[accountId] = account;
      return account;
    });
  }

  /** @param {string} id @param {string} provider @param {string} accountKey @returns {Account} */
  function blankAccount(id, provider, accountKey) {
    return {
      id, provider, accountKey, label: '', plan: '', monthlyCost: null,
      roster: [], notes: '', archived: false, firstSeenAt: now().toISOString()
    };
  }

  /**
   * Records first sightings of accounts reported by devices. Writes only when
   * something new appears, so steady-state ingests never touch the disk.
   * @param {string[]} accountIds
   */
  function observeAccounts(accountIds) {
    const fresh = accountIds.filter((id) => !doc.accounts[id] && parseAccountId(id));
    if (fresh.length === 0) return false;
    update((draft) => {
      for (const id of fresh) {
        const parsed = /** @type {{ provider: string, accountKey: string }} */ (parseAccountId(id));
        draft.accounts[id] = blankAccount(id, parsed.provider, parsed.accountKey);
      }
    });
    return true;
  }

  return {
    get: () => doc,
    upsertPerson,
    deletePerson,
    setDeviceOwner,
    updateAccount,
    observeAccounts
  };
}

module.exports = {
  ORG_PROVIDERS,
  OrgInputError,
  accountIdFor,
  createOrgStore,
  isPersonId,
  normalizeDocument,
  parseAccountId,
  slugifyPerson
};
