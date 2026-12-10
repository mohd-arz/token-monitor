'use strict';

// D20: PCs that use Claude only through the desktop app have no Claude Code
// login, so they report no Claude limits row. The desktop app's session store
// says which account each session ran under; the hub credits each session's
// tokens to that account.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createClaudeDesktopRegistry } = require('../../src/org/agentRoutes');
const {
  CLAUDE_DESKTOP_SESSIONS_PATH, claudeAccountKey, createClaudeDesktopReporter, readClaudeDesktopSessions
} = require('../../src/org/claudeDesktopLocal');
const { createOrgHistory } = require('../../src/org/history');
const { buildOverview } = require('../../src/org/observe');
const { accountIdFor, normalizeDocument } = require('../../src/org/store');
const { fetchClaudeLimits } = require('../../src/shared/providers/claude/limits');
const { CLAUDE_A, claudeRow, device } = require('./fixtures');

const NOW = Date.parse('2026-12-10T10:00:00.000Z');
const FRESH = '2026-12-10T09:59:00.000Z';
const SECRET = 'device-secret';
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const OTHER_ACCOUNT = '22222222-2222-4222-8222-222222222222';
const ORG = '33333333-3333-4333-8333-333333333333';
const MD_KEY = claudeAccountKey(ACCOUNT, ORG);
const OTHER_KEY = claudeAccountKey(OTHER_ACCOUNT, ORG);
const MD_ID = accountIdFor('claude', MD_KEY);
const OTHER_ID = accountIdFor('claude', OTHER_KEY);
const LOGIN_ID = accountIdFor('claude', CLAUDE_A);

const orgDoc = normalizeDocument({ people: { arun: { name: 'Arun' }, bala: { name: 'Bala' } } });

/** Claude sessions as the agent uploads them under today.sessions. */
function sessions(map) {
  return Object.fromEntries(Object.entries(map).map(([id, totalTokens]) => [`claude:${id}`, { client: 'claude', sessionId: id, totalTokens }]));
}

/** A PC with no Claude Code login: Claude tokens, but no Claude limits row. */
function desktopPc(deviceId, perSession, { extra = 0, rows = [] } = {}) {
  const total = Object.values(perSession).reduce((sum, n) => sum + n, 0) + extra;
  return device({ deviceId, updatedAt: FRESH, tokens: { claude: total }, rows, extraToday: { sessions: sessions(perSession) } });
}

/** @param {Record<string, string>} map session id → account key */
function report(map, currentAccountKey = Object.values(map)[0] || null) {
  return { sessions: new Map(Object.entries(map)), currentAccountKey };
}

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the hashed account key is the one Claude Code limits rows carry for the same account and organization', async () => {
  const provider = await fetchClaudeLimits({}, {
    platform: 'linux',
    now: () => NOW,
    claudeCredentialPath: '/home/test/.claude/.credentials.json',
    stat: async () => ({ mtimeMs: 1 }),
    readFile: async () => JSON.stringify({ claudeAiOauth: { accessToken: 'access', refreshToken: 'refresh', expiresAt: NOW + 86_400_000, subscriptionType: 'max' } }),
    fetch: async (url) => ({
      ok: true,
      json: async () => url.endsWith('/api/oauth/profile')
        ? { account: { uuid: ACCOUNT, email: 'md@example.com' }, organization: { uuid: ORG, name: 'Office' } }
        : { five_hour: { utilization: 12, resets_at: '2026-12-10T15:00:00Z' } }
    })
  });
  assert.equal(provider.accountKey, MD_KEY);
});

