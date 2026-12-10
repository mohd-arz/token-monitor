'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createOrgHistory, deviceAccountTokens, MAX_SAMPLES_PER_DAY } = require('../../src/org/history');
const { buildOverview } = require('../../src/org/observe');
const { normalizeDocument } = require('../../src/org/store');
const { CLAUDE_A, CLAUDE_B, CURSOR_A, claudeRow, cursorRow, device } = require('./fixtures');

const MIN = 60_000;
const HOUR = 60 * MIN;
const ID_A = `claude:${CLAUDE_A}`;
const ID_B = `claude:${CLAUDE_B}`;
const WEEK_RESET = '2026-12-14T00:00:00.000Z';
const NEXT_WEEK_RESET = '2026-12-21T00:00:00.000Z';
const T0 = Date.parse('2026-12-10T08:00:00.000Z');

function tempHistory(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-org-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'org-history.json');
  const open = () => createOrgHistory({ file, timeZone: 'UTC', logger: { error() {} }, ...options });
  return { file, open, history: open() };
}

/** An overview account row as buildOverview reports it. */
function reading(id, at, { weekly = null, weeklyResetsAt = WEEK_RESET, session = null, sessionResetsAt = '2026-12-10T12:00:00.000Z' } = {}) {
  return {
    id,
    observed: {
      updatedAt: new Date(at).toISOString(),
      primary: weekly === null ? null : { usedPercent: weekly, resetsAt: weeklyResetsAt },
      session: session === null ? null : { usedPercent: session, resetsAt: sessionResetsAt }
    }
  };
}

/** A device record on a given device-day, holding a cumulative Claude counter. */
function onDay(deviceId, dayKey, claudeTokens, { accountKey = CLAUDE_A, at = T0 } = {}) {
  const updatedAt = new Date(at).toISOString();
  const record = device({ deviceId, updatedAt, tokens: { claude: claudeTokens }, rows: [claudeRow({ accountKey, updatedAt })] });
  record.periodWindows.today.key = dayKey;
  return record;
}

const orgDoc = normalizeDocument({ people: { arun: { name: 'Arun' }, bala: { name: 'Bala' } } });
const params = (query) => new URLSearchParams(query);

test('two devices on one account: tokens add up per person and repeat ticks change nothing', (t) => {
  const { history, file } = tempHistory(t);
  const devices = [onDay('arun@PC-1', '2026-12-10', 900), onDay('bala@PC-2', '2026-12-10', 300)];
  assert.equal(history.tick({ at: T0, devices, accounts: [] }), true);
  const written = fs.statSync(file).mtimeMs;

  assert.equal(history.tick({ at: T0 + MIN, devices, accounts: [] }), false, 'same counters: nothing changed');
  assert.equal(fs.statSync(file).mtimeMs, written, 'no write on an unchanged tick');

  const grown = [onDay('arun@PC-1', '2026-12-10', 1000), onDay('bala@PC-2', '2026-12-10', 300)];
  assert.equal(history.tick({ at: T0 + 2 * MIN, devices: grown, accounts: [] }), true);

  const day = history.query(params({ accountId: ID_A, days: '1' }), orgDoc, T0 + 2 * MIN).days[0];
  assert.equal(day.date, '2026-12-10');
  assert.equal(day.tokens, 1300, 'max per device-day, then summed across devices');
  assert.deepEqual(day.tokensByPerson, { arun: 1000, bala: 300 });
  assert.deepEqual(day.tokensByDevice, { 'arun@PC-1': 1000, 'bala@PC-2': 300 });
});

