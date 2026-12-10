'use strict';

// Device-record builders shared by org tests (and the workstream B seed script).
// Shapes follow docs/API.md `POST /api/ingest`.

const CLAUDE_A = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const CLAUDE_B = 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const CURSOR_A = 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';

function claudeRow({ accountKey = CLAUDE_A, weekly = 40, session = 20, updatedAt, email = 'team@example.com', status = 'ok', weeklyResetsAt = '2026-12-14T00:00:00.000Z' } = {}) {
  return {
    provider: 'claude',
    accountKey,
    accountEmail: email,
    planLabel: 'Max',
    source: 'oauth',
    status,
    updatedAt,
    windows: [
      { kind: 'session', usedPercent: session, resetsAt: '2026-12-10T15:00:00.000Z' },
      { kind: 'weekly', usedPercent: weekly, resetsAt: weeklyResetsAt },
      { kind: 'weekly', label: 'Fable', usedPercent: 99, resetsAt: '2026-12-14T00:00:00.000Z' }
    ]
  };
}

function cursorRow({ accountKey = CURSOR_A, included = 55, updatedAt } = {}) {
  return {
    provider: 'cursor',
    accountKey,
    accountEmail: 'cursor@example.com',
    source: 'web',
    status: 'ok',
    updatedAt,
    windows: [{ kind: 'billing', label: 'Included usage', usedPercent: included, resetsAt: '2026-12-31T00:00:00.000Z' }]
  };
}

function device({ deviceId, updatedAt, tokens = {}, rows = [], dayEndsAt = '2026-12-11T00:00:00.000Z', extraToday = {} }) {
  const total = Object.values(tokens).reduce((sum, n) => sum + n, 0);
  return {
    deviceId,
    hostname: deviceId.split('@')[1] || deviceId,
    platform: 'win32-x64',
    updatedAt,
    agentRuntime: 'headless-agent',
    trackedClients: Object.keys(tokens),
    today: { totalTokens: total, costUsd: 0, clients: { ...tokens }, ...extraToday },
    month: { totalTokens: total, costUsd: 0, clients: {} },
    allTime: { totalTokens: total, costUsd: 0, clients: {} },
    periodWindows: {
      timeZone: 'UTC',
      today: { key: '2026-12-10', endsAt: dayEndsAt },
      month: { key: '2026-12', endsAt: '2027-01-01T00:00:00.000Z' }
    },
    limits: { updatedAt, refreshMs: 300000, providers: rows }
  };
}

module.exports = { CLAUDE_A, CLAUDE_B, CURSOR_A, claudeRow, cursorRow, device };
