'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createOrgHub } = require('../../src/org/server');
const { CLAUDE_A, claudeRow, device } = require('./fixtures');

const SECRET = 'device-secret';
const PASSWORD = 'manager-pass';

async function startHub(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-org-hub-'));
  const orgHub = createOrgHub({
    port: 0, host: '127.0.0.1', secret: SECRET, adminPassword: PASSWORD,
    dataFile: path.join(dir, 'devices.json'), orgDataFile: path.join(dir, 'org.json'),
    logger: { log() {}, warn() {}, error() {} }
  });
  await orgHub.start();
  t.after(async () => {
    await orgHub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${orgHub.hub.server.address().port}`;
  return { orgHub, base, dir };
}

async function login(base, password = PASSWORD) {
  const response = await fetch(`${base}/admin/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password })
  });
  const cookie = (response.headers.get('set-cookie') || '').split(';')[0];
  return { response, cookie };
}

function ingest(base, record, secret = SECRET) {
  return fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
    body: JSON.stringify(record)
  });
}

test('createOrgHub refuses to start without a device secret or admin password', () => {
  assert.throws(() => createOrgHub({ secret: '', adminPassword: 'x' }), /TOKEN_MONITOR_SECRET/);
  assert.throws(() => createOrgHub({ secret: 'x', adminPassword: '' }), /TOKEN_MONITOR_ADMIN_PASSWORD/);
});

test('admin login issues a strict HttpOnly cookie and guards the API', async (t) => {
  const { base } = await startHub(t);

  assert.equal((await fetch(`${base}/admin/api/overview`)).status, 401);
  const wrong = await login(base, 'nope');
  assert.equal(wrong.response.status, 401);

  const { response, cookie } = await login(base);
  assert.equal(response.status, 200);
  const header = response.headers.get('set-cookie');
  assert.match(header, /HttpOnly/);
  assert.match(header, /SameSite=Strict/);
  assert.match(header, /Path=\/admin/);
  assert.equal(response.headers.get('access-control-allow-origin'), null, 'admin routes send no CORS headers');

  const session = await fetch(`${base}/admin/api/session`, { headers: { cookie } });
  assert.equal(session.status, 200);
  assert.equal((await session.json()).authenticated, true);

  await fetch(`${base}/admin/api/logout`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
  assert.equal((await fetch(`${base}/admin/api/session`, { headers: { cookie } })).status, 401);
});

test('repeated wrong passwords are rate limited', async (t) => {
  const { base } = await startHub(t);
  for (let i = 0; i < 5; i += 1) assert.equal((await login(base, 'bad')).response.status, 401);
  assert.equal((await login(base, 'bad')).response.status, 429);
  assert.equal((await login(base)).response.status, 429, 'even the right password waits out the window');
});

test('the device secret and the admin cookie do not cross over', async (t) => {
  const { base } = await startHub(t);
  const asDevice = await fetch(`${base}/admin/api/overview`, { headers: { authorization: `Bearer ${SECRET}` } });
  assert.equal(asDevice.status, 401);

  const { cookie } = await login(base);
  const asAdmin = await fetch(`${base}/api/ingest`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify(device({ deviceId: 'x@y', updatedAt: new Date().toISOString() }))
  });
  assert.equal(asAdmin.status, 401);
});

test('mutations require a JSON content type', async (t) => {
  const { base } = await startHub(t);
  const { cookie } = await login(base);
  const response = await fetch(`${base}/admin/api/people/arun`, {
    method: 'PUT', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=Arun'
  });
  assert.equal(response.status, 415);
});

test('end to end: ingest from two PCs, manage roster, read the overview', async (t) => {
  const { base, orgHub, dir } = await startHub(t);
  const { cookie } = await login(base);
  const json = { cookie, 'content-type': 'application/json' };
  const now = new Date().toISOString();
  const dayEnd = new Date(Date.now() + 3_600_000).toISOString();

  assert.equal((await ingest(base, device({ deviceId: 'arun@PC-1', updatedAt: now, dayEndsAt: dayEnd, tokens: { claude: 800 }, rows: [claudeRow({ weekly: 60, updatedAt: now })] }))).status, 200);
  const later = new Date(Date.now() + 1000).toISOString();
  assert.equal((await ingest(base, device({ deviceId: 'bala@PC-2', updatedAt: later, dayEndsAt: dayEnd, tokens: { claude: 200 }, rows: [claudeRow({ weekly: 61, updatedAt: later })] }))).status, 200);

  assert.equal((await fetch(`${base}/admin/api/people/arun`, { method: 'PUT', headers: json, body: JSON.stringify({ name: 'Arun K' }) })).status, 200);
  assert.equal((await fetch(`${base}/admin/api/people/bala`, { method: 'PUT', headers: json, body: JSON.stringify({ name: 'Bala' }) })).status, 200);
  const accountId = encodeURIComponent(`claude:${CLAUDE_A}`);
  const account = await fetch(`${base}/admin/api/accounts/${accountId}`, {
    method: 'PUT', headers: json, body: JSON.stringify({ label: 'Max-200 #1', roster: ['arun'] })
  });
  assert.equal(account.status, 200);
  const bad = await fetch(`${base}/admin/api/accounts/${accountId}`, { method: 'PUT', headers: json, body: JSON.stringify({ roster: ['ghost'] }) });
  assert.equal(bad.status, 400);

  const overview = await (await fetch(`${base}/admin/api/overview`, { headers: { cookie } })).json();
  const row = overview.accounts.find((a) => a.id === `claude:${CLAUDE_A}`);
  assert.equal(row.displayName, 'Max-200 #1');
  assert.equal(row.todayTokens, 1000);
  assert.equal(row.observed.primary.usedPercent, 61);
  assert.deepEqual(row.people.map((p) => p.personId), ['arun', 'bala']);
  assert.deepEqual(row.rosterMismatch.unlistedUsers, ['bala']);

  // The tick records first sightings; the upstream device API is untouched.
  orgHub.org.tick();
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'org.json'), 'utf8'));
  assert.equal(saved.accounts[`claude:${CLAUDE_A}`].label, 'Max-200 #1');
  const devices = await fetch(`${base}/api/devices`, { headers: { authorization: `Bearer ${SECRET}` } });
  assert.equal(devices.status, 200);
});

test('the dashboard page and static files are served with a strict CSP; traversal is refused', async (t) => {
  const { base } = await startHub(t);
  const page = await fetch(`${base}/admin`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal((await fetch(`${base}/admin/static/placeholder.js`)).status, 200);
  assert.equal((await fetch(`${base}/admin/static/..%2f..%2fserver.js`)).status, 404);
  assert.equal((await fetch(`${base}/admin/api/nope`)).status, 404);
});