test('device day rollover: each device-day counter lands on its own date, an old record never double counts', (t) => {
  const { history } = tempHistory(t);
  history.tick({ at: T0, devices: [onDay('arun@PC-1', '2026-12-10', 500)], accounts: [] });
  history.tick({ at: T0 + 16 * HOUR, devices: [onDay('arun@PC-1', '2026-12-11', 120)], accounts: [] });
  // A late, out-of-order record from the previous device-day is ignored.
  assert.equal(history.tick({ at: T0 + 17 * HOUR, devices: [onDay('arun@PC-1', '2026-12-10', 700)], accounts: [] }), false);
  history.tick({ at: T0 + 18 * HOUR, devices: [onDay('arun@PC-1', '2026-12-11', 150)], accounts: [] });

  const days = history.query(params({ accountId: ID_A, days: '2' }), orgDoc, T0 + 18 * HOUR).days;
  assert.deepEqual(days.map((d) => [d.date, d.tokens]), [['2026-12-10', 500], ['2026-12-11', 150]]);
});

test('a device that switches accounts mid-day splits its day between them', (t) => {
  const { history } = tempHistory(t);
  history.tick({ at: T0, devices: [onDay('arun@PC-1', '2026-12-10', 400, { accountKey: CLAUDE_A })], accounts: [] });
  history.tick({ at: T0 + HOUR, devices: [onDay('arun@PC-1', '2026-12-10', 650, { accountKey: CLAUDE_B, at: T0 + HOUR })], accounts: [] });
  const a = history.query(params({ accountId: ID_A, days: '1' }), orgDoc, T0 + HOUR).days[0];
  const b = history.query(params({ accountId: ID_B, days: '1' }), orgDoc, T0 + HOUR).days[0];
  assert.equal(a.tokens, 400);
  assert.equal(b.tokens, 250);
});

test('a stale device keeps its tokens but contributes no limit samples', (t) => {
  const { history } = tempHistory(t);
  const staleAt = T0 - 2 * HOUR;
  const stale = onDay('arun@PC-1', '2026-12-10', 800, { at: staleAt });
  stale.limits.providers = [claudeRow({ weekly: 90, updatedAt: new Date(staleAt).toISOString() })];
  const overview = buildOverview([stale], orgDoc, { now: T0, staleAfterMs: 15 * MIN });
  assert.equal(overview.accounts[0].observed, null);

  history.tick({ at: T0, devices: [stale], accounts: overview.accounts });
  const result = history.query(params({ accountId: ID_A, days: '1' }), orgDoc, T0);
  assert.equal(result.days[0].tokens, 800);
  assert.equal(result.days[0].maxPrimaryPercent, null);
  assert.deepEqual(result.samples, []);
});

test('a weekly reset in the middle of a day: consumed % counts both sides of the reset', (t) => {
  const { history } = tempHistory(t);
  const steps = [
    [0, 60, WEEK_RESET],
    [10, 70, WEEK_RESET],
    [20, 5, NEXT_WEEK_RESET],
    [30, 10, NEXT_WEEK_RESET]
  ];
  for (const [minutes, weekly, weeklyResetsAt] of steps) {
    history.tick({ at: T0 + minutes * MIN, devices: [], accounts: [reading(ID_A, T0 + minutes * MIN, { weekly, weeklyResetsAt })] });
  }
  const result = history.query(params({ accountId: ID_A, days: '1' }), orgDoc, T0 + 30 * MIN);
  const day = result.days[0];
  assert.equal(day.maxPrimaryPercent, 70);
  assert.equal(day.primaryConsumed, 10 + 5 + 5, 'first sample is the baseline; reset restarts from 0');
  assert.equal(result.samples.length, 4);
  assert.deepEqual(result.samples[2], {
    at: new Date(T0 + 20 * MIN).toISOString(), primaryPercent: 5, primaryResetsAt: NEXT_WEEK_RESET,
    sessionPercent: null, sessionResetsAt: null
  });
});

