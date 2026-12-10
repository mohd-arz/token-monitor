#!/usr/bin/env node
'use strict';

// Starts an org hub on a temporary data dir and feeds it realistic fake
// devices, for reviewing the /admin dashboard by hand. Not used by tests.
//
//   node scripts/org-seed.js [--port 17399] [--password demo] [--mock-phase1]
//
// The scenario: 4 accounts (3 Claude, 1 Cursor), 12 people, one stale PC,
// one PC with no person, one unregistered person and one roster mismatch
// (Gita moved to Max-200 #1 but is still rostered on #2).
//
// --mock-phase1 also registers stand-ins for the Phase 1 endpoints that other
// workstreams own (history, suggestions, central source) and fills overview
// `projection` / `sessionCapHits7d` / `centralSource` when the real modules
// have not added them. Real routes registered by the extension win, because
// the admin router matches the first registered route.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createOrgHub } = require('../src/org/server');
const { CLAUDE_A, CLAUDE_B, CURSOR_A, claudeRow, cursorRow, device } = require('../tests/org/fixtures');
const { CURSOR_CONVERSATIONS_PATH } = require('../src/org/cursorLocal');

const CLAUDE_C = 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';
const HOUR = 3600_000;
const DAY = 24 * HOUR;

function argValue(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const PORT = Number(argValue('port', 17399));
const PASSWORD = argValue('password', 'demo');
const SECRET = 'seed-device-secret';
const MOCK_PHASE1 = process.argv.includes('--mock-phase1');
const START = Date.now();
const iso = (ms) => new Date(ms).toISOString();

const PEOPLE = {
  arun: 'Arun Kumar', bala: 'Bala S', chitra: 'Chitra R', deepa: 'Deepa M',
  elan: 'Elan V', gita: 'Gita N', hari: 'Hari P', ishaan: 'Ishaan T',
  jaya: 'Jaya L', kavya: 'Kavya D', leo: 'Leo F'
  // farhan has a PC but no person yet: he shows up as "unregistered".
};

const ACCOUNTS = [
  {
    key: CLAUDE_A, provider: 'claude', label: 'Max-200 #1', plan: 'max-200', cost: 200, email: 'ai-team1@example.com',
    roster: ['arun', 'bala', 'deepa'], weekly: 82, session: 64, weeklyResetsIn: 2.2 * DAY, sessionResetsIn: 2.5 * HOUR
  },
  {
    key: CLAUDE_B, provider: 'claude', label: 'Max-200 #2', plan: 'max-200', cost: 200, email: 'ai-team2@example.com',
    roster: ['elan', 'gita', 'hari'], weekly: 35, session: 12, weeklyResetsIn: 1 * DAY, sessionResetsIn: 4 * HOUR
  },
  {
    key: CLAUDE_C, provider: 'claude', label: 'Max-100 #3', plan: 'max-100', cost: 100, email: 'ai-team3@example.com',
    roster: ['ishaan', 'jaya', 'chitra'], weekly: 55, session: 92, weeklyResetsIn: 4 * DAY, sessionResetsIn: 1.2 * HOUR
  },
  {
    key: CURSOR_A, provider: 'cursor', label: 'Cursor Business', plan: 'cursor-business', cost: 40, email: 'cursor@example.com',
    roster: ['kavya', 'leo', 'bala'], included: 48, includedResetsIn: 12 * DAY
  }
];

// deviceId → { account keys it reports, tokens today per client, minutes since last post }
const DEVICES = [
  { id: 'arun@ARUN-PC', platform: 'win32-x64', accounts: [CLAUDE_A], tokens: { claude: 6_400_000 } },
  { id: 'bala@BALA-MBP', platform: 'darwin-arm64', accounts: [CLAUDE_A, CURSOR_A], tokens: { claude: 3_100_000 }, cursorChats: { 'bala-chat-1': 500_000, 'bala-chat-2': 400_000 } },
  { id: 'deepa@DEEPA-PC', platform: 'win32-x64', accounts: [CLAUDE_A], tokens: { claude: 2_200_000 } },
  { id: 'gita@GITA-PC', platform: 'win32-x64', accounts: [CLAUDE_A], tokens: { claude: 1_800_000 } },
  { id: 'farhan@FARHAN-MBP', platform: 'darwin-arm64', accounts: [CLAUDE_A], tokens: { claude: 1_100_000 } },
  { id: 'elan@ELAN-PC', platform: 'win32-x64', accounts: [CLAUDE_B], tokens: { claude: 1_400_000 } },
  { id: 'hari@HARI-PC', platform: 'win32-x64', accounts: [CLAUDE_B], tokens: { claude: 700_000 }, minutesAgo: 190 },
  { id: 'build-box', platform: 'linux-x64', accounts: [CLAUDE_B], tokens: { claude: 450_000 } },
  { id: 'ishaan@ISHAAN-PC', platform: 'win32-x64', accounts: [CLAUDE_C], tokens: { claude: 2_900_000 } },
  { id: 'jaya@JAYA-MBP', platform: 'darwin-arm64', accounts: [CLAUDE_C], tokens: { claude: 2_300_000 } },
  { id: 'chitra@CHITRA-PC', platform: 'win32-x64', accounts: [CLAUDE_C], tokens: { claude: 0 } },
  { id: 'kavya@KAVYA-PC', platform: 'win32-x64', accounts: [CURSOR_A], tokens: {}, cursorChats: { 'kavya-chat-1': 1_600_000 } },
  // Leo's PC runs an agent from before D19: it never says which chats are its own.
  { id: 'leo@LEO-MBP', platform: 'darwin-arm64', accounts: [CURSOR_A], tokens: {}, cursorChats: { 'leo-chat-1': 1_200_000 }, reportsCursorChats: false }
];

// Cursor usage comes from cursor.com for the whole login, so every PC on the
// shared Cursor account reports every chat; each PC holds only its own (D19).
const CURSOR_CHATS = Object.assign({}, ...DEVICES.map((spec) => spec.cursorChats || {}));
const CURSOR_TOTAL = Object.values(CURSOR_CHATS).reduce((sum, n) => sum + n, 0);

function limitRow(account, updatedAt) {
  if (account.provider === 'cursor') {
    const row = cursorRow({ accountKey: account.key, included: account.included, updatedAt });
    row.windows[0].resetsAt = iso(START + account.includedResetsIn);
    return { ...row, accountEmail: account.email };
  }
  const row = claudeRow({ accountKey: account.key, weekly: account.weekly, session: account.session, updatedAt, email: account.email });
  row.windows[0].resetsAt = iso(START + account.sessionResetsIn);
  row.windows[1].resetsAt = iso(START + account.weeklyResetsIn);
  row.windows[2].resetsAt = iso(START + account.weeklyResetsIn);
  return row;
}

function deviceRecord(spec, now) {
  const updatedAt = iso(now - (spec.minutesAgo || 0) * 60_000);
  const byKey = new Map(ACCOUNTS.map((a) => [a.key, a]));
  const record = device({
    deviceId: spec.id,
    updatedAt,
    tokens: spec.cursorChats ? { ...spec.tokens, cursor: CURSOR_TOTAL } : spec.tokens,
    rows: spec.accounts.map((key) => limitRow(byKey.get(key), updatedAt)),
    extraToday: spec.cursorChats ? {
      sessions: Object.fromEntries(Object.entries(CURSOR_CHATS).map(([id, totalTokens]) => [
        `cursor:${id}`, { client: 'cursor', sessionId: id, totalTokens }
      ]))
    } : {}
  });
  const today = new Date(now);
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  record.platform = spec.platform;
  record.periodWindows = {
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    today: { key: today.toISOString().slice(0, 10), endsAt: tomorrow.toISOString() },
    month: { key: today.toISOString().slice(0, 7), endsAt: new Date(today.getFullYear(), today.getMonth() + 1, 1).toISOString() }
  };
  return record;
}

/** What src/org/cursorLocal.js sends from a PC that tracks Cursor. */
async function sendCursorChats(base, spec) {
  if (!spec.cursorChats || spec.reportsCursorChats === false) return;
  const response = await fetch(`${base}${CURSOR_CONVERSATIONS_PATH}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}` },
    body: JSON.stringify({ deviceId: spec.id, conversationIds: Object.keys(spec.cursorChats) })
  });
  if (!response.ok) throw new Error(`cursor chats ${spec.id} failed: ${response.status}`);
}