test('a PC with only the desktop app lands on its account, with each session credited where it ran', () => {
  const devices = [
    desktopPc('arun@PC-1', { s1: 300, s2: 200 }),
    desktopPc('bala@PC-2', { s3: 100, s4: 50 })
  ];
  const reports = {
    'arun@PC-1': report({ s1: MD_KEY, s2: MD_KEY }),
    // Bala switched the desktop app to another account mid-day.
    'bala@PC-2': report({ s3: MD_KEY, s4: OTHER_KEY }, OTHER_KEY)
  };
  const overview = buildOverview(devices, orgDoc, { now: NOW, staleAfterMs: 15 * 60_000, claudeDesktop: (id) => reports[id] || null });
  const md = overview.accounts.find((a) => a.id === MD_ID);
  assert.equal(md.todayTokens, 600);
  assert.deepEqual(Object.fromEntries(md.people.map((p) => [p.personId, p.todayTokens])), { arun: 500, bala: 100 });
  assert.deepEqual(md.devices, ['arun@PC-1', 'bala@PC-2']);
  assert.equal(md.observed, null, 'no PC can read the limits');
  const other = overview.accounts.find((a) => a.id === OTHER_ID);
  assert.equal(other.todayTokens, 50);
  assert.deepEqual(other.people.map((p) => [p.personId, p.todayTokens, p.ambiguous]), [['bala', 50, false]]);
  assert.deepEqual(Object.fromEntries(overview.devices.map((d) => [d.deviceId, [d.todayTokens, d.accountIds.length]])),
    { 'arun@PC-1': [500, 1], 'bala@PC-2': [150, 2] });
});

test('usage the desktop app does not list goes to the Claude Code login, else to the account the app used last', () => {
  const withLogin = desktopPc('arun@PC-1', { s1: 300 }, { extra: 40, rows: [claudeRow({ accountKey: CLAUDE_A, updatedAt: FRESH })] });
  const withoutLogin = desktopPc('bala@PC-2', { s2: 100 }, { extra: 25 });
  const reports = { 'arun@PC-1': report({ s1: MD_KEY }), 'bala@PC-2': report({ s2: OTHER_KEY }, MD_KEY) };
  const overview = buildOverview([withLogin, withoutLogin], orgDoc, { now: NOW, staleAfterMs: 15 * 60_000, claudeDesktop: (id) => reports[id] || null });
  const tokens = (id) => Object.fromEntries(overview.accounts.find((a) => a.id === id).people.map((p) => [p.personId, p.todayTokens]));
  assert.deepEqual(tokens(MD_ID), { arun: 300, bala: 25 });
  assert.deepEqual(tokens(LOGIN_ID), { arun: 40 }, 'Claude Code run outside the desktop app, on the logged-in account');
  assert.deepEqual(tokens(OTHER_ID), { bala: 100 });
  assert.equal(overview.accounts.find((a) => a.id === LOGIN_ID).observed.primary.usedPercent, 40, 'the login still supplies limits');
});

test('without a desktop report a PC is attributed exactly as before', () => {
  const pc = desktopPc('arun@PC-1', { s1: 300 }, { rows: [claudeRow({ accountKey: CLAUDE_A, updatedAt: FRESH })] });
  const overview = buildOverview([pc, desktopPc('bala@PC-2', { s2: 90 })], orgDoc, { now: NOW, staleAfterMs: 15 * 60_000 });
  assert.deepEqual(overview.accounts.map((a) => [a.id, a.todayTokens]), [[LOGIN_ID, 300]]);
  assert.deepEqual(overview.devices.find((d) => d.deviceId === 'bala@PC-2').accountIds, []);
});

test('a PC whose day has ended stays on its account with no tokens today', () => {
  const pc = device({
    deviceId: 'arun@PC-1', updatedAt: FRESH, tokens: { claude: 300 }, dayEndsAt: '2026-12-10T09:00:00.000Z',
    extraToday: { sessions: sessions({ s1: 300 }) }
  });
  const overview = buildOverview([pc], orgDoc, { now: NOW, staleAfterMs: 15 * 60_000, claudeDesktop: () => report({ s1: MD_KEY }) });
  const md = overview.accounts.find((a) => a.id === MD_ID);
  assert.equal(md.todayTokens, 0);
  assert.deepEqual(md.devices, ['arun@PC-1']);
});

