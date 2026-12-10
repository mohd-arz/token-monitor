// @ts-check
'use strict';

const crypto = require('node:crypto');
const { timingSafeEqualText } = require('../shared/http');

const COOKIE_NAME = 'tm_admin';
const LOGIN_WINDOW_MS = 60_000;
const MAX_FAILURES_PER_WINDOW = 5;
const MAX_SESSIONS = 200;

/** @param {string | undefined} header */
function parseCookies(header) {
  /** @type {Record<string, string>} */
  const cookies = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return cookies;
}

/**
 * Manager authentication for /admin (D13). Sessions are random tokens held in
 * memory: a hub restart logs managers out, which is acceptable for an office
 * tool and keeps no session secret on disk.
 * @param {{ password: string, sessionHours?: number, now?: () => number }} options
 */
function createAdminAuth({ password, sessionHours = 12, now = () => Date.now() }) {
  if (!password) throw new Error('TOKEN_MONITOR_ADMIN_PASSWORD is required for the org hub');
  const sessionMs = Math.max(1, sessionHours) * 3_600_000;
  /** @type {Map<string, number>} token hash -> expiresAt */
  const sessions = new Map();
  /** @type {Map<string, { count: number, windowStart: number }>} */
  const failures = new Map();

  /** @param {string} token */
  const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

  function sweep() {
    const time = now();
    for (const [key, expiresAt] of sessions) if (expiresAt <= time) sessions.delete(key);
    for (const [ip, entry] of failures) if (time - entry.windowStart >= LOGIN_WINDOW_MS) failures.delete(ip);
  }

  /** @param {string} ip */
  function isRateLimited(ip) {
    const entry = failures.get(ip);
    return Boolean(entry && now() - entry.windowStart < LOGIN_WINDOW_MS && entry.count >= MAX_FAILURES_PER_WINDOW);
  }

  /**
   * @param {string} ip
   * @param {unknown} candidate
   * @returns {{ ok: true, token: string, expiresAt: number } | { ok: false, reason: 'rate_limited' | 'unauthorized' }}
   */
  function login(ip, candidate) {
    sweep();
    if (isRateLimited(ip)) return { ok: false, reason: 'rate_limited' };
    if (typeof candidate !== 'string' || !timingSafeEqualText(candidate, password)) {
      const entry = failures.get(ip);
      if (entry && now() - entry.windowStart < LOGIN_WINDOW_MS) entry.count += 1;
      else failures.set(ip, { count: 1, windowStart: now() });
      return { ok: false, reason: 'unauthorized' };
    }
    failures.delete(ip);
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = [...sessions.entries()].sort((a, b) => a[1] - b[1])[0];
      if (oldest) sessions.delete(oldest[0]);
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const expiresAt = now() + sessionMs;
    sessions.set(hashToken(token), expiresAt);
    return { ok: true, token, expiresAt };
  }

  /** @param {import('node:http').IncomingMessage} req @returns {number | null} expiresAt */
  function sessionOf(req) {
    const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
    if (!token) return null;
    const key = hashToken(token);
    const expiresAt = sessions.get(key);
    if (!expiresAt) return null;
    if (expiresAt <= now()) {
      sessions.delete(key);
      return null;
    }
    return expiresAt;
  }

  /** @param {import('node:http').IncomingMessage} req */
  function logout(req) {
    const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
    if (token) sessions.delete(hashToken(token));
  }

  /** @param {string} token @param {number} expiresAt @param {boolean} secure */
  function sessionCookie(token, expiresAt, secure) {
    const maxAge = Math.max(0, Math.floor((expiresAt - now()) / 1000));
    return `${COOKIE_NAME}=${token}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  }

  function clearedCookie() {
    return `${COOKIE_NAME}=; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=0`;
  }

  return { login, logout, sessionOf, sessionCookie, clearedCookie };
}

module.exports = { COOKIE_NAME, createAdminAuth, parseCookies };