async function ingest(base, record) {
  const response = await fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}` },
    body: JSON.stringify(record)
  });
  if (!response.ok) throw new Error(`ingest ${record.deviceId} failed: ${response.status} ${await response.text()}`);
}

// --- Phase 1 stand-ins (only with --mock-phase1) ----------------------------

function windowMs(provider) {
  return provider === 'cursor' ? 30 * DAY : 7 * DAY;
}

function mockProjection(account, now) {
  const primary = account.observed?.primary;
  if (!primary?.resetsAt) return null;
  const resetsAt = Date.parse(primary.resetsAt);
  const length = windowMs(account.provider);
  const elapsed = Math.max(HOUR, length - (resetsAt - now));
  const ratePerMs = primary.usedPercent / elapsed;
  const projectedUsedAtReset = Math.round(primary.usedPercent + ratePerMs * (resetsAt - now));
  const runOutMs = ratePerMs > 0 ? now + (100 - primary.usedPercent) / ratePerMs : Infinity;
  return {
    projectedUsedAtReset,
    runOutAt: runOutMs < resetsAt ? iso(runOutMs) : null,
    pace: Math.round((primary.usedPercent / (elapsed / length * 100)) * 100) / 100,
    burnRatePerHour: Math.round(ratePerMs * HOUR * 100) / 100
  };
}

// Deterministic pseudo-random so screenshots are stable between runs.
function noise(seed) {
  const x = Math.sin(seed * 9301 + 49297) * 233280;
  return x - Math.floor(x);
}

function mockHistory(account, people, days) {
  const result = [];
  const base = account.todayTokens || 1_000_000;
  for (let i = days - 1; i >= 0; i -= 1) {
    const date = new Date(START - i * DAY);
    const weekend = date.getDay() === 0 || date.getDay() === 6;
    const factor = weekend ? 0.15 : 0.6 + noise(i + account.id.length) * 0.8;
    const tokens = i === 0 ? account.todayTokens : Math.round(base * factor);
    const tokensByPerson = {};
    const ids = people.length ? people : ['unknown'];
    ids.forEach((id, n) => { tokensByPerson[id] = Math.round(tokens * (n === 0 ? 0.5 : 0.5 / Math.max(1, ids.length - 1))); });
    const consumed = Math.round(tokens / 400_000 * 10) / 10;
    result.push({
      date: date.toISOString().slice(0, 10),
      tokens,
      tokensByPerson,
      maxPrimaryPercent: Math.min(100, Math.round(((days - i) % 7 + 1) * 13 * (account.provider === 'cursor' ? 0.4 : 1))),
      primaryConsumed: consumed,
      sessionCapHits: account.provider === 'claude' && !weekend && noise(i * 3 + account.id.length) > 0.7 ? 1 : 0
    });
  }
  return result;
}

function registerPhase1Mocks(org) {
  const central = new Map();
  org.decorateOverview((overview) => {
    const now = Date.now();
    for (const account of overview.accounts) {
      if (!('projection' in account)) account.projection = mockProjection(account, now);
      if (!('sessionCapHits7d' in account)) account.sessionCapHits7d = account.provider === 'claude' ? Math.round(account.observed?.session?.usedPercent / 25 || 0) : null;
      if (!('centralSource' in account)) {
        const configured = central.get(account.id);
        account.centralSource = configured
          ? { configured: true, kind: configured.kind, lastOkAt: configured.at, lastError: null }
          : { configured: false };
      }
    }
  });
  org.router.get(/^\/admin\/api\/history$/, ({ url }) => {
    const overview = org.overview();
    const account = overview.accounts.find((a) => a.id === url.searchParams.get('accountId'));
    if (!account) return { status: 404, body: { error: 'not_found' } };
    const days = Math.min(120, Math.max(1, Number(url.searchParams.get('days')) || 30));
    return { body: { days: mockHistory(account, account.people.map((p) => p.personId).filter(Boolean), days), samples: [] } };
  });
  org.router.get(/^\/admin\/api\/suggestions$/, () => {
    const overview = org.overview();
    const from = overview.accounts.find((a) => a.label === 'Max-200 #1');
    const to = overview.accounts.find((a) => a.label === 'Max-200 #2');
    return {
      body: {
        generatedAt: iso(Date.now()),
        moves: from && to ? [{
          personId: 'deepa', fromAccountId: from.id, toAccountId: to.id,
          reason: 'Max-200 #1 is on pace to run out about a day before its weekly reset; Max-200 #2 is projected to finish the week at 41%. Deepa carries about 16% of #1\'s load.',
          before: { from: 119, to: 41 }, after: { from: 94, to: 66 }
        }] : [],
        notes: ['Cursor Business is on track; no moves suggested.']
      }
    };
  });
  org.router.put(/^\/admin\/api\/accounts\/([^/]+)\/central-source$/, ({ params, body }) => {
    if (!body || typeof body.secret !== 'string' || !body.secret) return { status: 400, body: { error: 'bad_request', message: 'secret is required' } };
    central.set(params[0], { kind: String(body.kind || ''), at: iso(Date.now()) });
    return { body: { configured: true, kind: body.kind } };
  });
  org.router.del(/^\/admin\/api\/accounts\/([^/]+)\/central-source$/, ({ params }) => {
    central.delete(params[0]);
    return { body: { configured: false } };
  });
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-org-seed-'));
  const orgHub = createOrgHub({
    port: PORT, host: '127.0.0.1', secret: SECRET, adminPassword: PASSWORD,
    dataFile: path.join(dir, 'devices.json'), orgDataFile: path.join(dir, 'org.json'),
    logger: { log() {}, warn: console.warn, error: console.error, info() {}, debug() {} }
  });
  if (MOCK_PHASE1) registerPhase1Mocks(orgHub.org);
  await orgHub.start();
  const address = orgHub.hub.server.address();
  const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : PORT}`;

  const { store } = orgHub.org;
  for (const [id, name] of Object.entries(PEOPLE)) store.upsertPerson(id, { name });
  for (const a of ACCOUNTS) {
    store.updateAccount(`${a.provider}:${a.key}`, {
      label: a.label, plan: a.plan, monthlyCost: { amount: a.cost, currency: 'USD' }, roster: a.roster
    });
  }

  const post = () => Promise.all(DEVICES.map(async (spec) => {
    await ingest(base, deviceRecord(spec, Date.now()));
    await sendCursorChats(base, spec);
  }));
  await post();
  orgHub.org.tick();
  const timer = setInterval(() => { post().catch((error) => console.error(error.message)); }, 30_000);

  console.log(`Org seed hub: ${base}/admin  (password: ${PASSWORD})`);
  console.log(`Data dir: ${dir}${MOCK_PHASE1 ? '\nPhase 1 stand-ins: on' : ''}`);
  console.log('Ctrl+C to stop; the data dir is removed on exit.');

  const stop = async () => {
    clearInterval(timer);
    await orgHub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
