'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { percentIncrease, projectPrimary, windowStartFor } = require('../../src/org/projection');

const HOUR = 3_600_000;
const RESET = Date.parse('2026-12-14T00:00:00.000Z');
// Three and a half days into Claude's 7-day window: exactly half elapsed.
const NOW = RESET - 3.5 * 24 * HOUR;
const current = (usedPercent, resetsAt = new Date(RESET).toISOString()) => ({ usedPercent, resetsAt });

test('projection with no samples falls back to the window average', () => {
  const p = projectPrimary({ provider: 'claude', current: current(40), samples: [], now: NOW });
  assert.equal(p.basis, 'window-average');
  assert.equal(p.elapsedPercent, 50);
  assert.equal(p.pace, 0.8);
  assert.equal(p.projectedUsedAtReset, 80);
  assert.equal(p.runOutAt, null, 'on pace to stay under 100 % before reset');
  assert.equal(p.windowStartsAt, '2026-12-07T00:00:00.000Z');
});

test('projection with no samples right after a reset has no rate yet', () => {
  const now = RESET - 7 * 24 * HOUR + 10 * 60_000;
  const p = projectPrimary({ provider: 'claude', current: current(1), samples: [], now });
  assert.equal(p.basis, 'none');
  assert.equal(p.burnRatePerHour, null);
  assert.equal(p.projectedUsedAtReset, null);
  assert.equal(p.runOutAt, null);
  assert.equal(p.pace, null, 'pace is noise before 1 % of the window has elapsed');
});

test('projection without a current reading is null', () => {
  assert.equal(projectPrimary({ provider: 'claude', current: null, samples: [], now: NOW }), null);
});

test('samples in the current window set the burn rate and run-out time', () => {
  // 20 points over the last 10 h → 2 %/h; 50 % left → runs out in 25 h, well before reset.
  const samples = [{ at: NOW - 10 * HOUR, percent: 30, resetsAt: RESET }, { at: NOW - 5 * HOUR, percent: 40, resetsAt: RESET }];
  const p = projectPrimary({ provider: 'claude', current: current(50), samples, now: NOW });
  assert.equal(p.basis, 'window');
  assert.equal(p.burnRatePerHour, 2);
  assert.equal(p.runOutAt, new Date(NOW + 25 * HOUR).toISOString());
  assert.equal(p.projectedUsedAtReset, 50 + 2 * 84);
  assert.equal(p.pace, 1);
});

test('samples from a previous window are not used as the window baseline', () => {
  const now = RESET - 7 * 24 * HOUR + 30 * 60_000; // 30 min into a fresh window
  const previousReset = RESET - 7 * 24 * HOUR;
  const samples = [
    { at: now - 6 * HOUR, percent: 90, resetsAt: previousReset },
    { at: now - 1 * HOUR, percent: 96, resetsAt: previousReset },
    { at: now - 10 * 60_000, percent: 2, resetsAt: RESET }
  ];
  const p = projectPrimary({ provider: 'claude', current: current(3), samples, now });
  assert.equal(p.basis, '24h', 'too little of the new window; uses the last 24 h across the reset');
  // 6 (90→96) + 2 (reset → 2) + 1 (2→3) = 9 points over 6 h.
  assert.equal(p.burnRatePerHour, 1.5);
});

test('an account already at 100 % has run out now', () => {
  const p = projectPrimary({ provider: 'claude', current: current(100), samples: [], now: NOW });
  assert.equal(p.runOutAt, new Date(NOW).toISOString());
});

test('Cursor windows span one billing month', () => {
  assert.equal(new Date(windowStartFor('cursor', Date.parse('2026-12-31T00:00:00.000Z'))).toISOString(), '2026-11-30T00:00:00.000Z');
  const p = projectPrimary({ provider: 'cursor', current: { usedPercent: 10, resetsAt: '2026-12-31T00:00:00.000Z' }, samples: [], now: Date.parse('2026-12-15T12:00:00.000Z') });
  assert.equal(p.windowStartsAt, '2026-11-30T00:00:00.000Z');
  assert.equal(p.elapsedPercent, 50);
});

test('percentIncrease handles resets and provider corrections', () => {
  assert.equal(percentIncrease({ percent: 60, resetsAt: RESET }, { percent: 70, resetsAt: RESET }), 10);
  assert.equal(percentIncrease({ percent: 60, resetsAt: RESET }, { percent: 70, resetsAt: RESET + 1000 }), 10, 'resetsAt jitter is the same window');
  assert.equal(percentIncrease({ percent: 80, resetsAt: RESET }, { percent: 5, resetsAt: RESET + 7 * 24 * HOUR }), 5);
  assert.equal(percentIncrease({ percent: 80, resetsAt: RESET }, { percent: 78, resetsAt: RESET }), 0, 'a drop within a known window is a correction');
  assert.equal(percentIncrease({ percent: 80, resetsAt: null }, { percent: 4, resetsAt: null }), 4, 'a drop with unknown windows is a reset');
});
