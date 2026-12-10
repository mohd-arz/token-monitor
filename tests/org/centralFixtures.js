'use strict';

// Fixture transports for central-polling tests. They answer the upstream
// providers' real URLs from memory, so no test touches the network.

const { hashKey } = require('../../src/shared/hashKey');

const CLAUDE_SECRET = 'sk-ant-sid01-SECRETVALUE-0123456789';
const CURSOR_SECRET = 'user_01CENTRALTEST%3A%3ACURSORSECRETVALUE';

function claudeAccountId(accountUuid = 'acct-1', orgUuid = 'org-1') {
  return `claude:${hashKey('claude-account', `account:${accountUuid}:organization:${orgUuid}`)}`;
}

function cursorAccountId(userId = 'user_01CENTRALTEST') {
  return `cursor:${hashKey('cursor', userId)}`;
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/**
 * A fetch-compatible transport answering claude.ai's web API. `state` is
 * mutable so a test can change the account, usage or status between polls.
 */
function claudeTransport(initial = {}) {
  const state = {
    accountUuid: 'acct-1', orgUuid: 'org-1', weekly: 30, session: 10, status: 200, renewTo: '',
    email: 'chat@example.com', ...initial
  };
  const calls = [];
  async function transport(url, init = {}) {
    calls.push({ url: String(url), headers: { ...(init.headers || {}) } });
    if (state.status !== 200) return json({ error: 'nope' }, state.status);
    const { pathname } = new URL(url);
    const organization = { uuid: state.orgUuid, name: 'Team', capabilities: ['chat', 'claude_max'] };
    if (pathname === '/api/organizations') return json([organization]);
    if (pathname === `/api/organizations/${state.orgUuid}/usage`) {
      const headers = state.renewTo ? { 'set-cookie': `sessionKey=${state.renewTo}; Path=/; HttpOnly` } : {};
      return json({
        five_hour: { utilization: state.session, resets_at: '2026-12-10T15:00:00.000Z' },
        seven_day: { utilization: state.weekly, resets_at: '2026-12-14T00:00:00.000Z' }
      }, 200, headers);
    }
    if (pathname === '/api/account') {
      return json({ account: { uuid: state.accountUuid, email_address: state.email, memberships: [{ organization }] } });
    }
    return json({ error: 'not found' }, 404);
  }
  return { transport, calls, state };
}

/** A fetch-compatible transport answering cursor.com for a unified monthly plan. */
function cursorTransport(initial = {}) {
  const state = { userId: 'user_01CENTRALTEST', included: 55, status: 200, ...initial };
  const calls = [];
  async function transport(url, init = {}) {
    calls.push({ url: String(url), headers: { ...(init.headers || {}) } });
    if (state.status !== 200) return json({ error: 'nope' }, state.status);
    const { pathname } = new URL(url);
    if (pathname === '/api/usage-summary') {
      return json({ billingCycleEnd: '2026-12-31T00:00:00.000Z', membershipType: 'pro', individualUsage: { plan: { totalPercentUsed: state.included } } });
    }
    if (pathname === '/api/auth/me') return json({ sub: state.userId, email: 'cursor-central@example.com' });
    if (pathname === '/api/dashboard/get-plan-info') {
      return json({ isMerged: true, planInfo: { planName: 'Pro', includedUsagePeriod: 'INCLUDED_USAGE_PERIOD_MONTHLY' } });
    }
    return json({ error: 'not found' }, 404);
  }
  return { transport, calls, state };
}

module.exports = { CLAUDE_SECRET, CURSOR_SECRET, claudeAccountId, claudeTransport, cursorAccountId, cursorTransport };
