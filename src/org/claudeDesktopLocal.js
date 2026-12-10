// @ts-check
'use strict';

// Runs on employee PCs next to the agent (installers/shared/launcher.js).
//
// Claude's 5-hour and weekly limits need a Claude Code login on the PC, but
// many people use Claude only through the Claude desktop app, whose sign-in
// stays inside the app. The app does keep each Claude Code session's record
// under `claude-code-sessions/<account uuid>/<organization uuid>/local_<id>.json`,
// linked to the session's usage log by `cliSessionId`. This module sends the
// hub which account each recent session ran under, as the same hashed account
// key Claude's own limits rows carry, so the hub can credit the PC's Claude
// tokens to the right shared account without any sign-in
// (docs/org/DECISIONS.md D20). It reads only the folder names, `cliSessionId`
// and `lastActivityAt`; never titles, folders or any other session content.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CLAUDE_DESKTOP_APP_ROOTS } = require('../shared/clientSourceRegistration');
const { hashKey } = require('../shared/hashKey');
const { createLocalReporter, reporterSettings } = require('./localReporter');

const CLAUDE_DESKTOP_SESSIONS_PATH = '/org/agent/claude-desktop-sessions';
const DAY_MS = 24 * 60 * 60 * 1000;
/** Sessions idle longer than this cannot have used tokens today. */
const LOCAL_WINDOW_MS = 7 * DAY_MS;
const MAX_SESSIONS = 2000;
const MAX_ACCOUNTS = 50;
const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ACCOUNT_KEY = /^sha256:[0-9a-f]{64}$/;

/**
 * The key Claude's limits rows use for this account and organization
 * (`claudeStableIdentity` + `hashKey` in src/shared/providers/claude/limits.js),
 * so a PC without a Claude Code login lands on the same org account.
 * @param {string} accountUuid @param {string} organizationUuid
 */
function claudeAccountKey(accountUuid, organizationUuid) {
  return hashKey('claude-account', `account:${accountUuid}:organization:${organizationUuid}`);
}

/**
 * The desktop app's session stores: its app-data folders, and on Windows the
 * Store (MSIX) build's `%LOCALAPPDATA%\Claude-Data\claude_<publisher>\`.
 * @param {string} homeDir @param {string | undefined} localAppData
 */
function desktopSessionRoots(homeDir, localAppData) {
  const roots = CLAUDE_DESKTOP_APP_ROOTS.map((appRoot) => path.join(homeDir, ...appRoot.split('/'), 'claude-code-sessions'));
  const msixData = path.join(localAppData || path.join(homeDir, 'AppData', 'Local'), 'Claude-Data');
  for (const name of childNames(msixData)) {
    if (name.startsWith('claude_')) roots.push(path.join(msixData, name, 'claude-code-sessions'));
  }
  return roots;
}

/** @param {string} dir @returns {string[]} */
function childNames(dir) {
  try { return fs.readdirSync(dir); } catch (_) { return []; }
}

/**
 * Parsed session files, reused while size and mtime are unchanged: most of a
 * long-lived store is idle, and the reader runs every minute.
 * @type {Map<string, { size: number, mtimeMs: number, sessionId: string | null, at: number }>}
 */
const fileCache = new Map();

