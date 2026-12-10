// @ts-check
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readJsonBody } = require('../shared/http');
const { OrgInputError } = require('./store');

const PUBLIC_DIR = path.join(__dirname, 'public');
const STATIC_TYPES = /** @type {Record<string, string>} */ ({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8'
});
const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY'
};
const HTML_CSP = "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

/**
 * @typedef {import('node:http').IncomingMessage} Req
 * @typedef {import('node:http').ServerResponse} Res
 * @typedef {{ status?: number, body?: unknown, headers?: Record<string, string | undefined> }} RouteResult
 * @typedef {{ req: Req, res: Res, url: URL, params: string[], body: any }} RouteContext
 * @typedef {(ctx: RouteContext) => RouteResult | Promise<RouteResult>} RouteHandler
 * @typedef {{ method: string, pattern: RegExp, handler: RouteHandler, auth: boolean }} Route
 */

/** @param {Res} res @param {number} status @param {unknown} body @param {Record<string, string | undefined>} [headers] */
function sendAdminJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body ?? {});
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    ...Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined))
  });
  res.end(payload);
}

/** @param {Res} res @param {string} relative */
function sendStatic(res, relative) {
  const resolved = path.resolve(PUBLIC_DIR, relative);
  if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) return false;
  let content;
  try {
    content = fs.readFileSync(resolved);
  } catch (_) {
    return false;
  }
  const type = STATIC_TYPES[path.extname(resolved).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'content-type': type,
    'content-length': content.length,
    ...(type.startsWith('text/html') ? { 'content-security-policy': HTML_CSP } : {})
  });
  res.end(content);
  return true;
}

/** @param {Req} req */
function isSecureRequest(req) {
  return Boolean(/** @type {any} */ (req.socket).encrypted) || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

/**
 * Router for everything under /admin. Phase 1 workstreams register their API
 * routes with `get` / `put` / `post` / `del` from src/org/extension.js.
 * @param {{ auth: ReturnType<typeof import('./auth').createAdminAuth>, logger?: Pick<Console, 'error'> }} options
 */
function createAdminRouter({ auth, logger = console }) {
  /** @type {Route[]} */
  const routes = [];

  /** @param {string} method @returns {(pattern: RegExp, handler: RouteHandler, options?: { auth?: boolean }) => void} */
  const register = (method) => (pattern, handler, options = {}) => {
    routes.push({ method, pattern, handler, auth: options.auth !== false });
  };

  /** @type {(req: Req, res: Res, url: URL) => Promise<boolean>} */
  async function handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/admin' && !pathname.startsWith('/admin/')) return false;

    if (req.method === 'GET' && (pathname === '/admin' || pathname === '/admin/')) {
      if (!sendStatic(res, 'index.html')) sendAdminJson(res, 404, { error: 'not_found' });
      return true;
    }
    if (req.method === 'GET' && pathname.startsWith('/admin/static/')) {
      let relative;
      try { relative = decodeURIComponent(pathname.slice('/admin/static/'.length)); } catch (_) { relative = ''; }
      if (!relative || !sendStatic(res, relative)) sendAdminJson(res, 404, { error: 'not_found' });
      return true;
    }

    const route = routes.find((r) => r.method === req.method && r.pattern.test(pathname));
    if (!route) {
      sendAdminJson(res, 404, { error: 'not_found' });
      return true;
    }
    if (route.auth && auth.sessionOf(req) === null) {
      sendAdminJson(res, 401, { error: 'unauthorized' });
      return true;
    }

    let body;
    if (req.method !== 'GET' && req.method !== 'DELETE') {
      // A JSON content type cannot be sent by a plain HTML form, which together
      // with SameSite=Strict closes form-post CSRF on cookie-authenticated routes.
      if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
        sendAdminJson(res, 415, { error: 'unsupported_media_type' });
        return true;
      }
      try {
        body = await readJsonBody(req);
      } catch (error) {
        const code = /** @type {any} */ (error).code;
        sendAdminJson(res, code === 'payload_too_large' ? 413 : 400, { error: code === 'payload_too_large' ? 'payload_too_large' : 'invalid_json' });
        return true;
      }
    }

    const match = /** @type {RegExpExecArray} */ (route.pattern.exec(pathname));
    let params;
    try {
      params = match.slice(1).map((value) => decodeURIComponent(value));
    } catch (_) {
      sendAdminJson(res, 400, { error: 'bad_request', message: 'malformed path' });
      return true;
    }

    try {
      const result = await route.handler({ req, res, url, params, body });
      if (!res.headersSent) sendAdminJson(res, result?.status ?? 200, result?.body ?? { ok: true }, result?.headers);
    } catch (error) {
      if (error instanceof OrgInputError) {
        sendAdminJson(res, error.code === 'not_found' ? 404 : 400, { error: error.code, message: error.message });
      } else {
        logger.error('Org admin route failed:', error);
        if (!res.headersSent) sendAdminJson(res, 500, { error: 'internal_error' });
      }
    }
    return true;
  }

  return {
    handle,
    get: register('GET'),
    put: register('PUT'),
    post: register('POST'),
    del: register('DELETE')
  };
}

module.exports = { createAdminRouter, isSecureRequest, sendAdminJson };
