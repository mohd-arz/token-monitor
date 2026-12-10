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

test('end to end: ticks build history, served by /admin/api/history and the overview', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-org-history-api-'));
  const previousEnv = process.env.TOKEN_MONITOR_ORG_HISTORY_FILE;
  delete process.env.TOKEN_MONITOR_ORG_HISTORY_FILE;
  const orgHub = createOrgHub({
    port: 0, host: '127.0.0.1', secret: SECRET, adminPassword: PASSWORD,
    dataFile: path.join(dir, 'devices.json'), orgDataFile: path.join(dir, 'org.json'),
    logger: { log() {}, warn() {}, error() {} }
  });
  await orgHub.start();
  t.after(async () => {
    await orgHub.stop();
    if (previousEnv !== undefined) process.env.TOKEN_MONITOR_ORG_HISTORY_FILE = previousEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${orgHub.hub.server.address().port}`;

  const login = await fetch(`${base}/admin/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD })
  });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];

  const now = new Date();
  const today = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const record = device({
    deviceId: 'arun@PC-1', updatedAt: now.toISOString(), dayEndsAt: new Date(now.getTime() + 3_600_000).toISOString(),
    tokens: { claude: 1500 }, rows: [claudeRow({ weekly: 55, session: 100, updatedAt: now.toISOString() })]
  });
  record.periodWindows.today.key = today;
  const ingest = await fetch(`${base}/api/ingest`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}` }, body: JSON.stringify(record)
  });
  assert.equal(ingest.status, 200);

  orgHub.org.tick();
  assert.ok(fs.existsSync(path.join(dir, 'org-history.json')), 'history file defaults to beside org.json');

  const accountId = encodeURIComponent(`claude:${CLAUDE_A}`);
  assert.equal((await fetch(`${base}/admin/api/history?accountId=${accountId}`)).status, 401, 'admin cookie required');
  assert.equal((await fetch(`${base}/admin/api/history?accountId=nope`, { headers: { cookie } })).status, 400);

  const response = await fetch(`${base}/admin/api/history?accountId=${accountId}&days=7`, { headers: { cookie } });
  assert.equal(response.status, 200);
  const history = await response.json();
  assert.equal(history.days.length, 7);
  const last = history.days[6];
  assert.equal(last.date, today);
  assert.equal(last.tokens, 1500);
  assert.equal(last.unassignedTokens, 1500, 'arun is not a registered person yet');
  assert.equal(last.maxPrimaryPercent, 55);
  assert.equal(last.sessionCapHits, 1);
  assert.equal(history.samples.length, 1);

  const overview = await (await fetch(`${base}/admin/api/overview`, { headers: { cookie } })).json();
  const row = overview.accounts.find((a) => a.id === `claude:${CLAUDE_A}`);
  assert.equal(row.projection.usedPercent, 55);
  assert.equal(row.projection.resetsAt, '2026-12-14T00:00:00.000Z');
  assert.equal(row.sessionCapHits7d, 1);
});