/** @param {string} file @param {fs.Stats} stat */
function readSession(file, stat) {
  const cached = fileCache.get(file);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached;
  let session;
  try { session = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { /* half-written: retry next read */ return null; }
  const id = session?.cliSessionId;
  const activity = session?.lastActivityAt;
  const entry = {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    sessionId: typeof id === 'string' && SESSION_ID.test(id) ? id : null,
    at: typeof activity === 'number' && Number.isFinite(activity) && activity > 0 ? activity : stat.mtimeMs
  };
  fileCache.set(file, entry);
  return entry;
}

/**
 * @typedef {{
 *   accounts: Array<{ accountKey: string, sessionIds: string[] }>,
 *   currentAccountKey: string | null
 * }} DesktopSessions
 */

/**
 * Which account each Claude Code session active within `windowMs` ran under,
 * grouped by hashed account key, plus the account of the newest session (the
 * one the app is signed in to now, as far as this PC can tell). Null when no
 * session store exists (desktop app not installed or never used for Code).
 * @param {{ homeDir?: string, localAppData?: string, roots?: string[], now?: number, windowMs?: number, max?: number }} [options]
 * @returns {DesktopSessions | null}
 */
function readClaudeDesktopSessions({
  homeDir = os.homedir(), localAppData = process.env.LOCALAPPDATA, roots,
  now = Date.now(), windowMs = LOCAL_WINDOW_MS, max = MAX_SESSIONS
} = {}) {
  const since = now - windowMs;
  /** @type {Array<{ id: string, accountKey: string, at: number }>} */
  const found = [];
  const seen = new Set();
  let anyStore = false;
  for (const root of roots || desktopSessionRoots(homeDir, localAppData)) {
    const accounts = childNames(root);
    if (accounts.length) anyStore = true;
    for (const account of accounts) {
      if (!UUID.test(account)) continue;
      for (const organization of childNames(path.join(root, account))) {
        if (!UUID.test(organization)) continue;
        const dir = path.join(root, account, organization);
        const key = claudeAccountKey(account, organization);
        for (const name of childNames(dir)) {
          if (!/^local_.+\.json$/.test(name)) continue;
          const file = path.join(dir, name);
          let stat;
          try { stat = fs.statSync(file); } catch (_) { continue; }
          // The record is rewritten on activity, so an old file is an idle session.
          if (!stat.isFile() || stat.mtimeMs < since) continue;
          const session = readSession(file, stat);
          if (!session?.sessionId || session.at < since || seen.has(session.sessionId)) continue;
          seen.add(session.sessionId);
          found.push({ id: session.sessionId, accountKey: key, at: session.at });
        }
      }
    }
  }
  if (!anyStore) return null;
  found.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
  /** @type {Map<string, string[]>} */
  const byAccount = new Map();
  for (const { id, accountKey } of found.slice(0, max)) {
    const list = byAccount.get(accountKey) || [];
    list.push(id);
    byAccount.set(accountKey, list);
  }
  return {
    accounts: [...byAccount].slice(0, MAX_ACCOUNTS).map(([accountKey, sessionIds]) => ({ accountKey, sessionIds })),
    currentAccountKey: found[0]?.accountKey || null
  };
}

/**
 * Sends this PC's desktop-app session accounts to the hub (see createLocalReporter).
 * @param {{
 *   hubUrl: string, secret: string, deviceId: string,
 *   read?: () => DesktopSessions | null,
 *   fetchImpl?: typeof fetch,
 *   now?: () => number,
 *   intervalMs?: number,
 *   heartbeatMs?: number,
 *   logger?: { log: (line: string) => void }
 * }} options
 */
function createClaudeDesktopReporter({ read = () => readClaudeDesktopSessions(), ...options }) {
  return createLocalReporter({
    ...options,
    route: CLAUDE_DESKTOP_SESSIONS_PATH,
    tag: 'claude-desktop',
    what: 'Claude desktop sessions',
    read,
    body: (sessions) => ({ ...sessions })
  });
}

/**
 * Starts reporting for an installed agent (called by the org launcher). Null
 * when this PC does not track Claude or has no hub to report to.
 * @param {{ appDir: string, logger: { log: (line: string) => void }, env?: NodeJS.ProcessEnv }} options
 */
function startClaudeDesktopReporter({ appDir, logger, env }) {
  const settings = reporterSettings('claude', appDir, env);
  if (!settings) return null;
  const reporter = createClaudeDesktopReporter({ ...settings, logger });
  reporter.start();
  return reporter;
}

module.exports = {
  ACCOUNT_KEY,
  CLAUDE_DESKTOP_SESSIONS_PATH,
  LOCAL_WINDOW_MS,
  MAX_ACCOUNTS,
  MAX_SESSIONS,
  SESSION_ID,
  claudeAccountKey,
  createClaudeDesktopReporter,
  desktopSessionRoots,
  readClaudeDesktopSessions,
  startClaudeDesktopReporter
};
