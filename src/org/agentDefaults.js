// @ts-check
'use strict';

// The org agent's environment (D2, D5, D9). The Windows and macOS installers
// run this file with their bundled Node so the device-id slug and env layout
// live in one place instead of being re-implemented in PowerShell and shell.
// Every key written here is an existing agent key (see .env.example); the org
// edition adds no agent env of its own (D11).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { slugifyPerson } = require('./store');

const DEFAULT_HUB_PORT = 17321;

/** Org agents collect only the v1 tools (D3) and send numbers only (D5). */
const ORG_AGENT_FIXED_ENV = Object.freeze({
  TOKEN_MONITOR_CLIENTS: 'claude,cursor',
  TOKEN_MONITOR_LIMITS_ENABLED: '1',
  TOKEN_MONITOR_LIMIT_PROVIDERS: 'claude,cursor',
  TOKEN_MONITOR_PROJECTS_ENABLED: '0',
  TOKEN_MONITOR_SYNC_SESSION_TITLES: '0'
});

/**
 * Host part of the device id. Case is kept so the dashboard shows the name the
 * PC owner recognises; characters that would need escaping in a URL path are
 * folded to '-'. A macOS Bonjour suffix is dropped.
 * @param {string} hostname
 */
function sanitizeHostname(hostname) {
  return String(hostname ?? '')
    .trim()
    .replace(/\.local$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 63);
}

/**
 * `<person-slug>@<hostname>` (D2). The hub derives the person from the part
 * before '@' with the same slugifyPerson().
 * @param {string} personName
 * @param {string} [hostname]
 */
function orgDeviceId(personName, hostname = os.hostname()) {
  const slug = slugifyPerson(personName);
  if (!slug) throw new Error('Enter a name with at least one Latin letter or digit, for example "Arun K"');
  const host = sanitizeHostname(hostname);
  if (!host) throw new Error(`Cannot build a device name from hostname ${JSON.stringify(hostname)}`);
  return `${slug}@${host}`;
}

/**
 * Accepts what a manager types: `192.168.1.10`, `hub-pc:17321` or a full URL.
 * Without a scheme the hub's default port is assumed; with one, the URL is
 * taken as given (a reverse proxy may sit on 80/443).
 * @param {string} input
 */
function normalizeHubUrl(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new Error('Enter the hub address, for example 192.168.1.10');
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
  let url;
  try {
    url = new URL(hasScheme ? raw : `http://${raw}`);
  } catch {
    throw new Error(`Not a valid hub address: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`The hub address must start with http:// or https:// (got ${url.protocol})`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('The hub address must not contain a user name, query or fragment');
  }
  if (!hasScheme && !url.port) url.port = String(DEFAULT_HUB_PORT);
  return url.toString().replace(/\/+$/, '');
}

/**
 * @param {{ personName: string, hubUrl: string, secret: string, hostname?: string, sharedDir?: string }} options
 * @returns {Record<string, string>}
 */
function buildOrgAgentEnv({ personName, hubUrl, secret, hostname = os.hostname(), sharedDir }) {
  const trimmedSecret = String(secret ?? '').trim();
  if (!trimmedSecret) throw new Error('Enter the hub secret (TOKEN_MONITOR_SECRET from the hub machine)');
  /** @type {Record<string, string>} */
  const env = {
    TOKEN_MONITOR_HUB_URL: normalizeHubUrl(hubUrl),
    TOKEN_MONITOR_SECRET: trimmedSecret,
    TOKEN_MONITOR_DEVICE_ID: orgDeviceId(personName, hostname),
    ...ORG_AGENT_FIXED_ENV
  };
  // Keeps the agent's state beside the installed copy so the uninstaller can
  // remove it, and away from a Token Monitor widget's data on the same PC.
  if (sharedDir) env.TOKEN_MONITOR_SHARED_DIR = sharedDir;
  return env;
}

/**
 * dotenv value quoting: bare when safe, otherwise single quotes (literal), or
 * double quotes when the value itself holds a single quote.
 * @param {string} value
 */
function formatEnvValue(value) {
  const text = String(value);
  if (/[\r\n]/.test(text)) throw new Error('Env values cannot contain line breaks');
  if (/^[A-Za-z0-9_./:@,+-]*$/.test(text)) return text;
  if (!text.includes("'")) return `'${text}'`;
  if (!text.includes('"') && !text.includes('\\') && !text.includes('$')) return `"${text}"`;
  throw new Error('Env value contains both quote kinds; choose a secret without quotes');
}

/**
 * @param {Record<string, string>} env
 * @param {{ comment?: string }} [options]
 */
function formatEnvFile(env, { comment } = {}) {
  const lines = [];
  if (comment) for (const line of comment.split('\n')) lines.push(`# ${line}`.trimEnd());
  for (const [key, value] of Object.entries(env)) lines.push(`${key}=${formatEnvValue(value)}`);
  return `${lines.join('\n')}\n`;
}

/**
 * Reachability and secret check the installers run after writing the env.
 * Never throws: the hub may simply be off while a PC is being set up.
 * @param {{ hubUrl: string, secret: string, fetchImpl?: typeof fetch, timeoutMs?: number }} options
 * @returns {Promise<{ ok: boolean, reachable: boolean, authorized: boolean | null, orgHub: boolean | null, message: string }>}
 */
async function checkHub({ hubUrl, secret, fetchImpl = fetch, timeoutMs = 5000 }) {
  /** @param {string} pathname @param {Record<string, string>} [headers] */
  const get = (pathname, headers = {}) => fetchImpl(`${hubUrl}${pathname}`, {
    headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs)
  });
  let health;
  try {
    const response = await get('/api/health');
    if (!response.ok) {
      return { ok: false, reachable: true, authorized: null, orgHub: null, message: `The hub answered ${response.status} at ${hubUrl}/api/health` };
    }
    health = /** @type {{ deployment?: string }} */ (await response.json());
  } catch (error) {
    return { ok: false, reachable: false, authorized: null, orgHub: null, message: `Cannot reach the hub at ${hubUrl} (${/** @type {Error} */ (error).message})` };
  }
  const orgHub = health?.deployment === 'org';
  let response;
  try {
    response = await get('/api/devices', { authorization: `Bearer ${secret}` });
  } catch (error) {
    return { ok: false, reachable: false, authorized: null, orgHub, message: `The hub stopped answering (${/** @type {Error} */ (error).message})` };
  }
  if (!response.ok && response.status !== 401) {
    return { ok: false, reachable: true, authorized: null, orgHub, message: `The hub answered ${response.status} when checking the secret` };
  }
  if (!response.ok) return { ok: false, reachable: true, authorized: false, orgHub, message: 'The hub rejected the secret' };
  return {
    ok: true,
    reachable: true,
    authorized: true,
    orgHub,
    message: orgHub ? 'Hub reachable and secret accepted' : 'Secret accepted, but this hub is not an org hub (npm run org:hub)'
  };
}

