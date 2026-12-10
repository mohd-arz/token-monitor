// @ts-check
'use strict';

const { isAuthorized, readJsonBody } = require('../shared/http');
const { ACCOUNT_KEY, CLAUDE_DESKTOP_SESSIONS_PATH, MAX_ACCOUNTS, MAX_SESSIONS, SESSION_ID } = require('./claudeDesktopLocal');
const { CONVERSATION_ID, CURSOR_CONVERSATIONS_PATH, MAX_CONVERSATIONS } = require('./cursorLocal');
const { sendAdminJson } = require('./routes');

const MAX_BODY_BYTES = 256 * 1024;
const MAX_DEVICE_ID_LENGTH = 200;

/**
 * One agent route: what each PC last sent, kept in memory only. The org
 * launcher's reporters resend at least every five minutes.
 *
 * Routes authenticate with the hub secret, like ingest, because agents hold no
 * manager session.
 * @template T
 * @param {{
 *   route: string,
 *   secret: string,
 *   parse: (body: any) => { value: T, accepted: number } | null,
 *   now?: () => number,
 *   maxAgeMs?: number
 * }} options `parse` returns null for an invalid body; an entry older than
 *   `maxAgeMs` counts as not reported
 */
function createDeviceReportRegistry({ route, secret, parse, now = () => Date.now(), maxAgeMs = Infinity }) {
  /** @type {Map<string, { value: T, receivedAt: number }>} */
  const byDevice = new Map();

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   */
  async function handle(req, res, url) {
    if (url.pathname !== route) return false;
    if (req.method !== 'PUT') {
      sendAdminJson(res, 405, { error: 'method_not_allowed' }, { allow: 'PUT' });
      return true;
    }
    // isAuthorized() lets everything through for an empty secret; these routes never do.
    if (!secret || !isAuthorized(req, secret)) {
      sendAdminJson(res, 401, { error: 'unauthorized' });
      return true;
    }
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
      sendAdminJson(res, 415, { error: 'unsupported_media_type' });
      return true;
    }
    let body;
    try {
      body = await readJsonBody(req, MAX_BODY_BYTES);
    } catch (error) {
      const tooLarge = /** @type {any} */ (error)?.code === 'payload_too_large';
      sendAdminJson(res, tooLarge ? 413 : 400, { error: tooLarge ? 'payload_too_large' : 'bad_request' });
      return true;
    }
    const deviceId = body?.deviceId;
    const parsed = typeof deviceId === 'string' && deviceId && deviceId.length <= MAX_DEVICE_ID_LENGTH ? parse(body) : null;
    if (!parsed) {
      sendAdminJson(res, 400, { error: 'bad_request' });
      return true;
    }
    byDevice.set(deviceId, { value: parsed.value, receivedAt: now() });
    sendAdminJson(res, 200, { ok: true, accepted: parsed.accepted });
    return true;
  }

  /**
   * What a PC last sent, or null when it has not reported (recently).
   * @param {string} deviceId
   * @returns {T | null}
   */
  function lookup(deviceId) {
    const entry = byDevice.get(deviceId);
    if (!entry || now() - entry.receivedAt > maxAgeMs) return null;
    return entry.value;
  }

  return { handle, lookup };
}

/**
 * Hub side of D19: which Cursor conversations each PC holds locally, as sent by
 * src/org/cursorLocal.js on `PUT /org/agent/cursor-conversations`. An entry
 * older than `maxAgeMs` counts as not reported, so a PC whose agent stopped
 * reporting shows as such instead of keeping stale claims.
 * @param {{ secret: string, now?: () => number, maxAgeMs?: number }} options
 */
function createCursorConversationRegistry({ secret, now, maxAgeMs = 15 * 60_000 }) {
  return createDeviceReportRegistry({
    route: CURSOR_CONVERSATIONS_PATH,
    secret,
    now,
    maxAgeMs,
    /** @returns {{ value: Set<string>, accepted: number } | null} */
    parse(body) {
      const ids = body?.conversationIds;
      if (!Array.isArray(ids) || ids.length > MAX_CONVERSATIONS
        || !ids.every((id) => typeof id === 'string' && CONVERSATION_ID.test(id))) return null;
      return { value: new Set(ids), accepted: ids.length };
    }
  });
}

/**
 * @typedef {{ sessions: Map<string, string>, currentAccountKey: string | null }} ClaudeDesktopReport
 *   session id → hashed Claude account key, and the account of the PC's newest session
 */

/**
 * Hub side of D20: which Claude account each recent desktop-app session on a
 * PC ran under, as sent by src/org/claudeDesktopLocal.js on
 * `PUT /org/agent/claude-desktop-sessions`. Entries never expire: a session's
 * account never changes, and the last report keeps attributing a PC that
 * stopped reporting.
 * @param {{ secret: string, now?: () => number }} options
 */
function createClaudeDesktopRegistry({ secret, now }) {
  return createDeviceReportRegistry({
    route: CLAUDE_DESKTOP_SESSIONS_PATH,
    secret,
    now,
    /** @returns {{ value: ClaudeDesktopReport, accepted: number } | null} */
    parse(body) {
      const accounts = body?.accounts;
      const current = body?.currentAccountKey;
      if (!Array.isArray(accounts) || accounts.length > MAX_ACCOUNTS) return null;
      if (current !== null && !(typeof current === 'string' && ACCOUNT_KEY.test(current))) return null;
      /** @type {Map<string, string>} */
      const sessions = new Map();
      for (const account of accounts) {
        const key = account?.accountKey;
        const ids = account?.sessionIds;
        if (typeof key !== 'string' || !ACCOUNT_KEY.test(key) || !Array.isArray(ids)) return null;
        for (const id of ids) {
          if (typeof id !== 'string' || !SESSION_ID.test(id)) return null;
          sessions.set(id, key);
        }
        if (sessions.size > MAX_SESSIONS) return null;
      }
      return { value: { sessions, currentAccountKey: current }, accepted: sessions.size };
    }
  });
}

module.exports = { createClaudeDesktopRegistry, createCursorConversationRegistry, createDeviceReportRegistry };
