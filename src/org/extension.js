// @ts-check
'use strict';

const path = require('node:path');
const { createAdminAuth } = require('./auth');
const { createCentralPolling } = require('./central');
const { createClaudeDesktopRegistry, createCursorConversationRegistry } = require('./agentRoutes');
const { buildOverview } = require('./observe');
const { createAdminRouter, isSecureRequest } = require('./routes');
const { createOrgStore } = require('./store');

const TICK_MS = 60_000;

/**
 * The org edition's single seam onto a hub (docs/org/CONTRACTS.md).
 *
 * Phase 1 workstreams register here, each in its own clearly separated block:
 * routes through `router`, periodic work through `onTick`, overview fields
 * through `decorateOverview`.
 *
 * @param {{
 *   getDevices: () => any[],
 *   staleAfterMs: number,
 *   deviceSecret: string,
 *   adminPassword: string,
 *   orgDataFile: string,
 *   sessionHours?: number,
 *   orgCredentialsFile?: string,
 *   centralTransport?: typeof fetch,
 *   centralFetchers?: Record<keyof typeof import('./central/fetchers').CENTRAL_KINDS, import('./central/fetchers').CentralFetcher>,
 *   now?: () => number,
 *   logger?: Pick<Console, 'error' | 'warn'>
 * }} options
 */