test('history records each desktop account per day without counting a late-listed session twice', (t) => {
  const dir = tempDir(t, 'tm-org-claude-history-');
  const history = createOrgHistory({ file: path.join(dir, 'org-history.json'), timeZone: 'UTC', logger: { error() {} } });
  const at = (minutes) => NOW + minutes * 60_000;
  const tokensOf = (id) => {
    const day = history.query(new URLSearchParams({ accountId: id, days: '1' }), orgDoc, at(10)).days.at(-1);
    return { tokens: day.tokens, byPerson: day.tokensByPerson };
  };

  // s2 has started but the PC has not listed it yet: its tokens sit with the app's current account.
  history.tick({ at: at(0), devices: [desktopPc('arun@PC-1', { s1: 300 }, { extra: 200 })], accounts: [], claudeDesktop: () => report({ s1: MD_KEY }) });
  // Next minute it is listed, on the same account, and has grown.
  history.tick({ at: at(1), devices: [desktopPc('arun@PC-1', { s1: 300, s2: 250 })], accounts: [], claudeDesktop: () => report({ s1: MD_KEY, s2: MD_KEY }) });
  assert.deepEqual(tokensOf(MD_ID), { tokens: 550, byPerson: { arun: 550 } });

  // A restarted hub has no report yet: nothing more is counted for that device-day.
  const login = { rows: [claudeRow({ accountKey: CLAUDE_A, updatedAt: FRESH })] };
  history.tick({ at: at(2), devices: [desktopPc('arun@PC-1', { s1: 300, s2: 260 }, login)], accounts: [], claudeDesktop: () => null });
  const savedDays = () => JSON.parse(fs.readFileSync(path.join(dir, 'org-history.json'), 'utf8')).accounts;
  assert.equal(savedDays()[LOGIN_ID], undefined, 'the whole day is not counted again on the login account');
  history.tick({ at: at(3), devices: [desktopPc('arun@PC-1', { s1: 300, s2: 260 }, login)], accounts: [], claudeDesktop: () => report({ s1: MD_KEY, s2: MD_KEY }) });
  assert.deepEqual(tokensOf(MD_ID), { tokens: 560, byPerson: { arun: 560 } });

  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'org-history.json'), 'utf8'));
  assert.equal(saved.cursors['arun@PC-1'].claude.desktop, true, 'the desktop mark survives a hub restart');
});

test('the reader groups recent sessions by hashed account and finds the newest account', (t) => {
  const home = tempDir(t, 'tm-org-claude-home-');
  const localAppData = path.join(home, 'AppData', 'Local');
  const appRoot = path.join(home, 'AppData', 'Roaming', 'Claude', 'claude-code-sessions');
  const msixRoot = path.join(localAppData, 'Claude-Data', 'claude_publisher', 'claude-code-sessions');
  const write = (root, account, org, name, body, ageMs = 0) => {
    const dir = path.join(root, account, org);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
    const time = new Date(NOW - ageMs);
    fs.utimesSync(file, time, time);
  };
  const day = 86_400_000;
  write(appRoot, ACCOUNT, ORG, 'local_a.json', { cliSessionId: 'old-but-touched', lastActivityAt: NOW - 3 * day, title: 'never sent' });
  write(msixRoot, ACCOUNT, ORG, 'local_b.json', { cliSessionId: 'md-session', lastActivityAt: NOW - day });
  write(msixRoot, OTHER_ACCOUNT, ORG, 'local_c.json', { cliSessionId: 'other-session', lastActivityAt: NOW - 60_000 });
  write(msixRoot, OTHER_ACCOUNT, ORG, 'local_d.json', { cliSessionId: 'stale', lastActivityAt: NOW - 9 * day }, 9 * day);
  write(msixRoot, OTHER_ACCOUNT, ORG, 'local_e.json', { cliSessionId: 'bad id with spaces', lastActivityAt: NOW });
  write(msixRoot, OTHER_ACCOUNT, ORG, 'local_f.json', '{ half-written');
  write(msixRoot, 'not-a-uuid', ORG, 'local_g.json', { cliSessionId: 'skipped', lastActivityAt: NOW });
  write(msixRoot, ACCOUNT, ORG, 'scheduled-tasks.json', { cliSessionId: 'not-a-session', lastActivityAt: NOW });

  const result = readClaudeDesktopSessions({ homeDir: home, localAppData, now: NOW });
  assert.deepEqual(result, {
    accounts: [
      { accountKey: OTHER_KEY, sessionIds: ['other-session'] },
      { accountKey: MD_KEY, sessionIds: ['md-session', 'old-but-touched'] }
    ],
    currentAccountKey: OTHER_KEY
  });
  assert.equal(readClaudeDesktopSessions({ homeDir: path.join(home, 'nobody'), localAppData: path.join(home, 'nowhere'), now: NOW }), null);
});

