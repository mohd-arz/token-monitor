'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DEFAULT_SUGGEST_OPTIONS, suggestMoves } = require('../../src/org/suggest');
const { createOrgHub } = require('../../src/org/server');
const { CLAUDE_A, CLAUDE_B, claudeRow, device } = require('./fixtures');

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const RESETS_AT = '2026-12-14T00:00:00.000Z';
const PEOPLE = ['arun', 'bala', 'chitra', 'dev', 'esha'].map((id) => ({
  id, name: id[0].toUpperCase() + id.slice(1), active: true
}));

/** An overview `accounts[]` row; `people` maps person id → today's tokens. */
function account({ id, provider = 'claude', name = id, percent = 50, projected, runOutAt = null, people = {}, archived = false, plan = '' }) {
  const rows = Object.entries(people).map(([personId, todayTokens]) => ({
    personId: personId.startsWith('device:') ? null : personId, deviceIds: [], todayTokens, ambiguous: false
  }));
  return {
    id, provider, displayName: name, plan, archived,
    observed: { primary: { usedPercent: percent, resetsAt: RESETS_AT } },
    ...(projected === undefined ? {} : { projection: { projectedUsedAtReset: projected, runOutAt } }),
    todayTokens: rows.reduce((sum, p) => sum + p.todayTokens, 0),
    people: rows
  };
}

function suggest(accounts, extra = {}) {
  return suggestMoves({ accounts, people: PEOPLE, options: { now: NOW }, ...extra });
}

test('defaults match the PLAN thresholds', () => {
  assert.deepEqual({ ...DEFAULT_SUGGEST_OPTIONS }, {
    overPercent: 100, earlyRunOutHours: 12, underPercent: 60,
    relieveBelowPercent: 95, targetMaxPercent: 90, lookbackDays: 7
  });
});

