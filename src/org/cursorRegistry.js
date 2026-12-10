// @ts-check
'use strict';

const { isAuthorized, readJsonBody } = require('../shared/http');
const { CONVERSATION_ID, CURSOR_CONVERSATIONS_PATH, MAX_CONVERSATIONS } = require('./cursorLocal');
const { sendAdminJson } = require('./routes');

const MAX_BODY_BYTES = 256 * 1024;
const MAX_DEVICE_ID_LENGTH = 200;

/**
 * Hub side of D19: which Cursor conversations each PC holds locally, as sent by
 * the org launcher (src/org/cursorLocal.js). Kept in memory only; PCs resend at
 * least every five minutes, and an entry older than `maxAgeMs` counts as not
 * reported.
 *
 * `PUT /org/agent/cursor-conversations` authenticates with the hub secret, like
 * ingest, because agents hold no manager session.
 * @param {{ secret: string, now?: () => number, maxAgeMs?: number }} options
 */
function createCursorConversationRegistry({ secret, now = () => Date.now(), maxAgeMs = 15 * 60_000 }) {
  /** @type {Map<string, { ids: Set<string>, receivedAt: number }>} */
  const byDevice = new Map();

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   */
  async function handle(req, res, url) {
    if (url.pathname !== CURSOR_CONVERSATIONS_PATH) return false;
    if (req.method !== 'PUT') {
      sendAdminJson(res, 405, { error: 'method_not_allowed' }, { allow: 'PUT' });
      return true;
    }
    // isAuthorized() lets everything through for an empty secret; this route never does.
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
    const ids = body?.conversationIds;
    if (typeof deviceId !== 'string' || !deviceId || deviceId.length > MAX_DEVICE_ID_LENGTH
      || !Array.isArray(ids) || ids.length > MAX_CONVERSATIONS
      || !ids.every((id) => typeof id === 'string' && CONVERSATION_ID.test(id))) {
      sendAdminJson(res, 400, { error: 'bad_request' });
      return true;
    }
    byDevice.set(deviceId, { ids: new Set(ids), receivedAt: now() });
    sendAdminJson(res, 200, { ok: true, accepted: ids.length });
    return true;
  }

  /**
   * The conversations a PC holds, or null when it has not reported recently
   * (an agent installed before D19, or one that cannot reach the hub).
   * @param {string} deviceId
   * @returns {Set<string> | null}
   */
  function lookup(deviceId) {
    const entry = byDevice.get(deviceId);
    if (!entry || now() - entry.receivedAt > maxAgeMs) return null;
    return entry.ids;
  }

  return { handle, lookup };
}

module.exports = { createCursorConversationRegistry };
