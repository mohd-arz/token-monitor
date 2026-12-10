'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createOrgStore, slugifyPerson, parseAccountId, normalizeDocument } = require('../../src/org/store');
const { CLAUDE_A } = require('./fixtures');

function tempFile() {
  return path.join(os.tmpdir(), `tm-org-store-${process.pid}-${Math.random().toString(16).slice(2)}.json`);
}

const fixedNow = () => new Date('2026-12-10T09:00:00.000Z');

test('slugifyPerson produces stable lowercase slugs', () => {
  assert.equal(slugifyPerson('Arun K'), 'arun-k');
  assert.equal(slugifyPerson('  Élodie__Ng  '), 'elodie-ng');
  assert.equal(slugifyPerson('---'), '');
  assert.equal(slugifyPerson('x'.repeat(60)).length, 40);
});

test('parseAccountId accepts only org providers', () => {
  assert.deepEqual(parseAccountId(`claude:${CLAUDE_A}`), { provider: 'claude', accountKey: CLAUDE_A });
  assert.equal(parseAccountId(`codex:${CLAUDE_A}`), null);
  assert.equal(parseAccountId('claude:'), null);
  assert.equal(parseAccountId('nonsense'), null);
});

test('people, device owners and accounts persist and reload', () => {
  const file = tempFile();
  const store = createOrgStore({ dataFile: file, now: fixedNow });
  store.upsertPerson('arun', { name: 'Arun K' });
  store.upsertPerson('bala', { name: 'Bala' });
  store.setDeviceOwner('laptop-7', 'bala');
  const id = `claude:${CLAUDE_A}`;
  store.updateAccount(id, { label: 'Max-200 #2', plan: 'max-200', monthlyCost: { amount: 200, currency: 'usd' }, roster: ['arun', 'bala'] });

  const reloaded = createOrgStore({ dataFile: file, now: fixedNow }).get();
  assert.equal(reloaded.people.arun.name, 'Arun K');
  assert.deepEqual(reloaded.deviceOwners['laptop-7'], { personId: 'bala', source: 'manual' });
  assert.equal(reloaded.accounts[id].label, 'Max-200 #2');
  assert.deepEqual(reloaded.accounts[id].monthlyCost, { amount: 200, currency: 'USD' });
  assert.deepEqual(reloaded.accounts[id].roster, ['arun', 'bala']);
  assert.equal(reloaded.updatedAt, '2026-12-10T09:00:00.000Z');
  fs.rmSync(file, { force: true });
});

test('deleting a person removes their roster slots and manual mappings', () => {
  const file = tempFile();
  const store = createOrgStore({ dataFile: file, now: fixedNow });
  store.upsertPerson('arun', { name: 'Arun' });
  store.setDeviceOwner('pc-1', 'arun');
  store.updateAccount(`claude:${CLAUDE_A}`, { roster: ['arun'] });
  store.deletePerson('arun');
  const doc = store.get();
  assert.equal(doc.people.arun, undefined);
  assert.equal(doc.deviceOwners['pc-1'], undefined);
  assert.deepEqual(doc.accounts[`claude:${CLAUDE_A}`].roster, []);
  assert.throws(() => store.deletePerson('arun'), { code: 'not_found' });
  fs.rmSync(file, { force: true });
});

test('validation rejects bad input without touching state', () => {
  const file = tempFile();
  const store = createOrgStore({ dataFile: file, now: fixedNow });
  assert.throws(() => store.upsertPerson('Not A Slug', {}), { code: 'bad_request' });
  assert.throws(() => store.setDeviceOwner('pc-1', 'ghost'), { code: 'bad_request' });
  assert.throws(() => store.updateAccount('codex:sha256:x', {}), { code: 'bad_request' });
  assert.throws(() => store.updateAccount(`claude:${CLAUDE_A}`, { roster: ['ghost'] }), /unknown person/);
  assert.throws(() => store.updateAccount(`claude:${CLAUDE_A}`, { monthlyCost: { amount: -1, currency: 'USD' } }), { code: 'bad_request' });
  assert.deepEqual(store.get().accounts, {});
  assert.equal(fs.existsSync(file), false);
});

test('a failed write leaves memory unchanged', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-org-ro-'));
  // A directory where the file should be makes the atomic rename fail.
  const file = path.join(dir, 'org.json');
  fs.mkdirSync(file);
  const store = createOrgStore({ dataFile: file, now: fixedNow });
  assert.throws(() => store.upsertPerson('arun', { name: 'Arun' }));
  assert.equal(store.get().people.arun, undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('observeAccounts writes only for new accounts', () => {
  const file = tempFile();
  const store = createOrgStore({ dataFile: file, now: fixedNow });
  const id = `claude:${CLAUDE_A}`;
  assert.equal(store.observeAccounts([id, 'codex:sha256:x']), true);
  assert.equal(store.get().accounts[id].firstSeenAt, '2026-12-10T09:00:00.000Z');
  assert.equal(store.get().accounts['codex:sha256:x'], undefined);
  const mtime = fs.statSync(file).mtimeMs;
  assert.equal(store.observeAccounts([id]), false);
  assert.equal(fs.statSync(file).mtimeMs, mtime);
  fs.rmSync(file, { force: true });
});

test('normalizeDocument drops invalid hand-edited entries', () => {
  const doc = normalizeDocument({
    people: { arun: { name: 'Arun' }, 'Bad Id': { name: 'x' } },
    deviceOwners: { 'pc-1': { personId: 'ghost' }, 'pc-2': { personId: 'arun' } },
    accounts: { 'codex:k': {}, [`claude:${CLAUDE_A}`]: { roster: ['arun', 'ghost', 'arun'], monthlyCost: 'lots' } }
  });
  assert.deepEqual(Object.keys(doc.people), ['arun']);
  assert.deepEqual(Object.keys(doc.deviceOwners), ['pc-2']);
  assert.deepEqual(Object.keys(doc.accounts), [`claude:${CLAUDE_A}`]);
  assert.deepEqual(doc.accounts[`claude:${CLAUDE_A}`].roster, ['arun']);
  assert.equal(doc.accounts[`claude:${CLAUDE_A}`].monthlyCost, null);
});
