'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { createOrgExtension } = require('../../src/org/extension');
const { createCentralPolling } = require('../../src/org/central');
const { POLL_INTERVAL_MS } = require('../../src/org/central/poller');
const { buildOverview } = require('../../src/org/observe');
const { createOrgStore } = require('../../src/org/store');
const { claudeRow, device } = require('./fixtures');
const {
  CLAUDE_SECRET, CURSOR_SECRET, claudeAccountId, claudeTransport, cursorAccountId, cursorTransport
} = require('./centralFixtures');

const PASSWORD = 'manager-pass';
const START = Date.parse('2026-12-10T10:00:00.000Z');
const STALE_AFTER_MS = 15 * 60_000;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-org-central-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function quietLogger() {
  const lines = [];
  const record = (...args) => lines.push(args.map(String).join(' '));
  return { lines, warn: record, error: record, log: record };
}

/** An org extension behind a real HTTP server, with a fixture transport and a movable clock. */
async function startAdmin(t, { transport, devices = [] } = {}) {
  const dir = tempDir(t);
  const clock = { now: START };
  const logger = quietLogger();
  const credentialsFile = path.join(dir, 'org-credentials.json');
  const ext = createOrgExtension({
    getDevices: () => devices, staleAfterMs: STALE_AFTER_MS, deviceSecret: 'device-secret', adminPassword: PASSWORD,
    orgDataFile: path.join(dir, 'org.json'), orgCredentialsFile: credentialsFile,
    centralTransport: transport, now: () => clock.now, logger
  });
  const server = http.createServer((req, res) => {
    ext.handle(req, res, new URL(req.url, 'http://localhost')).then((handled) => {
      if (!handled) { res.writeHead(404); res.end(); }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    ext.stop();
    return new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/admin/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD })
  });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  async function call(method, pathname, body) {
    const response = await fetch(`${base}${pathname}`, {
      method,
      headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const text = await response.text();
    return { status: response.status, text, json: text ? JSON.parse(text) : null };
  }
  return { ext, call, clock, logger, credentialsFile, dir };
}

const sourcePath = (accountId) => `/admin/api/accounts/${encodeURIComponent(accountId)}/central-source`;

test('PUT verifies a Claude session, stores it, and never returns it', async (t) => {
  const claude = claudeTransport();
  const { call, credentialsFile, logger } = await startAdmin(t, { transport: claude.transport });
  const accountId = claudeAccountId();

  const put = await call('PUT', sourcePath(accountId), { kind: 'claude-web', secret: CLAUDE_SECRET });
  assert.equal(put.status, 200, put.text);
  assert.equal(put.json.accountId, accountId);
  assert.deepEqual(
    { configured: put.json.centralSource.configured, kind: put.json.centralSource.kind, lastError: put.json.centralSource.lastError },
    { configured: true, kind: 'claude-web', lastError: null }
  );
  assert.equal(put.json.centralSource.lastOkAt, new Date(START).toISOString());

  const get = await call('GET', sourcePath(accountId));
  const overview = await call('GET', '/admin/api/overview');
  for (const response of [put, get, overview]) {
    assert.ok(!response.text.includes('SECRETVALUE'), 'a secret leaked into an API response');
    assert.ok(!response.text.includes('sk-ant-'), 'a session key leaked into an API response');
  }
  assert.ok(!logger.lines.some((line) => line.includes('SECRETVALUE')), 'a secret leaked into the log');

  // The provider saw the pasted session; the secret lives only in the file.
  assert.ok(claude.calls.every((c) => new URL(c.url).origin === 'https://claude.ai'));
  assert.equal(claude.calls[0].headers.cookie, `sessionKey=${CLAUDE_SECRET}`);
  assert.ok(fs.readFileSync(credentialsFile, 'utf8').includes(CLAUDE_SECRET));

  const account = overview.json.accounts.find((a) => a.id === accountId);
  assert.ok(account, 'the verified account joins the overview');
  assert.equal(account.observed.source, 'central');
  assert.deepEqual(account.observed.primary, { usedPercent: 30, resetsAt: '2026-12-14T00:00:00.000Z' });
  assert.deepEqual(account.observed.session, { usedPercent: 10, resetsAt: '2026-12-10T15:00:00.000Z' });
  assert.equal(account.displayName, 'chat@example.com');
  assert.equal(account.centralSource.configured, true);
});

test('a session that reads a different account is refused and not stored', async (t) => {
  const claude = claudeTransport({ accountUuid: 'someone-else' });
  const { call, credentialsFile } = await startAdmin(t, { transport: claude.transport });
  const target = claudeAccountId();

  const put = await call('PUT', sourcePath(target), { kind: 'claude-web', secret: CLAUDE_SECRET });
  assert.equal(put.status, 409);
  assert.equal(put.json.error, 'account_mismatch');
  assert.equal(put.json.actualAccountId, claudeAccountId('someone-else'));
  assert.ok(!put.text.includes('SECRETVALUE'));
  assert.equal(fs.existsSync(credentialsFile), false);
  assert.deepEqual((await call('GET', sourcePath(target))).json.centralSource, { configured: false });
});

test('invalid input is rejected before any provider request', async (t) => {
  const claude = claudeTransport();
  const { call } = await startAdmin(t, { transport: claude.transport });
  const accountId = claudeAccountId();

  const badSecret = await call('PUT', sourcePath(accountId), { kind: 'claude-web', secret: 'not-a-session-key' });
  assert.equal(badSecret.status, 400);
  assert.ok(!badSecret.text.includes('not-a-session-key'));
  assert.equal((await call('PUT', sourcePath(accountId), { kind: 'cursor-web', secret: CURSOR_SECRET })).status, 400);
  assert.equal((await call('PUT', sourcePath(accountId), { kind: 'imap', secret: 'x' })).status, 400);
  assert.equal((await call('PUT', sourcePath('openai:abc'), { kind: 'claude-web', secret: CLAUDE_SECRET })).status, 400);
  assert.equal(claude.calls.length, 0, 'no request may leave for an invalid session');
});

test('a rejected session is reported and not stored', async (t) => {
  const claude = claudeTransport({ status: 401 });
  const { call, credentialsFile } = await startAdmin(t, { transport: claude.transport });

  const put = await call('PUT', sourcePath(claudeAccountId()), { kind: 'claude-web', secret: CLAUDE_SECRET });
  assert.equal(put.status, 400);
  assert.equal(put.json.error, 'session_rejected');
  assert.equal(fs.existsSync(credentialsFile), false);
});

test('POST discovers the account a pasted Cursor session belongs to', async (t) => {
  const cursor = cursorTransport();
  const { call, credentialsFile } = await startAdmin(t, { transport: cursor.transport });

  const post = await call('POST', '/admin/api/central-sources', { kind: 'cursor-web', secret: `WorkosCursorSessionToken=${CURSOR_SECRET}` });
  assert.equal(post.status, 200, post.text);
  assert.equal(post.json.accountId, cursorAccountId());
  assert.ok(!post.text.includes('CURSORSECRETVALUE'));
  assert.ok(cursor.calls.every((c) => ['https://cursor.com', 'https://api2.cursor.sh'].includes(new URL(c.url).origin)));
  assert.ok(fs.readFileSync(credentialsFile, 'utf8').includes(CURSOR_SECRET));

  const overview = await call('GET', '/admin/api/overview');
  assert.ok(!overview.text.includes('CURSORSECRETVALUE'));
  const account = overview.json.accounts.find((a) => a.id === cursorAccountId());
  assert.equal(account.observed.source, 'central');
  assert.equal(account.observed.primary.usedPercent, 55);
  assert.equal(account.observed.session, null);
});

test('DELETE removes the stored session and its reading', async (t) => {
  const claude = claudeTransport();
  const { call, credentialsFile } = await startAdmin(t, { transport: claude.transport });
  const accountId = claudeAccountId();
  assert.equal((await call('PUT', sourcePath(accountId), { kind: 'claude-web', secret: CLAUDE_SECRET })).status, 200);

  const del = await call('DELETE', sourcePath(accountId));
  assert.equal(del.status, 200);
  assert.deepEqual(del.json.centralSource, { configured: false });
  assert.ok(!fs.readFileSync(credentialsFile, 'utf8').includes(CLAUDE_SECRET));
  const account = (await call('GET', '/admin/api/overview')).json.accounts.find((a) => a.id === accountId);
  assert.equal(account.observed, null);
});

test('central routes require the admin session', async (t) => {
  const { ext } = await startAdmin(t, { transport: claudeTransport().transport });
  const server = http.createServer((req, res) => { ext.handle(req, res, new URL(req.url, 'http://localhost')); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(`${base}${sourcePath(claudeAccountId())}`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'claude-web', secret: CLAUDE_SECRET })
  });
  assert.equal(response.status, 401);
});

/** createCentralPolling on a real store, for poller-level tests. */
function polling(t, transport) {
  const dir = tempDir(t);
  const clock = { now: START };
  const store = createOrgStore({ dataFile: path.join(dir, 'org.json') });
  const central = createCentralPolling({
    store, transport, credentialsFile: path.join(dir, 'org-credentials.json'), now: () => clock.now, logger: quietLogger()
  });
  t.after(() => central.stop());
  return { central, clock, store, credentialsFile: path.join(dir, 'org-credentials.json') };
}

async function configureClaude(central, clock) {
  const probe = await central.poller.probe({ kind: 'claude-web', secret: `sessionKey=${CLAUDE_SECRET}`, organizationId: '', expectedAccountId: claudeAccountId() });
  assert.equal(probe.ok, true);
  central.credentials.set(claudeAccountId(), { kind: 'claude-web', secret: probe.secret });
  central.poller.accept(claudeAccountId(), probe.row, clock.now);
}

test('polls every five minutes and backs off on failures', async (t) => {
  const claude = claudeTransport();
  const { central, clock } = polling(t, claude.transport);
  await configureClaude(central, clock);
  const accountId = claudeAccountId();
  const status = () => central.poller.status(accountId);
  assert.equal(status().nextPollAt, new Date(START + POLL_INTERVAL_MS).toISOString());

  const requestsBefore = claude.calls.length;
  central.poller.tick(START + POLL_INTERVAL_MS - 1);
  assert.equal(claude.calls.length, requestsBefore, 'not due yet');

  claude.state.status = 401;
  clock.now = START + POLL_INTERVAL_MS;
  await central.poller.pollNow(accountId);
  assert.equal(status().lastErrorCode, 'unauthorized');
  assert.match(status().lastError, /Paste a fresh one/);
  assert.equal(status().nextPollAt, new Date(clock.now + 2 * POLL_INTERVAL_MS).toISOString());

  clock.now += 2 * POLL_INTERVAL_MS;
  await central.poller.pollNow(accountId);
  assert.equal(status().nextPollAt, new Date(clock.now + 4 * POLL_INTERVAL_MS).toISOString());
  // The last good reading stays while the source is failing.
  assert.equal(central.poller.reading(accountId).row.windows.find((w) => w.kind === 'weekly').usedPercent, 30);

  claude.state.status = 200;
  claude.state.weekly = 45;
  clock.now += 4 * POLL_INTERVAL_MS;
  await central.poller.pollNow(accountId);
  assert.equal(status().lastError, null);
  assert.equal(status().lastOkAt, new Date(clock.now).toISOString());
  assert.equal(status().nextPollAt, new Date(clock.now + POLL_INTERVAL_MS).toISOString());
  assert.equal(central.poller.reading(accountId).row.windows.find((w) => w.kind === 'weekly').usedPercent, 45);
});

test('a scheduled poll that reads another account stops until the session is replaced', async (t) => {
  const cursor = cursorTransport();
  const { central, clock } = polling(t, cursor.transport);
  const accountId = cursorAccountId();
  const probe = await central.poller.probe({ kind: 'cursor-web', secret: CURSOR_SECRET, organizationId: '', expectedAccountId: accountId });
  assert.equal(probe.ok, true);
  central.credentials.set(accountId, { kind: 'cursor-web', secret: probe.secret });
  central.poller.accept(accountId, probe.row, clock.now);

  // Cursor's user-info cache holds for an hour; past it, /api/auth/me is read again.
  cursor.state.userId = 'user_SOMEONEELSE';
  cursor.state.included = 99;
  clock.now = START + 2 * 60 * 60_000;
  await central.poller.pollNow(accountId);
  const status = central.poller.status(accountId);
  assert.equal(status.lastErrorCode, 'account_mismatch');
  assert.equal(status.nextPollAt, null);
  assert.equal(central.poller.reading(accountId).row.windows[0].usedPercent, 55,
    'the other account\'s reading is never used');

  const requests = cursor.calls.length;
  central.poller.tick(clock.now + 24 * 60 * 60_000);
  assert.equal(cursor.calls.length, requests, 'a mismatched source is not polled again');
});

test('a session renewed by the provider replaces the stored one', async (t) => {
  const claude = claudeTransport();
  const { central, clock, credentialsFile } = polling(t, claude.transport);
  await configureClaude(central, clock);

  claude.state.renewTo = 'sk-ant-sid01-RENEWEDVALUE';
  clock.now += POLL_INTERVAL_MS;
  await central.poller.pollNow(claudeAccountId());
  const stored = fs.readFileSync(credentialsFile, 'utf8');
  assert.ok(stored.includes('RENEWEDVALUE'));
  assert.ok(!stored.includes('SECRETVALUE'));
});

test('a central reading fills observed only when no fresher device reading exists', async (t) => {
  const claude = claudeTransport({ weekly: 30 });
  const { central, store } = polling(t, claude.transport);
  const accountId = claudeAccountId();
  const accountKey = accountId.slice('claude:'.length);
  const centralRow = (updatedAt) => ({ ...claudeRow({ accountKey, weekly: 30, session: 5, email: 'chat@example.com', updatedAt }) });
  const deviceAt = '2026-12-10T10:00:00.000Z';
  const devices = [device({ deviceId: 'arun@ARUN-PC', updatedAt: deviceAt, rows: [claudeRow({ accountKey, weekly: 70, updatedAt: deviceAt })] })];
  const overviewAt = (now) => {
    const overview = buildOverview(devices, store.get(), { now, staleAfterMs: STALE_AFTER_MS });
    central.decorateOverview(overview);
    return overview.accounts.find((a) => a.id === accountId);
  };
  central.credentials.set(accountId, { kind: 'claude-web', secret: `sessionKey=${CLAUDE_SECRET}` });

  // Older central reading: the device wins.
  central.poller.accept(accountId, centralRow('2026-12-10T09:58:00.000Z'), Date.parse('2026-12-10T09:58:00.000Z'));
  let account = overviewAt(Date.parse('2026-12-10T10:01:00.000Z'));
  assert.equal(account.observed.source, 'device');
  assert.equal(account.observed.primary.usedPercent, 70);
  assert.equal(account.centralSource.configured, true);

  // Newer central reading: central wins.
  central.poller.accept(accountId, centralRow('2026-12-10T10:02:00.000Z'), Date.parse('2026-12-10T10:02:00.000Z'));
  account = overviewAt(Date.parse('2026-12-10T10:03:00.000Z'));
  assert.equal(account.observed.source, 'central');
  assert.equal(account.observed.primary.usedPercent, 30);
  assert.equal(account.observed.updatedAt, '2026-12-10T10:02:00.000Z');
  // Device-derived fields are untouched.
  assert.deepEqual(account.devices, ['arun@ARUN-PC']);

  // Device gone stale: its reading no longer counts, so central fills in.
  account = overviewAt(Date.parse('2026-12-10T12:00:00.000Z'));
  assert.equal(account.observed.source, 'central');

  // A fresh device reading newer than central wins again.
  const laterAt = '2026-12-10T12:05:00.000Z';
  devices[0] = device({ deviceId: 'arun@ARUN-PC', updatedAt: laterAt, rows: [claudeRow({ accountKey, weekly: 72, updatedAt: laterAt })] });
  account = overviewAt(Date.parse('2026-12-10T12:06:00.000Z'));
  assert.equal(account.observed.source, 'device');
  assert.equal(account.observed.primary.usedPercent, 72);
});

test('stop abandons an in-flight poll', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const claude = claudeTransport();
  const slow = async (url, init) => {
    await Promise.race([gate, new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal.reason)))]);
    return claude.transport(url, init);
  };
  const { central } = polling(t, slow);
  central.credentials.set(claudeAccountId(), { kind: 'claude-web', secret: `sessionKey=${CLAUDE_SECRET}` });
  const pending = central.poller.pollNow(claudeAccountId());
  central.stop();
  release();
  await pending;
  const status = central.poller.status(claudeAccountId());
  assert.equal(status.lastOkAt, null);
  assert.equal(status.lastError, null);
  assert.equal(central.poller.reading(claudeAccountId()), null);
});

test('history projects from a central reading (D decorates the overview before A)', async (t) => {
  const claude = claudeTransport();
  const { call } = await startAdmin(t, { transport: claude.transport });
  const accountId = claudeAccountId();
  assert.equal((await call('PUT', sourcePath(accountId), { kind: 'claude-web', secret: CLAUDE_SECRET })).status, 200);

  const account = (await call('GET', '/admin/api/overview')).json.accounts.find((a) => a.id === accountId);
  assert.equal(account.observed.source, 'central');
  assert.ok(account.projection, 'an account read only centrally still gets a projection');
  assert.equal(account.projection.usedPercent, 30);
  assert.equal(account.projection.resetsAt, '2026-12-14T00:00:00.000Z');
});
