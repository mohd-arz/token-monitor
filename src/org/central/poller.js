// @ts-check
'use strict';

const { accountIdFor, parseAccountId } = require('../store');
const { CENTRAL_KINDS } = require('./fetchers');

const POLL_INTERVAL_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;
const POLL_TIMEOUT_MS = 60_000;

/**
 * @typedef {import('./fetchers').CentralFetcher} CentralFetcher
 * @typedef {keyof typeof CENTRAL_KINDS} CentralKind
 * @typedef {{ code: string, message: string, actualAccountId?: string, organizationChoices?: unknown[] }} PollError
 * @typedef {{ row: any, at: number }} CentralReading
 * @typedef {{
 *   lastOkAt: number | null, lastError: PollError | null, lastErrorAt: number | null,
 *   failures: number, nextPollAt: number | null, reading: CentralReading | null,
 *   controller: AbortController | null
 * }} SourceState
 * @typedef {{ ok: true, accountId: string, row: any, secret: string } | { ok: false, error: PollError, secret: string }} ProbeResult
 */

/** Short, secret-free text for a provider status the manager can act on. */
const STATUS_MESSAGES = /** @type {Record<string, string>} */ ({
  unauthorized: 'The provider rejected this session (expired or signed out). Paste a fresh one.',
  notConfigured: 'No usable session is configured.',
  sourceRateLimited: 'The provider is rate-limiting requests from this hub; retrying later.',
  rateLimited: 'The provider is rate-limiting requests from this hub; retrying later.',
  timeout: 'The provider did not answer in time; retrying later.'
});

/** @param {any} error @returns {PollError} */
function errorFrom(error) {
  if (error?.code === 'CLAUDE_WEB_ORGANIZATION_SELECTION_REQUIRED') {
    return {
      code: 'organization_required',
      message: 'This Claude login belongs to several organizations; choose one with organizationId.',
      organizationChoices: Array.isArray(error.organizationChoices) ? error.organizationChoices : []
    };
  }
  if (error?.code === 'CLAUDE_WEB_SOURCE_CHALLENGE') {
    return { code: 'unavailable', message: 'claude.ai answered with a Cloudflare challenge; retrying later.' };
  }
  const code = typeof error?.status === 'string' ? error.status : 'unavailable';
  return { code, message: STATUS_MESSAGES[code] || String(error?.message || 'The provider could not be reached.') };
}

/**
 * Checks a fetched row against the account it is meant to read.
 * @param {any} row @param {string} provider @param {string | null} expectedAccountId
 * @returns {{ ok: true, accountId: string } | { ok: false, error: PollError }}
 */
function checkRow(row, provider, expectedAccountId) {
  if (!row || typeof row !== 'object' || row.provider !== provider) {
    return { ok: false, error: { code: 'unavailable', message: 'The provider returned no reading for this session.' } };
  }
  if (row.status !== 'ok') return { ok: false, error: errorFrom({ status: row.status || 'unavailable' }) };
  if (typeof row.accountKey !== 'string' || !row.accountKey) {
    return { ok: false, error: { code: 'identity_unavailable', message: 'The provider did not say which account this session belongs to.' } };
  }
  const accountId = accountIdFor(provider, row.accountKey);
  if (expectedAccountId && accountId !== expectedAccountId) {
    return {
      ok: false,
      error: {
        code: 'account_mismatch',
        message: 'This session belongs to a different account than the one it was pasted for; it is not used.',
        actualAccountId: accountId
      }
    };
  }
  return { ok: true, accountId };
}

/**
 * Polls each configured account's pasted session every five minutes through
 * the upstream fetchers, backing off exponentially on failure and stopping on
 * an account mismatch until the session is replaced.
 * @param {{
 *   credentials: ReturnType<typeof import('./credentials').createCentralCredentials>,
 *   fetchers: Record<CentralKind, CentralFetcher>,
 *   transport: typeof fetch,
 *   now?: () => number,
 *   intervalMs?: number,
 *   maxBackoffMs?: number,
 *   pollTimeoutMs?: number,
 *   logger?: Pick<Console, 'warn' | 'error'>
 * }} options
 */