test('with no history or projection it uses today tokens and current %, and says so', () => {
  const result = suggest([
    account({ id: 'claude:a', name: 'Max #1', percent: 100, people: { arun: 600, bala: 300, chitra: 100 } }),
    account({ id: 'claude:b', name: 'Max #2', percent: 30 })
  ]);

  assert.equal(result.generatedAt, new Date(NOW).toISOString());
  // Removing more than 5 points is enough: Chitra (10 points) is the lightest
  // single move that does it, so nobody heavier is moved.
  assert.equal(result.moves.length, 1);
  const [move] = result.moves;
  assert.deepEqual(
    { personId: move.personId, personName: move.personName, from: move.fromAccountId, to: move.toAccountId, provider: move.provider },
    { personId: 'chitra', personName: 'Chitra', from: 'claude:a', to: 'claude:b', provider: 'claude' }
  );
  assert.deepEqual(move.before, { from: 100, to: 30 });
  assert.deepEqual(move.after, { from: 90, to: 40 });
  assert.match(move.reason, /Max #1 is already at 100% of its weekly limit/);
  assert.match(move.reason, /Chitra made up 10% of its tokens today/);
  assert.match(move.reason, /Moving Chitra to Max #2/);
  assert.ok(result.notes.some((n) => /No usage history yet/.test(n)));
  assert.ok(result.notes.some((n) => /No projection yet: accounts are judged on their current limit %/.test(n)));
});

test('a single account gets no moves and a note explaining why', () => {
  const result = suggest([account({ id: 'claude:a', name: 'Solo', percent: 70, projected: 130, people: { arun: 1, bala: 1 } })]);
  assert.deepEqual(result.moves, []);
  assert.ok(result.notes.includes('Solo is over, but no other Claude account under 60% can take anyone without passing 90%.'));
});

test('an already balanced fleet produces no moves', () => {
  const result = suggest([
    account({ id: 'claude:a', percent: 60, projected: 92, people: { arun: 100 } }),
    account({ id: 'claude:b', percent: 20, projected: 40, people: { bala: 100 } }),
    account({ id: 'cursor:x', provider: 'cursor', percent: 80, projected: 99, people: { chitra: 100 } })
  ]);
  assert.deepEqual(result.moves, []);
  assert.ok(result.notes.includes('No account is on track to run out before it resets; no moves needed.'));
  assert.ok(!result.notes.some((n) => /is over/.test(n)));
});

test('ties break by person id, then target display name, regardless of input order', () => {
  const accounts = [
    account({ id: 'claude:a', name: 'Busy', percent: 50, projected: 100, people: { bala: 500, arun: 500 } }),
    account({ id: 'claude:z', name: 'Beta', percent: 20, projected: 20 }),
    account({ id: 'claude:y', name: 'Alpha', percent: 20, projected: 20 })
  ];
  for (const order of [accounts, [...accounts].reverse()]) {
    const { moves } = suggest(order);
    assert.equal(moves.length, 1);
    assert.equal(moves[0].personId, 'arun');
    assert.equal(moves[0].toAccountId, 'claude:y');
    assert.deepEqual(moves[0].after, { from: 50, to: 70 });
  }
});

test('a person seen on two accounts is moved once, by their share of the over account', () => {
  const history = {
    'claude:a': { days: [
      { date: '2026-11-20', tokens: 9_000_000, tokensByPerson: { arun: 9_000_000 } }, // outside the 7-day window
      { date: '2026-12-08', tokens: 600, tokensByPerson: { arun: 150, bala: 450 } },
      { date: '2026-12-10', tokens: 400, tokensByPerson: { arun: 100, bala: 300 } }
    ] },
    'claude:d': { days: [{ date: '2026-12-09', tokens: 1000, tokensByPerson: { arun: 500, chitra: 500 } }] },
    'claude:b': { days: [{ date: '2026-12-09', tokens: 1000, tokensByPerson: { arun: 1000 } }] }
  };
  const result = suggest([
    account({ id: 'claude:a', name: 'A', percent: 80, projected: 120, people: { arun: 1, bala: 1 } }),
    account({ id: 'claude:b', name: 'B', percent: 30, projected: 40, people: { arun: 1 } }),
    account({ id: 'claude:c', name: 'C', percent: 5, projected: 10 }),
    account({ id: 'claude:d', name: 'D', percent: 70, projected: 110, people: { arun: 1, chitra: 1 } }),
    account({ id: 'claude:e', name: 'E', percent: 10, projected: 20 })
  ], { history });

  assert.deepEqual(result.moves.map((m) => [m.personId, m.fromAccountId, m.toAccountId]), [
    ['arun', 'claude:a', 'claude:c'],
    ['chitra', 'claude:d', 'claude:e']
  ]);
  // Arun's load on A is 25% of its 7-day tokens × 120% = 30 points.
  assert.deepEqual(result.moves[0].before, { from: 120, to: 10 });
  assert.deepEqual(result.moves[0].after, { from: 90, to: 40 });
  assert.match(result.moves[0].reason, /A is projected to reach 120% of its weekly limit by reset/);
  assert.match(result.moves[0].reason, /Arun made up 25% of its tokens over the last 7 days/);
  // Chitra (55 points) no longer fits C after Arun's move, so goes to E.
  assert.deepEqual(result.moves[1].after, { from: 55, to: 75 });
  assert.ok(!result.notes.some((n) => /No usage history yet/.test(n)));
});

test('Claude and Cursor accounts are never mixed', () => {
  const result = suggest([
    account({ id: 'claude:a', name: 'Claude busy', percent: 80, projected: 120, people: { arun: 100, dev: 100 } }),
    account({ id: 'cursor:x', provider: 'cursor', name: 'Cursor idle', percent: 5, projected: 10 }),
    account({ id: 'cursor:y', provider: 'cursor', name: 'Cursor busy', percent: 70, projected: 100, people: { bala: 300, chitra: 700 } })
  ]);
  assert.equal(result.moves.length, 1);
  for (const move of result.moves) {
    assert.equal(move.fromAccountId.split(':')[0], move.toAccountId.split(':')[0]);
    assert.equal(move.provider, 'cursor');
  }
  assert.equal(result.moves[0].personId, 'bala');
  assert.match(result.moves[0].reason, /100% of its included usage/);
  assert.ok(result.notes.includes('Claude busy is over, but no other Claude account under 60% can take anyone without passing 90%.'));
});

test('an early run-out counts as over even when projected use is under 100%', () => {
  const runOutAt = new Date(Date.parse(RESETS_AT) - 30 * 3_600_000).toISOString();
  const result = suggest([
    account({ id: 'claude:a', name: 'A', percent: 60, projected: 98, runOutAt, people: { arun: 900, bala: 100 } }),
    account({ id: 'claude:b', name: 'B', percent: 10, projected: 15 })
  ]);
  assert.equal(result.moves.length, 1);
  assert.equal(result.moves[0].personId, 'bala');
  assert.match(result.moves[0].reason, /on pace to run out about 30 hours before its weekly limit resets/);

  const lateRunOut = new Date(Date.parse(RESETS_AT) - 6 * 3_600_000).toISOString();
  const calm = suggest([
    account({ id: 'claude:a', percent: 60, projected: 98, runOutAt: lateRunOut, people: { arun: 1 } }),
    account({ id: 'claude:b', percent: 10, projected: 15 })
  ]);
  assert.deepEqual(calm.moves, []);
});

test('never moves people onto archived accounts or moves inactive people', () => {
  const people = PEOPLE.map((p) => (p.id === 'arun' ? { ...p, active: false } : p));
  const history = {
    'claude:a': { days: [
      { date: '2026-11-25', tokens: 5000, tokensByPerson: { dev: 5000 } }, // Dev: idle for 7+ days
      { date: '2026-12-09', tokens: 1000, tokensByPerson: { arun: 600, bala: 400 } }
    ] }
  };
  const result = suggestMoves({
    accounts: [
      account({ id: 'claude:a', name: 'A', percent: 80, projected: 110 }),
      account({ id: 'claude:b', name: 'Archived', percent: 1, projected: 1, archived: true }),
      account({ id: 'claude:c', name: 'C', percent: 40, projected: 40 })
    ],
    history,
    people,
    options: { now: NOW }
  });
  assert.deepEqual(result.moves.map((m) => [m.personId, m.toAccountId]), [['bala', 'claude:c']]);
  assert.deepEqual(result.moves[0].after, { from: 66, to: 84 });
});

test('greedy takes the heaviest movable person first when no single move is enough', () => {
  const result = suggest([
    account({ id: 'claude:a', name: 'A', percent: 90, projected: 150, people: { arun: 400, bala: 300, chitra: 200, dev: 100 } }),
    account({ id: 'claude:b', name: 'B', percent: 0, projected: 0 }),
    account({ id: 'claude:c', name: 'C', percent: 10, projected: 10 })
  ]);
  // Loads: Arun 60, Bala 45, Chitra 30, Dev 15. Arun first (150 → 90), done.
  assert.deepEqual(result.moves.map((m) => [m.personId, m.toAccountId, m.after.from, m.after.to]), [['arun', 'claude:b', 90, 60]]);

  const tight = suggest([
    account({ id: 'claude:a', name: 'A', percent: 90, projected: 150, people: { arun: 400, bala: 300, chitra: 200, dev: 100 } }),
    account({ id: 'claude:b', name: 'B', percent: 50, projected: 50 })
  ]);
  // Only 40 points fit B: Chitra (30) then nobody else fits; A stays over.
  assert.deepEqual(tight.moves.map((m) => m.personId), ['chitra']);
  assert.ok(tight.notes.includes('A would still be at about 120% after the suggested moves; no other Claude account has room for more people.'));
});

test('unassigned device usage, plan mismatches and missing readings are explained in notes', () => {
  const result = suggest([
    account({ id: 'claude:a', name: 'A', plan: 'max-200', percent: 70, projected: 100, people: { arun: 500, 'device:build-box': 500 } }),
    account({ id: 'claude:b', name: 'B', plan: 'max-100', percent: 20, projected: 20 }),
    { id: 'claude:n', provider: 'claude', displayName: 'New', observed: null, people: [] }
  ]);
  assert.deepEqual(result.moves.map((m) => m.personId), ['arun']);
  assert.ok(result.notes.includes('Skipped New: no limit reading yet.'));
  assert.ok(result.notes.some((n) => /About 50% of A's tokens come from devices with no person assigned/.test(n)));
  assert.ok(result.notes.includes('A (max-200) and B (max-100) are on different plans; the after % assumes equal capacity.'));
});

test('no accounts with readings yields an explanatory note', () => {
  assert.deepEqual(suggest([]).notes, ['No Claude or Cursor account has reported a limit reading yet.']);
});

test('GET /admin/api/suggestions serves moves from live device readings', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-org-suggest-'));
  const orgHub = createOrgHub({
    port: 0, host: '127.0.0.1', secret: 'device-secret', adminPassword: 'manager-pass',
    dataFile: path.join(dir, 'devices.json'), orgDataFile: path.join(dir, 'org.json'),
    logger: { log() {}, warn() {}, error() {} }
  });
  await orgHub.start();
  t.after(async () => {
    await orgHub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${orgHub.hub.server.address().port}`;

  assert.equal((await fetch(`${base}/admin/api/suggestions`)).status, 401);
  const login = await fetch(`${base}/admin/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'manager-pass' })
  });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  const json = { cookie, 'content-type': 'application/json' };
  for (const id of ['arun', 'bala', 'chitra']) {
    await fetch(`${base}/admin/api/people/${id}`, { method: 'PUT', headers: json, body: JSON.stringify({ name: id }) });
  }

  const now = new Date().toISOString();
  const dayEndsAt = new Date(Date.now() + 3_600_000).toISOString();
  // Halfway through the weekly window, so workstream A's projection doubles the current %.
  const weeklyResetsAt = new Date(Date.now() + 3.5 * 86_400_000).toISOString();
  const post = (record) => fetch(`${base}/api/ingest`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer device-secret' }, body: JSON.stringify(record)
  });
  assert.equal((await post(device({ deviceId: 'arun@PC-1', updatedAt: now, dayEndsAt, tokens: { claude: 600 }, rows: [claudeRow({ weekly: 55, weeklyResetsAt, updatedAt: now })] }))).status, 200);
  assert.equal((await post(device({ deviceId: 'bala@PC-2', updatedAt: now, dayEndsAt, tokens: { claude: 400 }, rows: [claudeRow({ weekly: 55, weeklyResetsAt, updatedAt: now })] }))).status, 200);
  assert.equal((await post(device({ deviceId: 'chitra@PC-3', updatedAt: now, dayEndsAt, tokens: { claude: 100 }, rows: [claudeRow({ accountKey: CLAUDE_B, weekly: 10, weeklyResetsAt, updatedAt: now })] }))).status, 200);

  const response = await fetch(`${base}/admin/api/suggestions`, { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  assert.ok(Date.parse(body.generatedAt));
  assert.deepEqual(body.moves.map((m) => [m.personId, m.fromAccountId, m.toAccountId]), [
    ['bala', `claude:${CLAUDE_A}`, `claude:${CLAUDE_B}`]
  ]);
  assert.deepEqual(body.moves[0].before, { from: 110, to: 20 }, "judged on A's projection at reset, not the current %");
  assert.deepEqual(body.moves[0].after, { from: 66, to: 64 });
  assert.ok(body.notes.some((n) => /No history yet/.test(n)), "a fresh hub has history rows but no tokens in them");
});

test('zero-filled history days count as no history, and today always comes from the live overview', () => {
  const accounts = [
    account({ id: 'claude:a', name: 'Max #1', percent: 100, people: { arun: 600, bala: 300, chitra: 100 } }),
    account({ id: 'claude:b', name: 'Max #2', percent: 30 })
  ];
  // The history endpoint returns every requested day, zero-filled, and its row
  // for today lags the devices by up to a tick.
  const zeroDays = ['2026-12-08', '2026-12-09', '2026-12-10'].map((date) => ({ date, tokens: 0, tokensByPerson: {} }));
  const empty = suggest(accounts, { history: { 'claude:a': { days: zeroDays }, 'claude:b': { days: zeroDays } } });
  assert.deepEqual(empty.moves.map((m) => m.personId), ['chitra']);
  assert.ok(empty.notes.some((n) => /No history yet for Max #1/.test(n)));

  // Earlier days add to today's live tokens; history's stale row for today is ignored.
  const withPast = suggest(accounts, { history: { 'claude:a': { days: [
    { date: '2026-12-09', tokens: 9000, tokensByPerson: { chitra: 9000 } },
    { date: '2026-12-10', tokens: 1, tokensByPerson: { arun: 1 } }
  ] } } });
  assert.equal(withPast.notes.some((n) => /No history yet for Max #1/.test(n)), false);
  // Chitra is now 9100 of 10000 tokens: the heaviest user, no longer the lightest move.
  assert.notDeepEqual(withPast.moves.map((m) => m.personId), ['chitra']);
});
