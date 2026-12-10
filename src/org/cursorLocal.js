// @ts-check
'use strict';

// Runs on employee PCs next to the agent (installers/shared/launcher.js).
//
// Cursor's usage comes from cursor.com for the whole account, so every PC on a
// shared login reports every conversation of that login. Which conversations
// were held on this PC is known only to the local Cursor app: its global state
// database lists them in `composerHeaders`. This module sends those ids, and
// nothing else, to the org hub, which then credits each conversation to the
// PC it came from (docs/org/DECISIONS.md D19).

const { cursorDesktopStateCandidates } = require('../shared/providers/cursor/desktopState');
const { createLocalReporter, reporterSettings } = require('./localReporter');

const CURSOR_CONVERSATIONS_PATH = '/org/agent/cursor-conversations';
const DAY_MS = 24 * 60 * 60 * 1000;
/** Conversations idle longer than this cannot have used tokens today. */
const LOCAL_WINDOW_MS = 7 * DAY_MS;
const MAX_CONVERSATIONS = 2000;
const CONVERSATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** @param {unknown} value */
function updatedAtOf(value) {
  const header = /** @type {any} */ (value);
  const at = header?.lastUpdatedAt ?? header?.createdAt;
  return typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : null;
}

/**
 * Adds one header to `found`, keeping the newest timestamp per id. A header
 * without a timestamp is kept as recent: dropping it could hide a live
 * conversation, and the list stays capped.
 * @param {Map<string, number>} found @param {unknown} id @param {unknown} header @param {number} since
 */
function addHeader(found, id, header, since) {
  if (typeof id !== 'string' || !CONVERSATION_ID.test(id)) return;
  const at = updatedAtOf(header) ?? Number.MAX_SAFE_INTEGER;
  if (at < since) return;
  found.set(id, Math.max(found.get(id) ?? 0, at));
}

/**
 * Ids of the Cursor conversations held on this PC that were active within
 * `windowMs`, newest first. Null when no Cursor database could be read (Cursor
 * not installed, or the file locked): the caller keeps what it last sent.
 * @param {{
 *   sqlite?: { DatabaseSync: new (file: string, options: { readOnly: boolean }) => any } | null,
 *   candidates?: string[],
 *   now?: number,
 *   windowMs?: number,
 *   max?: number
 * }} [options]
 * @returns {string[] | null}
 */
function readLocalCursorConversations({
  sqlite = loadSqlite(), candidates = cursorDesktopStateCandidates(), now = Date.now(),
  windowMs = LOCAL_WINDOW_MS, max = MAX_CONVERSATIONS
} = {}) {
  if (typeof sqlite?.DatabaseSync !== 'function') return null;
  const since = now - windowMs;
  /** @type {Map<string, number>} */
  const found = new Map();
  let readAny = false;
  for (const file of candidates) {
    let db;
    try {
      db = new sqlite.DatabaseSync(file, { readOnly: true });
      try { db.exec('PRAGMA busy_timeout = 250'); } catch (_) { /* older builds */ }
      const hasTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'composerHeaders'").get());
      if (hasTable) {
        for (const row of db.prepare('SELECT composerId, value FROM composerHeaders').all()) {
          let header = null;
          try { header = JSON.parse(row.value); } catch (_) { /* id alone still counts */ }
          addHeader(found, row.composerId, header, since);
        }
      }
      // Releases before the table kept the same headers under one ItemTable key.
      const legacy = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get('composer.composerHeaders');
      if (legacy) {
        let list = [];
        try { list = JSON.parse(legacy.value)?.allComposers || []; } catch (_) { list = []; }
        if (Array.isArray(list)) for (const header of list) addHeader(found, header?.composerId, header, since);
      }
      readAny = true;
    } catch (_) {
      // Missing file or a locked database: try the next candidate.
    } finally {
      try { db?.close(); } catch (_) { /* nothing to recover */ }
    }
  }
  if (!readAny) return null;
  return [...found].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, max).map(([id]) => id);
}

/** Deferred so the launcher does not load node:sqlite on a PC without Cursor tracking. */
function loadSqlite() {
  try { return require('node:sqlite'); } catch (_) { return null; }
}

/**
 * Sends this PC's Cursor conversation ids to the hub (see createLocalReporter).
 * @param {{
 *   hubUrl: string, secret: string, deviceId: string,
 *   read?: () => string[] | null,
 *   fetchImpl?: typeof fetch,
 *   now?: () => number,
 *   intervalMs?: number,
 *   heartbeatMs?: number,
 *   logger?: { log: (line: string) => void }
 * }} options
 */
function createCursorLocalReporter({ read = () => readLocalCursorConversations(), ...options }) {
  return createLocalReporter({
    ...options,
    route: CURSOR_CONVERSATIONS_PATH,
    tag: 'cursor-local',
    what: 'Cursor conversations',
    read,
    body: (conversationIds) => ({ conversationIds })
  });
}

/**
 * Null when this PC does not track Cursor or has no hub to report to.
 * @param {string} appDir @param {NodeJS.ProcessEnv} [env]
 */
function cursorReporterSettings(appDir, env = process.env) {
  return reporterSettings('cursor', appDir, env);
}

/**
 * Starts reporting for an installed agent (called by the org launcher).
 * @param {{ appDir: string, logger: { log: (line: string) => void }, env?: NodeJS.ProcessEnv }} options
 */
function startCursorReporter({ appDir, logger, env }) {
  const settings = cursorReporterSettings(appDir, env);
  if (!settings) return null;
  const reporter = createCursorLocalReporter({ ...settings, logger });
  reporter.start();
  return reporter;
}

module.exports = {
  CURSOR_CONVERSATIONS_PATH,
  cursorReporterSettings,
  startCursorReporter,
  LOCAL_WINDOW_MS,
  MAX_CONVERSATIONS,
  CONVERSATION_ID,
  createCursorLocalReporter,
  readLocalCursorConversations
};
