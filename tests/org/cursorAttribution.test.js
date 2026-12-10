'use strict';

// D19: Cursor usage arrives from cursor.com for the whole account, so every PC
// on a shared login reports all of it. The hub credits each conversation to
// the PC that holds it locally.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createCursorConversationRegistry } = require('../../src/org/cursorRegistry');
const {
  CURSOR_CONVERSATIONS_PATH, createCursorLocalReporter, cursorReporterSettings, readLocalCursorConversations
} = require('../../src/org/cursorLocal');
const { createOrgHistory } = require('../../src/org/history');
const { buildOverview } = require('../../src/org/observe');
const { accountIdFor, normalizeDocument } = require('../../src/org/store');
const { CLAUDE_A, CURSOR_A, claudeRow, cursorRow, device } = require('./fixtures');

const NOW = Date.parse('2026-12-10T10:00:00.000Z');
const FRESH = '2026-12-10T09:59:00.000Z';
const CURSOR_ID = accountIdFor('cursor', CURSOR_A);
const CLAUDE_ID = accountIdFor('claude', CLAUDE_A);
const SECRET = 'device-secret';

const orgDoc = normalizeDocument({ people: { arun: { name: 'Arun' }, bala: { name: 'Bala' }, chitra: { name: 'Chitra' } } });

/** A Cursor session as the agent uploads it under today.sessions. */
function session(id, totalTokens) {
  return { [`cursor:${id}`]: { client: 'cursor', sessionId: id, totalTokens } };
}

/**
 * Three PCs on one Cursor login. Each reports the whole account: 300 tokens
 * over three conversations, c1 held on Arun's PC, c2 on Bala's, c3 on none.
 */
function sharedCursorDevices({ included = 55 } = {}) {
  const sessions = { ...session('c1', 100), ...session('c2', 150), ...session('c3', 50) };
  return ['arun@PC-1', 'bala@PC-2', 'chitra@PC-3'].map((deviceId) => device({
    deviceId, updatedAt: FRESH, tokens: { cursor: 300 }, rows: [cursorRow({ included, updatedAt: FRESH })], extraToday: { sessions }
  }));
}

const local = { 'arun@PC-1': new Set(['c1']), 'bala@PC-2': new Set(['c2', 'old-conversation']) };
const lookup = (deviceId) => local[deviceId] || null;

test('a shared Cursor login counts once, and each person gets only their own conversations', () => {
  const overview = buildOverview(sharedCursorDevices(), orgDoc, { now: NOW, staleAfterMs: 15 * 60_000, cursorConversations: lookup });
  const account = overview.accounts.find((a) => a.id === CURSOR_ID);
  assert.equal(account.todayTokens, 300, 'not 3 × 300: every PC reports the same account-wide usage');
  const byPerson = Object.fromEntries(account.people.map((p) => [p.unmatched ? 'unmatched' : p.personId, p.todayTokens]));
  assert.deepEqual(byPerson, { arun: 100, bala: 150, chitra: 0, unmatched: 50 });
  assert.deepEqual(account.unreportedDeviceIds, ['chitra@PC-3']);
  assert.deepEqual(account.people.find((p) => p.unmatched), { personId: null, deviceIds: [], todayTokens: 50, ambiguous: false, unmatched: true });
  const deviceTokens = Object.fromEntries(overview.devices.map((d) => [d.deviceId, d.todayTokens]));
  assert.deepEqual(deviceTokens, { 'arun@PC-1': 100, 'bala@PC-2': 150, 'chitra@PC-3': 0 });
});

test('with no PC reporting its conversations, Cursor still counts once, all unmatched', () => {
  const overview = buildOverview(sharedCursorDevices(), orgDoc, { now: NOW, staleAfterMs: 15 * 60_000 });
  const account = overview.accounts.find((a) => a.id === CURSOR_ID);
  assert.equal(account.todayTokens, 300);
  assert.equal(account.people.find((p) => p.unmatched).todayTokens, 300);
  assert.deepEqual(account.unreportedDeviceIds, ['arun@PC-1', 'bala@PC-2', 'chitra@PC-3']);
});

test('a conversation two PCs both list is credited once; Claude keeps adding up per PC', () => {
  const devices = [
    ...sharedCursorDevices().slice(0, 2),
    device({ deviceId: 'arun@PC-1b', updatedAt: FRESH, tokens: { claude: 40 }, rows: [claudeRow({ updatedAt: FRESH })] }),
    device({ deviceId: 'bala@PC-2b', updatedAt: FRESH, tokens: { claude: 60 }, rows: [claudeRow({ updatedAt: FRESH })] })
  ];
  const both = () => new Set(['c1']);
  const overview = buildOverview(devices, orgDoc, { now: NOW, staleAfterMs: 15 * 60_000, cursorConversations: both });
  const cursor = overview.accounts.find((a) => a.id === CURSOR_ID);
  assert.equal(cursor.people.reduce((sum, p) => sum + (p.unmatched ? 0 : p.todayTokens), 0), 100, 'c1 once, not twice');
  assert.equal(cursor.todayTokens, 300);
  const claude = overview.accounts.find((a) => a.id === CLAUDE_ID);
  assert.equal(claude.todayTokens, 100, 'Claude usage is per PC, so it still sums');
  assert.deepEqual(claude.unreportedDeviceIds, []);
});

