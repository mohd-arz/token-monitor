'use strict';

// Workstream B: the dashboard's static files obey the admin CSP (no inline
// script or style, no external requests), and its pure helpers order and
// project accounts as the board promises.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PUBLIC_DIR = path.join(__dirname, '..', '..', 'src', 'org', 'public');
const HOUR = 3600_000;
const DAY = 24 * HOUR;

function loadCore() {
  const context = { Intl, Date, Math, Number, String, Object, Array, Infinity, NaN };
  context.globalThis = context;
  vm.runInNewContext(fs.readFileSync(path.join(PUBLIC_DIR, 'core.js'), 'utf8'), context);
  return context.OrgCore;
}

function account({ id = 'claude:x', provider = 'claude', used, resetsIn, now, projection, archived = false, name = id }) {
  return {
    id, provider, displayName: name, archived,
    observed: used === undefined ? null : { primary: { usedPercent: used, resetsAt: new Date(now + resetsIn).toISOString() } },
    ...(projection !== undefined ? { projection } : {})
  };
}

test('index.html loads only local scripts and styles that exist, with nothing inline', () => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /<style/i, 'no <style> blocks (style-src self)');
  assert.doesNotMatch(html, /\sstyle\s*=/i, 'no style attributes (style-src self)');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'no inline event handlers (script-src self)');
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    assert.match(match[1], /\ssrc="\/admin\/static\/[\w.-]+\.js"/, 'every script is an external /admin/static file');
    assert.equal(match[2].trim(), '', 'no inline script bodies');
  }
  const assets = [...html.matchAll(/(?:src|href)="\/admin\/static\/([^"]+)"/g)].map((m) => m[1]);
  assert.ok(assets.length >= 3);
  for (const asset of assets) assert.ok(fs.existsSync(path.join(PUBLIC_DIR, asset)), `${asset} exists`);
});

test('dashboard files make no external requests and never use innerHTML', () => {
  for (const file of fs.readdirSync(PUBLIC_DIR)) {
    const text = fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8');
    const urls = [...text.matchAll(/https?:\/\/[^\s'"`)]+/g)].map((m) => m[0]).filter((u) => !u.startsWith('http://www.w3.org/'));
    assert.deepEqual(urls, [], `${file} references no external URLs`);
    if (file.endsWith('.js')) assert.doesNotMatch(text, /\.innerHTML\s*=|insertAdjacentHTML|document\.write/, `${file} builds DOM nodes, not HTML strings`);
  }
});

test('fmtTokens keeps integer digits and trims decimals', () => {
  const C = loadCore();
  assert.equal(C.fmtTokens(900_000), '900K');
  assert.equal(C.fmtTokens(450_000), '450K');
  assert.equal(C.fmtTokens(14_600_000), '14.6M');
  assert.equal(C.fmtTokens(2_000_000), '2M');
  assert.equal(C.fmtTokens(1_230_000_000), '1.23B');
  assert.equal(C.fmtTokens(0), '0');
  assert.equal(C.fmtTokens(undefined), '—');
});

test('slugify matches the store rule for person ids', () => {
  const C = loadCore();
  assert.equal(C.slugify('Chitra R.'), 'chitra-r');
  assert.equal(C.slugify('  Émile  Zola '), 'emile-zola');
  assert.equal(C.nameFromSlug('mary-ann'), 'Mary Ann');
});

test('projection prefers the hub field and otherwise estimates from the window average', () => {
  const C = loadCore();
  const now = Date.parse('2026-12-10T12:00:00Z');
  const runOutAt = '2026-12-11T06:00:00.000Z';
  const fromHub = C.projectionOf(account({ used: 82, resetsIn: 2 * DAY, now, projection: { projectedUsedAtReset: 120, runOutAt, pace: 1.2 } }), now);
  assert.equal(fromHub.estimated, false);
  assert.equal(fromHub.runOutAt, Date.parse(runOutAt));

  // 5 of 7 days elapsed at 50 % used → 70 % at reset, no run-out, pace 0.7.
  const calm = C.projectionOf(account({ used: 50, resetsIn: 2 * DAY, now }), now);
  assert.equal(calm.estimated, true);
  assert.equal(calm.projectedUsedAtReset, 70);
  assert.equal(calm.runOutAt, null);
  assert.equal(calm.pace, 0.7);

  // 2 of 7 days elapsed at 60 % used → 30 %/day, out in 1⅓ days, before reset.
  const hot = C.projectionOf(account({ used: 60, resetsIn: 5 * DAY, now }), now);
  assert.ok(Math.abs(hot.runOutAt - (now + (40 / 30) * DAY)) < 1000);
  assert.equal(C.riskOf(account({ used: 60, resetsIn: 5 * DAY, now }), now), 'out');

  assert.equal(C.projectionOf(account({ now }), now), null, 'no reading, no projection');
});

test('board order: soonest run-out, then highest projected use, no data, archived last', () => {
  const C = loadCore();
  const now = Date.parse('2026-12-10T12:00:00Z');
  const rows = [
    account({ name: 'archived', used: 99, resetsIn: 5 * DAY, now, archived: true }),
    account({ name: 'calm', used: 20, resetsIn: 2 * DAY, now }),
    account({ name: 'no-data', now }),
    account({ name: 'late-out', used: 55, resetsIn: 4 * DAY, now }),
    account({ name: 'tight', used: 64, resetsIn: 2 * DAY, now }),
    account({ name: 'soon-out', used: 82, resetsIn: 2.2 * DAY, now }),
    account({ name: 'cursor-calm', provider: 'cursor', used: 30, resetsIn: 15 * DAY, now })
  ];
  assert.deepEqual(Array.from(C.sortAccounts(rows, now), (a) => a.displayName),
    ['soon-out', 'late-out', 'tight', 'cursor-calm', 'calm', 'no-data', 'archived']);
});
