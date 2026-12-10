'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { buildOverview, primaryWindow, resolveDeviceOwner } = require('../../src/org/observe');
const { normalizeDocument } = require('../../src/org/store');
const { CLAUDE_A, CLAUDE_B, CURSOR_A, claudeRow, cursorRow, device } = require('./fixtures');

const NOW = Date.parse('2026-12-10T10:00:00.000Z');
const FRESH = '2026-12-10T09:59:00.000Z';
const OLDER = '2026-12-10T09:50:00.000Z';
const STALE = '2026-12-09T09:00:00.000Z';
const options = { now: NOW, staleAfterMs: 15 * 60_000 };

function doc(extra = {}) {
  return normalizeDocument({
    people: { arun: { name: 'Arun' }, bala: { name: 'Bala' }, chitra: { name: 'Chitra' } },
    ...extra
  });
}

test('primaryWindow picks the unlabelled Claude weekly window and Cursor included usage', () => {
  assert.deepEqual(primaryWindow('claude', claudeRow({ weekly: 71 }).windows), { usedPercent: 71, resetsAt: '2026-12-14T00:00:00.000Z' });
  assert.equal(primaryWindow('cursor', cursorRow({ included: 12 }).windows).usedPercent, 12);
  assert.equal(primaryWindow('claude', []), null);
});

test('resolveDeviceOwner prefers manual overrides, then the device-id prefix', () => {
  const d = doc({ deviceOwners: { 'arun@PC-1': { personId: 'bala' } } });
  assert.deepEqual(resolveDeviceOwner('arun@PC-1', d), { personId: 'bala', source: 'manual', proposed: null });
  assert.deepEqual(resolveDeviceOwner('Chitra@MAC', d), { personId: 'chitra', source: 'auto', proposed: null });
  assert.deepEqual(resolveDeviceOwner('dinesh@PC-9', d), { personId: null, source: null, proposed: 'dinesh' });
  assert.deepEqual(resolveDeviceOwner('build-box', d), { personId: null, source: null, proposed: null });
});

test('one shared account across three PCs: per-person split and freshest limits', () => {
  const devices = [
    device({ deviceId: 'arun@PC-1', updatedAt: FRESH, tokens: { claude: 900, codex: 5000 }, rows: [claudeRow({ weekly: 71, updatedAt: FRESH })] }),
    device({ deviceId: 'bala@PC-2', updatedAt: OLDER, tokens: { claude: 300 }, rows: [claudeRow({ weekly: 65, updatedAt: OLDER })] }),
    device({ deviceId: 'dinesh@PC-3', updatedAt: FRESH, tokens: { claude: 50, cursor: 70 }, rows: [claudeRow({ weekly: 70, updatedAt: OLDER }), cursorRow({ updatedAt: FRESH })] })
  ];
  const overview = buildOverview(devices, doc({ accounts: { [`claude:${CLAUDE_A}`]: { label: 'Max-200 #2', roster: ['arun', 'chitra'] } } }), options);

  const claude = overview.accounts.find((a) => a.id === `claude:${CLAUDE_A}`);
  assert.equal(claude.displayName, 'Max-200 #2');
  assert.equal(claude.observed.primary.usedPercent, 71, 'freshest reading wins');
  assert.equal(claude.observed.session.usedPercent, 20);
  assert.equal(claude.todayTokens, 1250, 'codex tokens are not attributed to Claude');
  assert.deepEqual(claude.people.map((p) => [p.personId, p.todayTokens]), [['arun', 900], ['bala', 300], [null, 50]]);
  assert.deepEqual(claude.devices, ['arun@PC-1', 'bala@PC-2', 'dinesh@PC-3']);
  assert.deepEqual(claude.rosterMismatch, { unlistedUsers: ['bala'], idleRostered: ['chitra'] });

  const cursor = overview.accounts.find((a) => a.id === `cursor:${CURSOR_A}`);
  assert.equal(cursor.todayTokens, 70);
  assert.equal(cursor.observed.primary.usedPercent, 55);
  assert.equal(cursor.observed.session, null);

  assert.deepEqual(overview.unassignedDevices, ['dinesh@PC-3']);
  assert.deepEqual(overview.unregisteredPeople, ['dinesh']);
  assert.deepEqual(overview.people.find((p) => p.id === 'arun').accountIds, [`claude:${CLAUDE_A}`]);
});

test('stale devices give no limit readings, and a finished device-day gives no tokens', () => {
  const devices = [
    device({ deviceId: 'arun@PC-1', updatedAt: STALE, dayEndsAt: '2026-12-10T00:00:00.000Z', tokens: { claude: 999 }, rows: [claudeRow({ updatedAt: STALE })] })
  ];
  const overview = buildOverview(devices, doc(), options);
  const account = overview.accounts[0];
  assert.equal(account.observed, null);
  assert.equal(account.todayTokens, 0);
  assert.equal(overview.devices[0].stale, true);
});

test('a device on two accounts of one provider attributes tokens to the newest and flags it', () => {
  const devices = [device({
    deviceId: 'arun@PC-1', updatedAt: FRESH, tokens: { claude: 400 },
    rows: [claudeRow({ accountKey: CLAUDE_A, updatedAt: OLDER }), claudeRow({ accountKey: CLAUDE_B, updatedAt: FRESH })]
  })];
  const overview = buildOverview(devices, doc(), options);
  const a = overview.accounts.find((x) => x.id === `claude:${CLAUDE_A}`);
  const b = overview.accounts.find((x) => x.id === `claude:${CLAUDE_B}`);
  assert.equal(a.todayTokens, 0);
  assert.equal(b.todayTokens, 400);
  assert.equal(b.people[0].ambiguous, true);
});

test('accounts known only to the roster appear with no observation', () => {
  const overview = buildOverview([], doc({ accounts: { [`claude:${CLAUDE_A}`]: { label: 'Spare' } } }), options);
  assert.equal(overview.accounts.length, 1);
  assert.equal(overview.accounts[0].observed, null);
  assert.equal(overview.accounts[0].displayName, 'Spare');
});

test('the overview never carries session or project text', () => {
  const devices = [device({
    deviceId: 'arun@PC-1', updatedAt: FRESH, tokens: { claude: 10 }, rows: [claudeRow({ updatedAt: FRESH })],
    extraToday: { sessions: { 'claude:s1': { client: 'claude', title: 'SECRET-TITLE', projectLabel: 'SECRET-PROJECT', totalTokens: 10 } } }
  })];
  const text = JSON.stringify(buildOverview(devices, doc(), options));
  assert.equal(text.includes('SECRET'), false);
});