test('sampling is gated to every 5 minutes, bypassed by a reset, and sparse while flat', (t) => {
  const { history } = tempHistory(t);
  const tick = (offset, weekly, weeklyResetsAt = WEEK_RESET) => history.tick({ at: T0 + offset, devices: [], accounts: [reading(ID_A, T0 + offset, { weekly, weeklyResetsAt })] });
  assert.equal(tick(0, 40), true);
  assert.equal(tick(MIN, 41), false, 'under 5 minutes since the last sample');
  assert.equal(tick(2 * MIN, 1, NEXT_WEEK_RESET), true, 'a resetsAt change samples at once');
  assert.equal(tick(8 * MIN, 1, NEXT_WEEK_RESET), false, 'unchanged reading: re-sampled only every 30 minutes');
  assert.equal(tick(8 * MIN, 2, NEXT_WEEK_RESET), true);
  assert.equal(history.get().accounts[ID_A].samples.length, 3);
});

test('a reading the hub already sampled is not sampled again', (t) => {
  const { history } = tempHistory(t);
  const sameReading = { ...reading(ID_A, T0, { weekly: 40 }) };
  history.tick({ at: T0, devices: [], accounts: [sameReading] });
  assert.equal(history.tick({ at: T0 + 10 * MIN, devices: [], accounts: [{ ...sameReading, observed: { ...sameReading.observed, primary: { usedPercent: 41, resetsAt: WEEK_RESET } } }] }), false);
});

test('samples per account and day are capped', (t) => {
  const { history } = tempHistory(t);
  const start = Date.parse('2026-12-10T00:00:00.000Z');
  // Alternate windows so every tick is a reset and bypasses the 5-minute gate.
  for (let i = 0; i < MAX_SAMPLES_PER_DAY + 20; i += 1) {
    const at = start + i * MIN;
    history.tick({ at, devices: [], accounts: [reading(ID_A, at, { weekly: i % 2, weeklyResetsAt: i % 2 ? NEXT_WEEK_RESET : WEEK_RESET })] });
  }
  assert.equal(history.get().accounts[ID_A].samples.length, MAX_SAMPLES_PER_DAY);
});

test('session-cap hits count once per 5-hour window', (t) => {
  const { history } = tempHistory(t);
  const first = '2026-12-10T12:00:00.000Z';
  const second = '2026-12-10T17:30:00.000Z';
  const tick = (offset, session, sessionResetsAt) => history.tick({ at: T0 + offset, devices: [], accounts: [reading(ID_A, T0 + offset, { weekly: 50, session, sessionResetsAt })] });
  tick(0, 90, first);
  tick(MIN, 100, first);
  tick(2 * MIN, 100, first);
  tick(20 * MIN, 100, first);
  tick(5 * HOUR, 30, second);
  tick(6 * HOUR, 100, second);
  assert.equal(history.sessionCapHits(ID_A, T0 + 6 * HOUR), 2);
  assert.equal(history.query(params({ accountId: ID_A, days: '1' }), orgDoc, T0 + 6 * HOUR).days[0].sessionCapHits, 2);
  assert.equal(history.sessionCapHits(`cursor:${CURSOR_A}`, T0), null, 'Cursor has no 5-hour window');
});

test('decorate adds projection and 7-day cap hits to overview accounts', (t) => {
  const { history } = tempHistory(t);
  const overview = { accounts: [{ id: ID_A, provider: 'claude', observed: null }, { ...reading(ID_B, T0, { weekly: 40 }), provider: 'claude' }] };
  history.decorate(overview, T0);
  assert.equal(overview.accounts[0].projection, null);
  assert.equal(overview.accounts[0].sessionCapHits7d, 0);
  assert.equal(overview.accounts[1].projection.basis, 'window-average', 'no samples yet: window average');
  assert.equal(overview.accounts[1].projection.usedPercent, 40);
});