/**
 * @param {string} filePath
 * @returns {Record<string, string>} empty when the file is missing
 */
function readEnvFile(filePath) {
  try {
    return require('dotenv').parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return {};
    throw error;
  }
}

const USAGE = `Usage:
  node src/org/agentDefaults.js write --person <name> --hub <address> --out <.env path>
       [--hostname <name>] [--shared-dir <dir>]
  node src/org/agentDefaults.js preview --person <name> [--hostname <name>]
  node src/org/agentDefaults.js check (--hub <address> | --env <.env path>)

The secret is read from the TOKEN_MONITOR_SECRET environment variable, never
from the command line. "write" keeps the secret of an existing --out file when
none is given (reinstall / upgrade). "check --env" uses the hub address and
secret saved in that file.`;

/**
 * @param {string[]} argv
 * @param {{ env?: NodeJS.ProcessEnv, stdout?: (text: string) => void, fetchImpl?: typeof fetch }} [io]
 * @returns {Promise<number>} exit code
 */
async function main(argv, { env = process.env, stdout = (text) => process.stdout.write(text), fetchImpl = fetch } = {}) {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      person: { type: 'string' },
      hub: { type: 'string' },
      out: { type: 'string' },
      env: { type: 'string' },
      hostname: { type: 'string' },
      'shared-dir': { type: 'string' }
    },
    strict: true
  });
  const print = (/** @type {unknown} */ value) => stdout(`${JSON.stringify(value, null, 2)}\n`);
  const envSecret = String(env.TOKEN_MONITOR_SECRET || '').trim();

  if (command === 'preview') {
    print({ deviceId: orgDeviceId(values.person || '', values.hostname || os.hostname()), ...ORG_AGENT_FIXED_ENV });
    return 0;
  }
  if (command === 'check') {
    const saved = values.env ? readEnvFile(path.resolve(values.env)) : {};
    const hubUrl = normalizeHubUrl(values.hub || saved.TOKEN_MONITOR_HUB_URL || '');
    const secret = envSecret || String(saved.TOKEN_MONITOR_SECRET || '').trim();
    const result = await checkHub({ hubUrl, secret, fetchImpl });
    print(result);
    return result.ok ? 0 : 3;
  }
  if (command === 'write') {
    if (!values.out) throw new Error('--out is required');
    const out = path.resolve(values.out);
    const secret = envSecret || String(readEnvFile(out).TOKEN_MONITOR_SECRET || '').trim();
    const agentEnv = buildOrgAgentEnv({
      personName: values.person || '',
      hubUrl: values.hub || '',
      secret,
      hostname: values.hostname || os.hostname(),
      sharedDir: values['shared-dir']
    });
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const content = formatEnvFile(agentEnv, {
      comment: `Token Monitor org agent, written by the installer on ${new Date().toISOString()}.\nRe-run the installer to change these values.`
    });
    const temp = `${out}.tmp-${process.pid}`;
    fs.writeFileSync(temp, content, { mode: 0o600 });
    fs.renameSync(temp, out);
    print({ out, deviceId: agentEnv.TOKEN_MONITOR_DEVICE_ID, hubUrl: agentEnv.TOKEN_MONITOR_HUB_URL });
    return 0;
  }
  stdout(`${USAGE}\n`);
  return command ? 2 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  DEFAULT_HUB_PORT,
  ORG_AGENT_FIXED_ENV,
  buildOrgAgentEnv,
  checkHub,
  formatEnvFile,
  formatEnvValue,
  main,
  normalizeHubUrl,
  orgDeviceId,
  sanitizeHostname
};
