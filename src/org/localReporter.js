// @ts-check
'use strict';

// Shared by the org reporters that run on employee PCs next to the agent
// (installers/shared/launcher.js): each reads something only this PC knows and
// PUTs it to one hub route with the hub secret, like the agent's own ingest.

const fs = require('node:fs');
const path = require('node:path');

/**
 * Sends `read()` to the hub: every `intervalMs` when it changed, and at least
 * every `heartbeatMs` so a restarted hub (which keeps reports in memory)
 * learns them again. A failed read keeps the last good value.
 * @template T
 * @param {{
 *   hubUrl: string, secret: string, deviceId: string,
 *   route: string,
 *   tag: string,
 *   what: string,
 *   read: () => T | null,
 *   body: (value: T) => Record<string, unknown>,
 *   fetchImpl?: typeof fetch,
 *   now?: () => number,
 *   intervalMs?: number,
 *   heartbeatMs?: number,
 *   logger?: { log: (line: string) => void }
 * }} options `tag` prefixes log lines; `what` names the data in read errors
 */
function createLocalReporter({
  hubUrl, secret, deviceId, route, tag, what, read, body, fetchImpl = fetch,
  now = () => Date.now(), intervalMs = 60_000, heartbeatMs = 5 * 60_000, logger = { log() {} }
}) {
  const url = `${String(hubUrl).replace(/\/+$/, '')}${route}`;
  /** @type {string | null} */
  let lastSent = null;
  let lastSentAt = 0;
  /** @type {T | null} */
  let lastRead = null;
  let lastProblem = '';
  /** @type {NodeJS.Timeout | null} */
  let timer = null;

  /**
   * Logs a problem once until it changes, so an offline hub cannot fill the log.
   * @param {string} problem '' when reporting works again
   */
  function report(problem) {
    if (problem === lastProblem) return;
    lastProblem = problem;
    logger.log(problem ? `[${tag}] ${problem}` : `[${tag}] reporting to the hub again`);
  }

  async function tick() {
    /** @type {T | null} */
    let value;
    try { value = read(); } catch (error) { value = null; report(`could not read ${what}: ${/** @type {Error} */ (error).message}`); }
    if (value) lastRead = value;
    if (!lastRead) return false;
    const payload = JSON.stringify({ deviceId, ...body(lastRead) });
    if (payload === lastSent && now() - lastSentAt < heartbeatMs) return false;
    try {
      const response = await fetchImpl(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', ...(secret ? { authorization: `Bearer ${secret}` } : {}) },
        body: payload,
        signal: AbortSignal.timeout(10_000)
      });
      if (!response.ok) {
        // 404: a hub from before this route; it will accept once updated.
        report(`hub answered ${response.status}`);
        return false;
      }
      lastSent = payload;
      lastSentAt = now();
      report('');
      return true;
    } catch (error) {
      report(`could not reach the hub: ${/** @type {Error} */ (error).message}`);
      return false;
    }
  }

  return {
    tick,
    start() {
      if (timer) return;
      const run = () => { tick().catch(() => {}); };
      run();
      timer = setInterval(run, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    }
  };
}

/**
 * The agent's own settings, read the way the agent reads them: `app/.env`
 * (Windows installs) under the process environment (the macOS LaunchAgent).
 * Null when this PC does not track `client` or has no hub to report to.
 * @param {string} client @param {string} appDir @param {NodeJS.ProcessEnv} [env]
 */
function reporterSettings(client, appDir, env = process.env) {
  /** @type {Record<string, string>} */
  let fileEnv = {};
  try { fileEnv = require('dotenv').parse(fs.readFileSync(path.join(appDir, '.env'))); } catch (_) { /* no .env */ }
  const merged = { ...fileEnv, ...env };
  const clients = String(merged.TOKEN_MONITOR_CLIENTS || '').split(',').map((c) => c.trim().toLowerCase());
  const hubUrl = String(merged.TOKEN_MONITOR_HUB_URL || '').trim();
  const deviceId = String(merged.TOKEN_MONITOR_DEVICE_ID || '').trim();
  if (!clients.includes(client) || !hubUrl || !deviceId) return null;
  return { hubUrl, deviceId, secret: String(merged.TOKEN_MONITOR_SECRET || '').trim() };
}

module.exports = { createLocalReporter, reporterSettings };