function createCentralPoller({
  credentials, fetchers, transport, now = () => Date.now(),
  intervalMs = POLL_INTERVAL_MS, maxBackoffMs = MAX_BACKOFF_MS, pollTimeoutMs = POLL_TIMEOUT_MS, logger = console
}) {
  /** @type {Map<string, SourceState>} */
  const states = new Map();
  /** Provider identity caches, shared across polls like the desktop runtime's. */
  const runtimeState = new Map();
  let stopped = false;

  /** @param {string} accountId @returns {SourceState} */
  function stateOf(accountId) {
    let state = states.get(accountId);
    if (!state) {
      state = { lastOkAt: null, lastError: null, lastErrorAt: null, failures: 0, nextPollAt: 0, reading: null, controller: null };
      states.set(accountId, state);
    }
    return state;
  }

  /**
   * One fetch through the upstream provider, bounded by pollTimeoutMs.
   * @param {{ kind: CentralKind, secret: string, organizationId: string }} source
   * @param {AbortSignal} signal
   * @param {(previous: string, renewed: string) => boolean} onSecretRenewed
   */
  async function fetchRow(source, signal, onSecretRenewed) {
    const fetcher = fetchers[source.kind];
    return fetcher({
      secret: source.secret,
      organizationId: source.organizationId,
      transport,
      signal: AbortSignal.any([signal, AbortSignal.timeout(pollTimeoutMs)]),
      now,
      runtimeState,
      onSecretRenewed,
      logger
    });
  }

  /**
   * Reads a session that is not stored yet, for the routes to verify it
   * before keeping it. A renewed session comes back in `secret`.
   * @param {{ kind: CentralKind, secret: string, organizationId: string, expectedAccountId: string | null }} input
   * @returns {Promise<ProbeResult>}
   */
  async function probe({ kind, secret, organizationId, expectedAccountId }) {
    let current = secret;
    const onSecretRenewed = (/** @type {string} */ previous, /** @type {string} */ renewed) => {
      if (previous !== current) return false;
      current = renewed;
      return true;
    };
    let row;
    try {
      row = await fetchRow({ kind, secret, organizationId }, new AbortController().signal, onSecretRenewed);
    } catch (error) {
      return { ok: false, error: errorFrom(error), secret: current };
    }
    const checked = checkRow(row, CENTRAL_KINDS[kind], expectedAccountId);
    return checked.ok ? { ok: true, accountId: checked.accountId, row, secret: current } : { ok: false, error: checked.error, secret: current };
  }

  /** @param {string} accountId @param {any} row @param {number} at */
  function accept(accountId, row, at) {
    const state = stateOf(accountId);
    state.reading = { row, at: Date.parse(row.updatedAt) || at };
    state.lastOkAt = at;
    state.lastError = null;
    state.lastErrorAt = null;
    state.failures = 0;
    state.nextPollAt = at + intervalMs;
  }

  /** @param {string} accountId @param {PollError} error @param {number} at */
  function fail(accountId, error, at) {
    const state = stateOf(accountId);
    state.lastError = error;
    state.lastErrorAt = at;
    state.failures += 1;
    // A session that reads another account will keep reading it: stop until
    // the manager replaces or removes it.
    state.nextPollAt = error.code === 'account_mismatch'
      ? null
      : at + Math.min(intervalMs * 2 ** state.failures, maxBackoffMs);
  }

  /** @param {string} accountId */
  async function poll(accountId) {
    const source = credentials.get(accountId);
    const parsed = parseAccountId(accountId);
    if (!source || !parsed) return;
    const state = stateOf(accountId);
    const controller = new AbortController();
    state.controller = controller;
    const onSecretRenewed = (/** @type {string} */ previous, /** @type {string} */ renewed) => {
      try {
        return credentials.renew(accountId, previous, renewed);
      } catch (error) {
        logger.error(`Org central polling: could not store a renewed session for ${accountId}:`, /** @type {Error} */ (error).message);
        return false;
      }
    };
    try {
      let row;
      /** @type {PollError | null} */
      let error = null;
      try {
        row = await fetchRow(source, controller.signal, onSecretRenewed);
      } catch (thrown) {
        error = errorFrom(thrown);
      }
      // Removed, replaced (both go through forget) or stopped while in flight:
      // the result no longer belongs to this account's state.
      if (stopped || controller.signal.aborted) return;
      const at = now();
      if (!error) {
        const checked = checkRow(row, parsed.provider, accountId);
        if (checked.ok) accept(accountId, row, at);
        else error = checked.error;
      }
      if (error) {
        fail(accountId, error, at);
        logger.warn(`Org central polling: ${accountId} failed (${error.code}): ${error.message}`);
      }
    } finally {
      if (state.controller === controller) state.controller = null;
    }
  }

  return {
    probe,
    accept,
    /**
     * Starts every due poll. Called from the org extension's 60 s tick.
     * @param {number} at
     */
    tick(at) {
      if (stopped) return;
      for (const accountId of credentials.accountIds()) {
        const state = stateOf(accountId);
        if (state.controller || state.nextPollAt === null || state.nextPollAt > at) continue;
        poll(accountId).catch((error) => logger.error(`Org central polling: ${accountId} poll crashed:`, error));
      }
    },
    /** Polls one account now and resolves when it settles (tests, manual refresh). @param {string} accountId */
    pollNow: (accountId) => poll(accountId),
    /** @param {string} accountId @returns {CentralReading | null} */
    reading: (accountId) => states.get(accountId)?.reading ?? null,
    /**
     * Secret-free status for the API and the overview.
     * @param {string} accountId
     */
    status(accountId) {
      const source = credentials.get(accountId);
      if (!source) return { configured: false };
      const state = states.get(accountId);
      const iso = (/** @type {number | null | undefined} */ value) => (value ? new Date(value).toISOString() : null);
      return {
        configured: true,
        kind: source.kind,
        lastOkAt: iso(state?.lastOkAt),
        lastError: state?.lastError ? state.lastError.message : null,
        lastErrorCode: state?.lastError ? state.lastError.code : null,
        lastErrorAt: iso(state?.lastErrorAt),
        nextPollAt: state ? (state.nextPollAt === null ? null : iso(state.nextPollAt || now())) : iso(now())
      };
    },
    /** Drops an account's state and abandons its in-flight poll. @param {string} accountId */
    forget(accountId) {
      states.get(accountId)?.controller?.abort();
      states.delete(accountId);
    },
    stop() {
      stopped = true;
      for (const state of states.values()) state.controller?.abort();
    }
  };
}

module.exports = { MAX_BACKOFF_MS, POLL_INTERVAL_MS, checkRow, createCentralPoller };