test('history survives a restart and keeps 120 days of rollups', (t) => {
  const { history, open, file } = tempHistory(t);
  history.tick({ at: T0, devices: [onDay('arun@PC-1', '2026-12-10', 500)], accounts: [reading(ID_A, T0, { weekly: 40 })] });
  const reopened = open();
  assert.deepEqual(reopened.get(), history.get());
  // The persisted counter cursor stops a restart from re-adding the same tokens.
  assert.equal(reopened.tick({ at: T0 + MIN, devices: [onDay('arun@PC-1', '2026-12-10', 500)], accounts: [] }), false);

  const later = T0 + 125 * 24 * HOUR;
  reopened.tick({ at: later, devices: [], accounts: [] });
  assert.equal(reopened.get().accounts[ID_A], undefined, 'old days, samples and the account entry are gone');
  assert.deepEqual(reopened.get().cursors, {});
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).accounts, {});
});

test('a failed write keeps memory and retries on the next tick', (t) => {
  const { file } = tempHistory(t);
  fs.mkdirSync(`${file}.tmp`); // writeJsonAtomic cannot create its temp file
  const errors = [];
  const history = createOrgHistory({ file, timeZone: 'UTC', logger: { error: (...args) => errors.push(args) } });
  history.tick({ at: T0, devices: [onDay('arun@PC-1', '2026-12-10', 500)], accounts: [] });
  assert.equal(errors.length, 1);
  assert.equal(fs.existsSync(file), false);
  fs.rmdirSync(`${file}.tmp`);
  history.tick({ at: T0 + MIN, devices: [onDay('arun@PC-1', '2026-12-10', 500)], accounts: [] });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).cursors['arun@PC-1'].claude.tokens, 500);
});

test('history query validates input and returns dense days', (t) => {
  const { history } = tempHistory(t);
  assert.throws(() => history.query(params({}), orgDoc, T0), /accountId/);
  assert.throws(() => history.query(params({ accountId: ID_A, days: '0' }), orgDoc, T0), /days/);
  assert.throws(() => history.query(params({ accountId: ID_A, days: '121' }), orgDoc, T0), /days/);
  assert.throws(() => history.query(params({ accountId: ID_A }), orgDoc, T0), (error) => error.code === 'not_found');

  history.tick({ at: T0, devices: [onDay('ghost@PC-9', '2026-12-10', 50)], accounts: [] });
  const result = history.query(params({ accountId: ID_A }), orgDoc, T0);
  assert.equal(result.days.length, 30);
  assert.equal(result.days[0].date, '2026-11-11');
  assert.equal(result.days[29].date, '2026-12-10');
  assert.deepEqual(result.days[0], {
    date: '2026-11-11', tokens: 0, unmatchedTokens: 0, tokensByPerson: {}, tokensByDevice: {}, unassignedTokens: 0,
    maxPrimaryPercent: null, primaryConsumed: 0, sessionCapHits: 0
  });
  assert.equal(result.days[29].unassignedTokens, 50, 'a device with no person yet');
  assert.equal(result.timeZone, 'UTC');
});

test('deviceAccountTokens follows the newest row per provider and ignores other clients', () => {
  const updatedAt = new Date(T0).toISOString();
  const record = device({
    deviceId: 'arun@PC-1', updatedAt, tokens: { claude: 100, cursor: 40, codex: 999 },
    rows: [
      claudeRow({ accountKey: CLAUDE_A, updatedAt: '2026-12-10T07:00:00.000Z' }),
      claudeRow({ accountKey: CLAUDE_B, updatedAt }),
      cursorRow({ updatedAt })
    ]
  });
  // Cursor reports the whole account (D19): with no local conversation list
  // the PC's own share is unknown, and the account total is kept apart.
  assert.deepEqual(deviceAccountTokens(record, () => null), [
    { provider: 'claude', accountId: ID_B, dayKey: '2026-12-10', tokens: 100, reported: 0 },
    { provider: 'cursor', accountId: `cursor:${CURSOR_A}`, dayKey: '2026-12-10', tokens: null, reported: 40 }
  ]);
  // Stored hub records keep usage under `periods`.
  const stored = { ...record, today: undefined, periods: { today: { clients: { claude: 7 } } } };
  assert.equal(deviceAccountTokens(stored, () => null)[0].tokens, 7);
});
