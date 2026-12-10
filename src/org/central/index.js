// @ts-check
'use strict';

// Workstream D — central polling (D10). A manager pastes one web session per
// account; the hub polls it through the upstream providers and fills in the
// account's `observed` reading when no device has a fresher one.

const { primaryWindow, sessionWindow } = require('../observe');
const { OrgInputError, parseAccountId } = require('../store');
const { createCentralCredentials } = require('./credentials');
const { CENTRAL_KINDS, DEFAULT_FETCHERS, normalizeCentralOrganizationId, normalizeCentralSecret } = require('./fetchers');
const { createCentralPoller } = require('./poller');

/**
 * @typedef {keyof typeof CENTRAL_KINDS} CentralKind
 * @typedef {import('./fetchers').CentralFetcher} CentralFetcher
 * @typedef {import('./poller').PollError} PollError
 * @typedef {import('../routes').RouteResult} RouteResult
 */

/**
 * Validates a PUT/POST body. Error messages never repeat the secret.
 * @param {any} body @param {string | null} provider the account's provider, when known
 */
function parseSourceInput(body, provider) {
  const kind = body?.kind;
  if (typeof kind !== 'string' || !Object.hasOwn(CENTRAL_KINDS, kind)) {
    throw new OrgInputError('kind must be "claude-web" or "cursor-web"');
  }
  const typedKind = /** @type {CentralKind} */ (kind);
  if (provider && CENTRAL_KINDS[typedKind] !== provider) {
    throw new OrgInputError(`a ${kind} session cannot read a ${provider} account`);
  }
  const secret = normalizeCentralSecret(typedKind, body.secret);
  if (!secret) {
    throw new OrgInputError(typedKind === 'claude-web'
      ? 'secret must be a claude.ai sessionKey (sk-ant-…)'
      : 'secret must be a cursor.com WorkosCursorSessionToken cookie');
  }
  let organizationId;
  try {
    organizationId = normalizeCentralOrganizationId(typedKind, body.organizationId);
  } catch (_) {
    throw new OrgInputError('organizationId is not a valid organization id');
  }
  return { kind: typedKind, secret, organizationId };
}

/** @param {PollError} error @returns {RouteResult} */
function refusal(error) {
  if (error.code === 'account_mismatch') {
    return { status: 409, body: { error: 'account_mismatch', message: error.message, actualAccountId: error.actualAccountId } };
  }
  if (error.code === 'organization_required') {
    return { status: 400, body: { error: 'organization_required', message: error.message, organizationChoices: error.organizationChoices } };
  }
  if (error.code === 'unauthorized' || error.code === 'notConfigured') {
    return { status: 400, body: { error: 'session_rejected', message: error.message } };
  }
  return { status: 502, body: { error: 'source_unavailable', code: error.code, message: error.message } };
}

/**
 * @param {{
 *   store: ReturnType<typeof import('../store').createOrgStore>,
 *   credentialsFile: string,
 *   transport?: typeof fetch,
 *   fetchers?: Record<CentralKind, CentralFetcher>,
 *   now?: () => number,
 *   intervalMs?: number,
 *   restrict?: import('./credentials').RestrictFile,
 *   logger?: Pick<Console, 'warn' | 'error'>
 * }} options
 */
function createCentralPolling({
  store, credentialsFile, transport = globalThis.fetch, fetchers = DEFAULT_FETCHERS,
  now = () => Date.now(), intervalMs, restrict, logger = console
}) {
  const credentials = createCentralCredentials({ file: credentialsFile, now, logger, ...(restrict ? { restrict } : {}) });
  const poller = createCentralPoller({ credentials, fetchers, transport, now, logger, ...(intervalMs ? { intervalMs } : {}) });

  /**
   * Verifies a pasted session against the provider, then keeps it. Nothing is
   * stored unless the session reads `expectedAccountId` (or, for discovery,
   * any account).
   * @param {any} body @param {string | null} expectedAccountId
   * @returns {Promise<RouteResult>}
   */
  async function configure(body, expectedAccountId) {
    const parsed = expectedAccountId ? parseAccountId(expectedAccountId) : null;
    if (expectedAccountId && !parsed) throw new OrgInputError('accountId must be "<claude|cursor>:<accountKey>"');
    const input = parseSourceInput(body, parsed?.provider ?? null);
    const result = await poller.probe({ ...input, expectedAccountId });
    if (!result.ok) return refusal(result.error);
    const accountId = result.accountId;
    credentials.set(accountId, { kind: input.kind, secret: result.secret, organizationId: input.organizationId });
    poller.forget(accountId);
    poller.accept(accountId, result.row, now());
    store.observeAccounts([accountId]);
    return { body: { accountId, centralSource: poller.status(accountId) } };
  }

  return {
    credentials,
    poller,
    /** @param {ReturnType<typeof import('../routes').createAdminRouter>} router */
    registerRoutes(router) {
      const path = /^\/admin\/api\/accounts\/([^/]+)\/central-source$/;
      router.get(path, ({ params }) => ({ body: { accountId: params[0], centralSource: poller.status(params[0]) } }));
      router.put(path, ({ params, body }) => configure(body, params[0]));
      router.del(path, ({ params }) => {
        credentials.remove(params[0]);
        poller.forget(params[0]);
        return { body: { accountId: params[0], centralSource: poller.status(params[0]) } };
      });
      // Discovery: a chat-only account has never been reported by a device, so
      // the manager cannot know its id. The session itself names the account.
      router.post(/^\/admin\/api\/central-sources$/, ({ body }) => configure(body, null));
    },
    /** @param {any[]} _devices @param {number} at */
    tick: (_devices, at) => poller.tick(at),
    /**
     * Adds `centralSource` status to every account and, where the central
     * reading is newer than the freshest device reading, replaces `observed`.
     * @param {any} overview
     */
    decorateOverview(overview) {
      for (const account of overview.accounts) {
        account.centralSource = poller.status(account.id);
        const reading = poller.reading(account.id);
        if (!reading) continue;
        const deviceAt = account.observed ? Date.parse(account.observed.updatedAt) || 0 : 0;
        if (deviceAt >= reading.at) continue;
        const row = reading.row;
        const email = typeof row.accountEmail === 'string' ? row.accountEmail : '';
        const planLabel = String(row.planLabel || row.accountLabel || '');
        account.observed = {
          email,
          planLabel,
          updatedAt: new Date(reading.at).toISOString(),
          status: 'ok',
          source: 'central',
          primary: primaryWindow(account.provider, row.windows),
          session: sessionWindow(account.provider, row.windows)
        };
        if (!account.label) account.displayName = email || planLabel || account.displayName;
      }
    },
    stop: () => poller.stop()
  };
}

module.exports = { createCentralPolling, parseSourceInput };