test('history records each PC\'s own Cursor conversations and the account total once', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-org-cursor-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const history = createOrgHistory({ file: path.join(dir, 'org-history.json'), timeZone: 'UTC', logger: { error() {} } });
  const devices = sharedCursorDevices();
  history.tick({ at: NOW, devices, accounts: [], cursorConversations: lookup });
  history.tick({ at: NOW + 60_000, devices, accounts: [], cursorConversations: lookup });
  const day = history.query(new URLSearchParams({ accountId: CURSOR_ID, days: '1' }), orgDoc, NOW).days[0];
  assert.equal(day.tokens, 300);
  assert.deepEqual(day.tokensByPerson, { arun: 100, bala: 150 });
  assert.equal(day.unmatchedTokens, 50);
  assert.equal(day.unassignedTokens, 50);
});

/** A Cursor state database like the desktop app's, with the modern table and the legacy key. */
function cursorDatabase(t, { headers = [], legacy = null } = {}) {
  const { DatabaseSync } = require('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-org-cursor-db-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.vscdb');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
  db.exec('CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, value TEXT)');
  const insert = db.prepare('INSERT INTO composerHeaders (composerId, value) VALUES (?, ?)');
  for (const [id, value] of headers) insert.run(id, typeof value === 'string' ? value : JSON.stringify(value));
  if (legacy) db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run('composer.composerHeaders', JSON.stringify(legacy));
  db.close();
  return file;
}

test('the PC reads its recent Cursor conversation ids, newest first, never titles', (t) => {
  const day = 24 * 60 * 60 * 1000;
  const file = cursorDatabase(t, {
    headers: [
      ['recent', { name: 'Secret project plan', lastUpdatedAt: NOW - 60_000 }],
      ['yesterday', { name: 'x', lastUpdatedAt: NOW - day }],
      ['ancient', { name: 'x', lastUpdatedAt: NOW - 30 * day }],
      ['no-time', { name: 'x' }],
      ['broken', 'not json'],
      ['bad id with spaces', { lastUpdatedAt: NOW }]
    ],
    legacy: { allComposers: [{ composerId: 'legacy-only', lastUpdatedAt: NOW - 2 * day }, { composerId: 'recent', lastUpdatedAt: NOW - day }] }
  });
  const ids = readLocalCursorConversations({ candidates: [file], now: NOW });
  assert.deepEqual(ids, ['broken', 'no-time', 'recent', 'yesterday', 'legacy-only'],
    'headers without a time count as recent; old, invalid and duplicate ids are dropped');
  assert.equal(readLocalCursorConversations({ candidates: [file], now: NOW, max: 2 }).length, 2);
  assert.equal(readLocalCursorConversations({ candidates: [path.join(path.dirname(file), 'missing.vscdb')], now: NOW }), null,
    'no readable database: the caller keeps what it last sent');
});

test('the reporter sends on change and as a heartbeat, and logs a hub problem once', async () => {
  const clock = { now: NOW };
  const sent = [];
  let status = 200;
  let ids = ['c1'];
  const lines = [];
  const reporter = createCursorLocalReporter({
    hubUrl: 'http://hub:17321/', secret: SECRET, deviceId: 'arun@PC-1', read: () => ids, now: () => clock.now,
    heartbeatMs: 5 * 60_000, logger: { log: (line) => lines.push(line) },
    fetchImpl: async (url, init) => { sent.push({ url, init }); return /** @type {any} */ ({ ok: status === 200, status }); }
  });
  assert.equal(await reporter.tick(), true);
  assert.equal(sent[0].url, `http://hub:17321${CURSOR_CONVERSATIONS_PATH}`);
  assert.equal(sent[0].init.method, 'PUT');
  assert.equal(sent[0].init.headers.authorization, `Bearer ${SECRET}`);
  assert.deepEqual(JSON.parse(sent[0].init.body), { deviceId: 'arun@PC-1', conversationIds: ['c1'] });

  assert.equal(await reporter.tick(), false, 'unchanged within the heartbeat: nothing sent');
  ids = null;
  clock.now += 5 * 60_000;
  assert.equal(await reporter.tick(), true, 'heartbeat resends the last good read when the database is busy');
  assert.deepEqual(JSON.parse(sent[1].init.body).conversationIds, ['c1']);

  ids = ['c1', 'c2'];
  status = 503;
  await reporter.tick();
  await reporter.tick();
  assert.deepEqual(lines, ['[cursor-local] hub answered 503']);
  status = 200;
  assert.equal(await reporter.tick(), true);
  assert.equal(lines.at(-1), '[cursor-local] reporting to the hub again');
});

