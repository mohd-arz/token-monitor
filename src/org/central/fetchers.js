// @ts-check
'use strict';

// Central-poll fetchers: thin adapters over the upstream limits providers, so
// the hub reads a pasted web session exactly the way the desktop app does. No
// provider logic lives here; each adapter only pins the provider to the one
// pasted session and hands it the hub's transport.

const claudeLimits = require('../../shared/providers/claude/limits');
const cursorAuth = require('../../shared/providers/cursor/auth');
const cursorLimits = require('../../shared/providers/cursor/limits');

/** Pasted-session kinds and the org provider each one reads. */
const CENTRAL_KINDS = Object.freeze({ 'claude-web': 'claude', 'cursor-web': 'cursor' });

/**
 * @typedef {{
 *   secret: string,
 *   organizationId: string,
 *   transport: typeof fetch,
 *   signal: AbortSignal,
 *   now: () => number,
 *   runtimeState: Map<string, unknown>,
 *   onSecretRenewed: (previous: string, renewed: string) => boolean | Promise<boolean>,
 *   logger: Pick<Console, 'warn'>
 * }} FetchContext
 * @typedef {(ctx: FetchContext) => Promise<any>} CentralFetcher Resolves to one upstream limits provider row.
 */

/**
 * The canonical stored form of a pasted session, or '' when it is not one.
 * @param {string} kind @param {unknown} secret
 */
function normalizeCentralSecret(kind, secret) {
  if (typeof secret !== 'string') return '';
  if (kind === 'claude-web') {
    try {
      return claudeLimits.normalizeClaudeWebCookieInput(secret);
    } catch (_) {
      return '';
    }
  }
  if (kind === 'cursor-web') return cursorAuth.normalizeCursorSessionToken(secret);
  return '';
}

/**
 * The organization a Claude login should read ('' = its only one). Throws on
 * a malformed id; other kinds have no organization.
 * @param {string} kind @param {unknown} value
 */
function normalizeCentralOrganizationId(kind, value) {
  if (kind !== 'claude-web' || value === undefined || value === null) return '';
  return claudeLimits.normalizeClaudeWebOrganizationId(value);
}

/** @param {string} status @param {string} message */
function statusError(status, message) {
  return Object.assign(new Error(message), { status });
}

/** @type {CentralFetcher} */
async function fetchClaudeWeb(ctx) {
  // Never let an empty cookie reach fetchClaudeLimits: without one it falls
  // through to this machine's own Claude Code login.
  const cookie = normalizeCentralSecret('claude-web', ctx.secret);
  if (!cookie) throw statusError('notConfigured', 'Claude web sessionKey is not configured');
  return claudeLimits.fetchClaudeLimits({
    claudeWebCookie: cookie,
    claudeWebOrganizationId: ctx.organizationId,
    // Usage only: the prepaid pool is not an org signal and costs a request.
    claudePrepaidBalanceEnabled: false
  }, {
    fetch: ctx.transport,
    signal: ctx.signal,
    now: ctx.now,
    env: {},
    providerRuntimeState: ctx.runtimeState,
    /** @param {{ previousCookie: string, cookie: string }} renewal */
    onClaudeWebCookieRenewed: (renewal) => ctx.onSecretRenewed(renewal.previousCookie, renewal.cookie),
    /** @param {string} message */
    logger: (message) => ctx.logger.warn(message)
  });
}

/** @type {CentralFetcher} */
async function fetchCursorWeb(ctx) {
  const sessionToken = normalizeCentralSecret('cursor-web', ctx.secret);
  if (!sessionToken) throw statusError('notConfigured', 'Cursor session cookie is not configured');
  const account = {
    id: 'org-central',
    label: '',
    sessionToken,
    userId: cursorAuth.canonicalCursorUserId(sessionToken.split('%3A%3A')[0])
  };
  // Without manual-ownership options the provider probes every listed account
  // as-is, which is exactly one: the pasted session.
  const result = await cursorLimits.fetchCursorLimits({}, {
    fetch: ctx.transport,
    signal: ctx.signal,
    now: ctx.now,
    providerRuntimeState: ctx.runtimeState,
    listAccounts: () => [account]
  });
  return Array.isArray(result) ? result[0] : result;
}

/** @type {Record<keyof typeof CENTRAL_KINDS, CentralFetcher>} */
const DEFAULT_FETCHERS = Object.freeze({
  'claude-web': fetchClaudeWeb,
  'cursor-web': fetchCursorWeb
});

module.exports = { CENTRAL_KINDS, DEFAULT_FETCHERS, normalizeCentralOrganizationId, normalizeCentralSecret };