test('the reporter sends the grouped sessions with the hub secret', async () => {
  const sent = [];
  const reporter = createClaudeDesktopReporter({
    hubUrl: 'http://hub:17321/', secret: SECRET, deviceId: 'arun@PC-1', now: () => NOW,
    read: () => ({ accounts: [{ accountKey: MD_KEY, sessionIds: ['s1'] }], currentAccountKey: MD_KEY }),
    fetchImpl: async (url, init) => { sent.push({ url, init }); return /** @type {any} */ ({ ok: true }); }
  });
  assert.equal(await reporter.tick(), true);
  assert.equal(await reporter.tick(), false, 'unchanged within the heartbeat');
  assert.equal(sent[0].url, `http://hub:17321${CLAUDE_DESKTOP_SESSIONS_PATH}`);
  assert.equal(sent[0].init.headers.authorization, `Bearer ${SECRET}`);
  assert.deepEqual(JSON.parse(sent[0].init.body), {
    deviceId: 'arun@PC-1', accounts: [{ accountKey: MD_KEY, sessionIds: ['s1'] }], currentAccountKey: MD_KEY
  });
});

test('the hub route takes reports only with the hub secret and a valid body', async (t) => {
  const registry = createClaudeDesktopRegistry({ secret: SECRET, now: () => NOW });
  const server = http.createServer(async (req, res) => {
    if (!(await registry.handle(req, res, new URL(req.url, 'http://hub')))) { res.statusCode = 404; res.end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  const put = (body, { secret = SECRET, method = 'PUT' } = {}) => fetch(`http://127.0.0.1:${port}${CLAUDE_DESKTOP_SESSIONS_PATH}`, {
    method, headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` }, body: method === 'GET' ? undefined : JSON.stringify(body)
  });
  const good = { deviceId: 'arun@PC-1', accounts: [{ accountKey: MD_KEY, sessionIds: ['s1', 's2'] }], currentAccountKey: MD_KEY };

  assert.equal((await put(good, { secret: 'wrong' })).status, 401);
  assert.equal((await put(good, { method: 'GET' })).status, 405);
  assert.equal((await put({ ...good, accounts: [{ accountKey: 'raw-uuid', sessionIds: ['s1'] }] })).status, 400);
  assert.equal((await put({ ...good, currentAccountKey: 'raw-uuid' })).status, 400);
  assert.equal((await put({ ...good, accounts: [{ accountKey: MD_KEY, sessionIds: ['bad id'] }] })).status, 400);
  assert.equal(registry.lookup('arun@PC-1'), null);

  const response = await put(good);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, accepted: 2 });
  assert.deepEqual(registry.lookup('arun@PC-1'), { sessions: new Map([['s1', MD_KEY], ['s2', MD_KEY]]), currentAccountKey: MD_KEY });

  const open = createClaudeDesktopRegistry({ secret: '' });
  const res = { statusCode: 0, setHeader() {}, writeHead(status) { this.statusCode = status; }, end() {} };
  await open.handle(/** @type {any} */ ({ method: 'PUT', headers: {} }), /** @type {any} */ (res), new URL(`http://hub${CLAUDE_DESKTOP_SESSIONS_PATH}`));
  assert.equal(res.statusCode, 401, 'a hub without a secret never accepts reports');
});