function createOrgExtension({
  getDevices, staleAfterMs, deviceSecret, adminPassword, orgDataFile, sessionHours = 12,
  orgCredentialsFile, centralTransport, centralFetchers,
  now = () => Date.now(), logger = console
}) {
  const store = createOrgStore({ dataFile: orgDataFile, now: () => new Date(now()) });
  const auth = createAdminAuth({ password: adminPassword, sessionHours, now });
  const router = createAdminRouter({ auth, logger });
  // D19: which Cursor conversations each PC holds, sent by the org launcher.
  const cursorRegistry = createCursorConversationRegistry({ secret: deviceSecret, now });
  const cursorConversations = cursorRegistry.lookup;
  // D20: which Claude account each desktop-app session on a PC ran under.
  const claudeDesktopRegistry = createClaudeDesktopRegistry({ secret: deviceSecret, now });
  const claudeDesktop = claudeDesktopRegistry.lookup;

  /** @type {Array<(devices: any[], at: number) => void>} */
  const tickHandlers = [];
  /** @type {Array<(overview: any, devices: any[]) => void>} */
  const overviewDecorators = [];
  /** @type {NodeJS.Timeout | null} */
  let timer = null;

  /** Periodic work reads device records on a timer, never on every ingest. */
  function tick() {
    const devices = getDevices();
    const at = now();
    for (const handler of tickHandlers) {
      try { handler(devices, at); } catch (error) { logger.error('Org tick handler failed:', error); }
    }
  }

  function overview() {
    const devices = getDevices();
    const result = buildOverview(devices, store.get(), { now: now(), staleAfterMs, cursorConversations, claudeDesktop });
    for (const decorate of overviewDecorators) decorate(result, devices);
    return result;
  }

  // --- Phase 0: account discovery -----------------------------------------
  tickHandlers.push((devices, at) => {
    const ids = buildOverview(devices, store.get(), { now: at, staleAfterMs, cursorConversations, claudeDesktop }).accounts.map((a) => a.id);
    store.observeAccounts(ids);
  });

  // --- Phase 0: session -----------------------------------------------------
  /** @type {import('./routes').RouteHandler} */
  const loginRoute = ({ req, body }) => {
    const ip = req.socket.remoteAddress || 'unknown';
    const result = auth.login(ip, body?.password);
    if (!result.ok) {
      if (result.reason === 'rate_limited') return { status: 429, body: { error: 'rate_limited' }, headers: { 'retry-after': '60' } };
      return { status: 401, body: { error: 'unauthorized' } };
    }
    return {
      body: { ok: true, expiresAt: new Date(result.expiresAt).toISOString() },
      headers: { 'set-cookie': auth.sessionCookie(result.token, result.expiresAt, isSecureRequest(req)) }
    };
  };
  router.post(/^\/admin\/api\/login$/, loginRoute, { auth: false });

  router.post(/^\/admin\/api\/logout$/, ({ req }) => {
    auth.logout(req);
    return { body: { ok: true }, headers: { 'set-cookie': auth.clearedCookie() } };
  }, { auth: false });

  router.get(/^\/admin\/api\/session$/, ({ req }) => {
    const expiresAt = /** @type {number} */ (auth.sessionOf(req));
    return { body: { authenticated: true, expiresAt: new Date(expiresAt).toISOString() } };
  });

  // --- Phase 0: roster ------------------------------------------------------
  router.get(/^\/admin\/api\/overview$/, () => ({ body: overview() }));

  router.put(/^\/admin\/api\/people\/([^/]+)$/, ({ params, body }) => ({ body: store.upsertPerson(params[0], body || {}) }));

  router.del(/^\/admin\/api\/people\/([^/]+)$/, ({ params }) => {
    store.deletePerson(params[0]);
    return { body: { ok: true } };
  });

  router.put(/^\/admin\/api\/devices\/([^/]+)\/owner$/, ({ params, body }) => ({
    body: { deviceId: params[0], owner: store.setDeviceOwner(params[0], body?.personId ?? null) }
  }));

  router.put(/^\/admin\/api\/accounts\/([^/]+)$/, ({ params, body }) => ({ body: store.updateAccount(params[0], body) }));

  // --- Phase 1 registrations go below, one block per workstream ------------

  // --- Workstream D: central polling (src/org/central/) --------------------
  // Registered before A so its decorator fills `observed` with a fresher central
  // reading before A projects from `observed`.
  const central = createCentralPolling({
    store, now, logger,
    credentialsFile: orgCredentialsFile || path.join(path.dirname(orgDataFile), 'org-credentials.json'),
    ...(centralTransport ? { transport: centralTransport } : {}),
    ...(centralFetchers ? { fetchers: centralFetchers } : {})
  });
  central.registerRoutes(router);
  tickHandlers.push(central.tick);
  overviewDecorators.push(central.decorateOverview);

  // --- Phase 1 A: history & projection (src/org/history.js) ---------------
  // Requires stay inside the block so parallel workstream PRs merge cleanly.
  // `orgHistory` is shared with C below, which reads its daily rollups.
  /** @type {ReturnType<typeof import('./history').createOrgHistory> | null} */
  let orgHistory = null;
  {
    const path = require('node:path');
    const { createOrgHistory } = require('./history');
    // Default sits beside org.json, i.e. data/org-history.json for the default org file.
    const historyFile = process.env.TOKEN_MONITOR_ORG_HISTORY_FILE || path.join(path.dirname(orgDataFile), 'org-history.json');
    const history = createOrgHistory({ file: historyFile, logger });
    orgHistory = history;
    tickHandlers.push((devices, at) => { history.tick({ at, devices, accounts: overview().accounts, cursorConversations, claudeDesktop }); });
    overviewDecorators.push((result) => history.decorate(result, now()));
    router.get(/^\/admin\/api\/history$/, ({ url }) => ({ body: history.query(url.searchParams, store.get(), now()) }));
  }

  // --- Phase 1 C: rebalancing suggestions -----------------------------------
  {
    const { suggestMoves, DEFAULT_SUGGEST_OPTIONS } = require('./suggest');
    /**
     * Per-account daily rollups from A's history (CONTRACTS "Suggestions input").
     * @param {Array<{ id: string }>} accounts
     * @returns {import('./suggest').SuggestHistory | null}
     */
    const suggestionHistory = (accounts) => {
      const history = orgHistory;
      if (!history) return null;
      const params = new URLSearchParams({ days: String(DEFAULT_SUGGEST_OPTIONS.lookbackDays) });
      /** @type {import('./suggest').SuggestHistory} */
      const result = {};
      for (const account of accounts) {
        params.set('accountId', account.id);
        // An account first seen since the last tick has no history entry yet;
        // suggestMoves() then uses today's tokens for it.
        try {
          result[account.id] = { days: history.query(params, store.get(), now()).days };
        } catch (error) {
          if (/** @type {any} */ (error).code !== 'not_found') throw error;
        }
      }
      return result;
    };
    router.get(/^\/admin\/api\/suggestions$/, () => {
      const { accounts, people } = overview();
      return { body: suggestMoves({ accounts, people, history: suggestionHistory(accounts), options: { now: now() } }) };
    });
  }

  return {
    /** @type {typeof router.handle} */
    handle: async (req, res, url) => (await cursorRegistry.handle(req, res, url))
      || (await claudeDesktopRegistry.handle(req, res, url))
      || router.handle(req, res, url),
    router,
    store,
    overview,
    /** @param {(devices: any[], at: number) => void} handler */
    onTick: (handler) => { tickHandlers.push(handler); },
    /** @param {(overview: any, devices: any[]) => void} decorator */
    decorateOverview: (decorator) => { overviewDecorators.push(decorator); },
    tick,
    start() {
      if (timer) return;
      tick();
      timer = setInterval(tick, TICK_MS);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      central.stop();
    }
  };
}

module.exports = { createOrgExtension, TICK_MS };
