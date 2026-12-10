// @ts-check
'use strict';

const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { parseAccountId } = require('../store');
const { CENTRAL_KINDS } = require('./fetchers');

/**
 * @typedef {keyof typeof CENTRAL_KINDS} CentralKind
 * @typedef {{ kind: CentralKind, secret: string, organizationId: string, updatedAt: string }} CentralSource
 * @typedef {{ version: 1, sources: Record<string, CentralSource> }} CredentialsDocument
 * @typedef {(filePath: string) => void} RestrictFile
 * @typedef {(file: string, args: string[], options: childProcess.ExecFileSyncOptions) => string | Buffer} ExecFile
 */

/** @returns {CredentialsDocument} */
function emptyDocument() {
  return { version: 1, sources: {} };
}

/**
 * Validates a credentials file read from disk. Entries that are not a known
 * kind for a valid org account id are dropped with a warning.
 * @param {unknown} raw @param {Pick<Console, 'warn'>} logger
 * @returns {CredentialsDocument}
 */
function normalizeCredentials(raw, logger) {
  const doc = emptyDocument();
  const sources = raw && typeof raw === 'object' ? /** @type {any} */ (raw).sources : null;
  if (!sources || typeof sources !== 'object') return doc;
  for (const [accountId, entry] of Object.entries(sources)) {
    const parsed = parseAccountId(accountId);
    const kind = entry?.kind;
    const valid = parsed
      && Object.hasOwn(CENTRAL_KINDS, kind)
      && CENTRAL_KINDS[/** @type {CentralKind} */ (kind)] === parsed.provider
      && typeof entry.secret === 'string' && entry.secret;
    if (!valid) {
      logger.warn(`Org central credentials: ignoring an invalid entry for ${parsed ? accountId : 'an unknown account'}`);
      continue;
    }
    doc.sources[accountId] = {
      kind,
      secret: entry.secret,
      organizationId: typeof entry.organizationId === 'string' ? entry.organizationId : '',
      updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : ''
    };
  }
  return doc;
}

// Replaces the whole DACL with one protected entry for the current user.
// icacls cannot do this: /inheritance:r keeps explicit ACEs, and a file created
// by an elevated or SYSTEM process gets explicit SYSTEM and Administrators ACEs
// from the token's default DACL. The path arrives through the environment so it
// is never parsed as PowerShell.
const RESTRICT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User',
  '$security = New-Object System.Security.AccessControl.FileSecurity',
  '$security.SetAccessRuleProtection($true, $false)',
  "$security.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($user, 'FullControl', 'Allow')))",
  '[System.IO.File]::SetAccessControl($env:TOKEN_MONITOR_RESTRICT_PATH, $security)'
].join('; ');

/**
 * Restricts a file to the current user. POSIX: mode 0600. Windows: a protected
 * DACL holding a single full-control entry for the current user.
 * @param {{ platform?: NodeJS.Platform, execFileSync?: ExecFile }} [options]
 * @returns {RestrictFile}
 */
function createFileRestrictor({ platform = process.platform, execFileSync = childProcess.execFileSync } = {}) {
  if (platform !== 'win32') return (filePath) => fs.chmodSync(filePath, 0o600);
  // By absolute path: a PATH entry must not decide who may read the secrets.
  const powershell = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return (filePath) => {
    execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', RESTRICT_SCRIPT], {
      windowsHide: true,
      stdio: 'ignore',
      env: { ...process.env, TOKEN_MONITOR_RESTRICT_PATH: filePath }
    });
  };
}

/**
 * Writes JSON atomically into a file that is restricted before any secret is
 * written to it: the temp file is created empty, restricted, filled, then
 * renamed over the target (a same-volume rename keeps its permissions).
 * @param {string} filePath @param {unknown} value @param {RestrictFile} restrict
 */
function writeRestrictedJsonAtomic(filePath, value, restrict) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  const temporary = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    fs.closeSync(fs.openSync(temporary, 'wx', 0o600));
    restrict(temporary);
    const descriptor = fs.openSync(temporary, 'r+');
    try {
      fs.writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    fs.renameSync(temporary, filePath);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch (_) {}
    throw error;
  }
}

/**
 * Central-poll sessions (D10, D12): one entry per org account, kept in their
 * own restricted file and never returned by any API.
 * @param {{
 *   file: string,
 *   now?: () => number,
 *   restrict?: RestrictFile,
 *   logger?: Pick<Console, 'warn'>
 * }} options
 */
function createCentralCredentials({ file, now = () => Date.now(), restrict = createFileRestrictor(), logger = console }) {
  let doc = emptyDocument();
  /** @type {string} */
  let content = '';
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (/** @type {any} */ (error).code !== 'ENOENT') throw error;
  }
  if (content.trim()) doc = normalizeCredentials(JSON.parse(content), logger);

  /** @param {(draft: CredentialsDocument) => void} mutate */
  function update(mutate) {
    const draft = /** @type {CredentialsDocument} */ (structuredClone(doc));
    mutate(draft);
    writeRestrictedJsonAtomic(file, draft, restrict);
    doc = draft;
  }

  return {
    file,
    /** @returns {string[]} */
    accountIds: () => Object.keys(doc.sources),
    /** @param {string} accountId @returns {CentralSource | null} */
    get: (accountId) => (Object.hasOwn(doc.sources, accountId) ? doc.sources[accountId] : null),
    /**
     * @param {string} accountId
     * @param {{ kind: CentralKind, secret: string, organizationId?: string }} source
     */
    set(accountId, { kind, secret, organizationId = '' }) {
      update((draft) => {
        draft.sources[accountId] = { kind, secret, organizationId, updatedAt: new Date(now()).toISOString() };
      });
    },
    /**
     * Stores a provider-renewed session (Claude rotates `sessionKey`), but only
     * while the stored one is still the session that was renewed.
     * @param {string} accountId @param {string} previous @param {string} renewed
     */
    renew(accountId, previous, renewed) {
      const current = doc.sources[accountId];
      if (!current || current.secret !== previous) return false;
      update((draft) => {
        draft.sources[accountId] = { ...current, secret: renewed, updatedAt: new Date(now()).toISOString() };
      });
      return true;
    },
    /** @param {string} accountId */
    remove(accountId) {
      if (!Object.hasOwn(doc.sources, accountId)) return false;
      update((draft) => { delete draft.sources[accountId]; });
      return true;
    }
  };
}

module.exports = { createCentralCredentials, createFileRestrictor, normalizeCredentials, writeRestrictedJsonAtomic };