test('reporter settings come from the agent\'s .env under the process environment', (t) => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-org-cursor-app-'));
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(appDir, '.env'), [
    'TOKEN_MONITOR_CLIENTS=claude,cursor', 'TOKEN_MONITOR_HUB_URL=http://hub:17321',
    'TOKEN_MONITOR_DEVICE_ID=arun@PC-1', `TOKEN_MONITOR_SECRET=${SECRET}`
  ].join('\n'));
  assert.deepEqual(cursorReporterSettings(appDir, {}), { hubUrl: 'http://hub:17321', deviceId: 'arun@PC-1', secret: SECRET });
  assert.equal(cursorReporterSettings(appDir, { TOKEN_MONITOR_CLIENTS: 'claude' }), null, 'no Cursor tracking: no reporter');
  assert.equal(cursorReporterSettings(path.join(appDir, 'missing'), {}), null);
});

test('the hub route takes a PC\'s list only with the hub secret and valid ids', async (t) => {
  const clock = { now: NOW };
  const registry = createCursorConversationRegistry({ secret: SECRET, now: () => clock.now, maxAgeMs: 15 * 60_000 });
  const server = http.createServer((req, res) => {
    registry.handle(req, res, new URL(req.url, 'http://localhost')).then((handled) => {
      if (!handled) { res.writeHead(404); res.end(); }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const put = (body, headers = {}) => fetch(`${base}${CURSOR_CONVERSATIONS_PATH}`, {
    method: 'PUT', headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });

  assert.equal((await put({ deviceId: 'arun@PC-1', conversationIds: ['c1'] }, { authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await put({ deviceId: 'arun@PC-1', conversationIds: ['c1'] }, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await put({ deviceId: 'arun@PC-1', conversationIds: ['has space'] })).status, 400);
  assert.equal((await put({ conversationIds: [] })).status, 400);
  assert.equal((await put('{not json')).status, 400);
  assert.equal((await fetch(`${base}${CURSOR_CONVERSATIONS_PATH}`)).status, 405);
  assert.equal(registry.lookup('arun@PC-1'), null);

  const response = await put({ deviceId: 'arun@PC-1', conversationIds: ['c1', 'c2'] });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), null, 'no CORS on org routes');
  assert.deepEqual([...registry.lookup('arun@PC-1')], ['c1', 'c2']);
  clock.now += 16 * 60_000;
  assert.equal(registry.lookup('arun@PC-1'), null, 'a PC that stopped reporting counts as not reported');

  const open = createCursorConversationRegistry({ secret: '' });
  const res = { headersSent: false, writeHead() {}, end() {}, setHeader() {} };
  const req = Object.assign(new (require('node:events').EventEmitter)(), { method: 'PUT', headers: {} });
  await open.handle(/** @type {any} */ (req), /** @type {any} */ (res), new URL(`http://x${CURSOR_CONVERSATIONS_PATH}`));
  assert.equal(open.lookup('anything'), null, 'an empty hub secret never opens the route');
});

test('suggestions tell unclaimed Cursor chats apart from PCs with no person', () => {
  const { suggestMoves } = require('../../src/org/suggest');
  // Share notes are given for accounts at their limit.
  const devices = [...sharedCursorDevices({ included: 100 }), device({
    deviceId: 'build-box', updatedAt: FRESH, tokens: { claude: 500 }, rows: [claudeRow({ weekly: 100, updatedAt: FRESH })]
  })];
  const { accounts, people } = buildOverview(devices, orgDoc, { now: NOW, staleAfterMs: 15 * 60_000, cursorConversations: lookup });
  const { notes } = suggestMoves({ accounts, people, history: null, options: { now: NOW } });
  const cursorName = accounts.find((a) => a.id === CURSOR_ID).displayName;
  const claudeName = accounts.find((a) => a.id === CLAUDE_ID).displayName;
  assert.ok(notes.includes(`About 17% of ${cursorName}'s tokens are Cursor chats no PC has claimed; PCs on this login need the current agent so their people can be moved.`), notes.join('\n'));
  assert.ok(!notes.some((n) => n.includes(`${cursorName}'s tokens come from devices with no person assigned`)), 'unclaimed chats are not a PC to assign');
  assert.ok(notes.some((n) => n.includes(`${claudeName}'s tokens come from devices with no person assigned`)));
});

test('a person whose PC has not reported is unknown, not idle', () => {
  const rostered = normalizeDocument({
    people: { arun: { name: 'Arun' }, bala: { name: 'Bala' }, chitra: { name: 'Chitra' } },
    accounts: { [CURSOR_ID]: { provider: 'cursor', accountKey: CURSOR_A, roster: ['arun', 'bala', 'chitra'] } }
  });
  const overview = buildOverview(sharedCursorDevices(), rostered, { now: NOW, staleAfterMs: 15 * 60_000, cursorConversations: lookup });
  const account = overview.accounts.find((a) => a.id === CURSOR_ID);
  assert.equal(account.people.find((p) => p.personId === 'chitra').unreported, true);
  assert.equal(account.people.find((p) => p.personId === 'arun').unreported, undefined);
  assert.deepEqual(account.rosterMismatch.idleRostered, [], 'Chitra\'s usage is in the unmatched row, so she is not idle');
});
