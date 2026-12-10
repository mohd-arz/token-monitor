'use strict';

// Org dashboard (workstream B). Plain DOM, no framework (D15). Every node is
// built with h(); data never goes through innerHTML. Panels backed by Phase 1
// endpoints are feature-detected: a 404 or a missing overview field hides them.
(function () {
  const C = globalThis.OrgCore;
  const { dailyChart, shortDate } = globalThis.OrgCharts;
  const REFRESH_MS = 60_000;
  const UNMATCHED_TITLE = 'Cursor chats that no PC on this login has claimed as its own: a PC without the current agent, or Cursor used where no agent runs';

  const state = {
    overview: null,
    suggestions: null, // null = unknown/unavailable, else the response body
    features: { suggestions: true, history: true },
    history: new Map(), // accountId → { days } | 'missing'
    filter: 'all',
    showArchived: false,
    timer: null,
    loadedAt: 0
  };

  // --- DOM helpers -----------------------------------------------------------

  /**
   * h('div#id.card.warn', { onclick, title }, child, [children], 'text')
   * Attributes starting with "on" become listeners; `dataset` and `style` objects map to CSSOM.
   */
  function h(spec, attrs, ...children) {
    const [head, ...classes] = spec.split('.');
    const [tag, id] = head.split('#');
    const el = document.createElement(tag || 'div');
    if (id) el.id = id;
    if (classes.length) el.className = classes.join(' ');
    if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
      children.unshift(attrs);
      attrs = null;
    }
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k === 'style') Object.assign(el.style, v);
      else if (k === 'class') el.className = [el.className, v].filter(Boolean).join(' ');
      else if (k in el && typeof v !== 'string') /** @type {any} */ (el)[k] = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    append(el, children);
    return el;
  }

  function append(el, children) {
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false) continue;
      el.append(child instanceof Node ? child : String(child));
    }
  }

  const $ = (sel, root) => (root || document).querySelector(sel);

  function toast(message, kind) {
    const region = $('#toast');
    const item = h(`div.toast${kind ? `.${kind}` : ''}`, { role: 'status' }, message);
    region.append(item);
    setTimeout(() => item.classList.add('leaving'), 3200);
    setTimeout(() => item.remove(), 3600);
  }

  // --- API -------------------------------------------------------------------

  class ApiError extends Error {
    constructor(status, body) {
      super(body?.message || body?.error || `HTTP ${status}`);
      this.status = status;
      this.body = body;
    }
  }

  async function api(path, { method = 'GET', body } = {}) {
    const response = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    let data;
    try { data = await response.json(); } catch (_) { data = null; }
    // Login and the boot-time session probe handle their own 401s.
    if (response.status === 401 && !path.endsWith('/login') && !path.endsWith('/session')) {
      showLogin('Your session ended. Log in again.');
      throw new ApiError(401, data);
    }
    if (!response.ok) throw new ApiError(response.status, data);
    return data;
  }

  /**
   * Runs a mutation, reports the outcome and refreshes the overview. A panel
   * passed in is marked clean first so the refresh redraws it from saved data.
   */
  async function mutate(label, fn, panel) {
    try {
      await fn();
      if (panel) markDirty(panel, false);
      toast(label, 'ok');
      await refresh();
      return true;
    } catch (error) {
      if (error.status !== 401) toast(`Couldn't save: ${error.message}`, 'error');
      return false;
    }
  }

  // --- Lookups ---------------------------------------------------------------

  const people = () => state.overview?.people || [];
  const personById = (id) => people().find((p) => p.id === id);
  const nameOf = (id) => personById(id)?.name || id;
  const accountById = (id) => state.overview?.accounts.find((a) => a.id === id);
  const accountName = (id) => accountById(id)?.displayName || id;
  const now = () => Date.now();

  // --- Session ---------------------------------------------------------------

  function showLogin(message) {
    stopTimer();
    state.overview = null;
    $('#app').hidden = true;
    $('#login').hidden = false;
    $('#login-error').textContent = message || '';
    const input = $('#password');
    input.value = '';
    input.focus();
  }

  async function onLogin(event) {
    event.preventDefault();
    const button = $('#login button');
    button.disabled = true;
    $('#login-error').textContent = '';
    try {
      await api('/admin/api/login', { method: 'POST', body: { password: $('#password').value } });
      await boot();
    } catch (error) {
      $('#login-error').textContent = error.status === 429
        ? 'Too many attempts. Wait a minute and try again.'
        : error.status === 401 ? 'That password is not right.' : `Couldn't log in: ${error.message}`;
      $('#password').select();
    } finally {
      button.disabled = false;
    }
  }

  async function logout() {
    try { await api('/admin/api/logout', { method: 'POST', body: {} }); } catch (_) { /* already logged out */ }
    showLogin();
  }

  async function boot() {
    try {
      await api('/admin/api/session');
    } catch (error) {
      showLogin(error.status === 401 ? '' : `The hub is not answering (${error.message}).`);
      return;
    }
    $('#login').hidden = true;
    $('#app').hidden = false;
    await refresh();
    startTimer();
  }

  function startTimer() {
    stopTimer();
    state.timer = setInterval(() => { refresh().catch(() => {}); }, REFRESH_MS);
  }

  function stopTimer() {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
  }

  // --- Data ------------------------------------------------------------------

  async function refresh() {
    const route = currentRoute();
    // Data for views that are not on screen is dropped rather than kept: a
    // roster or device edit on one view changes the others, and the hashchange
    // handler reloads whatever is missing when the manager navigates there.
    if (route.view !== 'accounts') state.suggestions = null;
    for (const id of [...state.history.keys()]) {
      if (route.view !== 'account' || id !== route.id) state.history.delete(id);
    }
    const [overview] = await Promise.all([
      api('/admin/api/overview'),
      route.view === 'accounts' ? loadSuggestions() : null,
      route.view === 'account' ? loadHistory(route.id) : null
    ]);
    state.overview = overview;
    state.loadedAt = now();
    $('#updated').textContent = `Updated ${new Date(state.loadedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
    render();
  }

  async function loadSuggestions() {
    if (!state.features.suggestions) return;
    try {
      state.suggestions = await api('/admin/api/suggestions');
    } catch (error) {
      if (error.status === 404) state.features.suggestions = false;
      state.suggestions = null;
    }
  }

  async function loadHistory(accountId) {
    if (!state.features.history || !accountId) return;
    try {
      const data = await api(`/admin/api/history?accountId=${encodeURIComponent(accountId)}&days=30`);
      state.history.set(accountId, Array.isArray(data?.days) ? data : 'missing');
    } catch (error) {
      if (error.status === 404) state.history.set(accountId, 'missing');
    }
  }

  // --- Routing ---------------------------------------------------------------

  function currentRoute() {
    const hash = location.hash.replace(/^#\/?/, '');
    if (hash.startsWith('account/')) {
      let id;
      try { id = decodeURIComponent(hash.slice('account/'.length)); } catch (_) { id = ''; }
      return { view: 'account', id };
    }
    if (hash === 'people') return { view: 'people' };
    return { view: 'accounts' };
  }

  const accountHref = (id) => `#/account/${encodeURIComponent(id)}`;

  function render() {
    if (!state.overview) return;
    const route = currentRoute();
    for (const link of document.querySelectorAll('#nav a')) {
      const active = link.dataset.view === route.view || (route.view === 'account' && link.dataset.view === 'accounts');
      link.classList.toggle('active', active);
      if (active) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
    }
    const badge = $('#people-badge');
    const attention = attentionCount(state.overview);
    badge.textContent = attention ? String(attention) : '';
    badge.hidden = !attention;

    const view = route.view === 'account' ? accountView(route.id)
      : route.view === 'people' ? peopleView() : boardView();
    swapView(view);
  }

  /**
   * Replaces the view but keeps any panel with unsaved changes, so the 60 s
   * refresh never eats a half-filled form. Focus survives by element id.
   */
  function swapView(next) {
    const main = $('#view');
    const current = main.firstElementChild;
    const sameView = Boolean(current && current.dataset.key === next.dataset.key);
    const focusedId = sameView && document.activeElement && main.contains(document.activeElement) ? document.activeElement.id : '';
    if (sameView) {
      for (const panel of current.querySelectorAll('[data-panel].dirty')) {
        const replacement = next.querySelector(`[data-panel="${CSS.escape(panel.dataset.panel)}"]`);
        if (replacement) replacement.replaceWith(panel);
      }
    }
    const scroll = window.scrollY;
    main.replaceChildren(next);
    window.scrollTo(0, sameView ? scroll : 0);
    if (focusedId) document.getElementById(focusedId)?.focus();
    drawCharts();
  }

  // --- Shared pieces ---------------------------------------------------------

  function providerTag(provider) {
    return h(`span.provider.${provider}`, C.PROVIDER_NAMES[provider] || provider);
  }

  const RISK_TEXT = { out: 'Runs out early', tight: 'Tight', ok: 'On track', none: 'No reading' };

  function riskBadge(account) {
    const risk = C.riskOf(account, now());
    const projection = C.projectionOf(account, now());
    let label = RISK_TEXT[risk];
    if (risk === 'out') {
      label = account.observed.primary.usedPercent >= 100
        ? 'Limit reached'
        : `Runs out ${C.fmtRelative(projection.runOutAt, now())}`;
    }
    return h(`span.badge.risk-${risk}`, label);
  }

  /** Weekly / included bar with the pace marker (elapsed % of the window). */
  function primaryMeter(account, { large } = {}) {
    const primary = account.observed?.primary;
    const risk = C.riskOf(account, now());
    const elapsed = C.windowElapsed(account, now());
    const projection = C.projectionOf(account, now());
    const name = C.PRIMARY_NAMES[account.provider] || 'Limit';
    if (!primary) {
      // D20: PCs that use only the Claude desktop app say which account they
      // are on but cannot read its limits.
      const hint = account.provider === 'claude'
        ? 'No PC on this account has a Claude Code login to read its limits. Add a Central limit source on the account page, or sign in to Claude Code once on one PC that uses this account.'
        : undefined;
      return h('div.meter-block', h('div.meter-head', h('span.meter-name', name), h('span.muted', { title: hint }, 'no reading yet')),
        h('div.meter.empty', h('div.fill')));
    }
    const used = Math.min(100, Math.max(0, primary.usedPercent));
    const meter = h(`div.meter.risk-${risk}${large ? '.large' : ''}`, {
      role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(used),
      'aria-label': `${name} ${Math.round(used)}% used`
    }, h('div.fill', { style: { width: `${used}%` } }));
    if (elapsed !== null) {
      meter.append(h('div.pace', {
        style: { left: `${elapsed * 100}%` },
        title: `${Math.round(elapsed * 100)}% of the window has passed. A bar past this line is ahead of an even pace.`
      }));
    }
    const resetsAt = C.timeOf(primary.resetsAt);
    const runOut = projection?.runOutAt;
    const detail = [];
    if (elapsed !== null) {
      detail.push(h('span', `${Math.round(elapsed * 100)}% of ${account.provider === 'cursor' ? 'cycle' : 'week'} elapsed`));
    }
    if (projection?.pace) detail.push(h('span', { title: 'Used % ÷ elapsed %' }, `pace ${projection.pace.toFixed(2)}×`));

    const outcome = runOut
      ? h('div.outcome.risk-out', h('strong', `Runs out ${C.fmtWhen(runOut, now())}`), h('span', ` · resets ${C.fmtWhen(resetsAt, now())}`),
        h('span.muted', ` (${C.fmtDuration(resetsAt - runOut)} without)`))
      : h('div.outcome', projection?.projectedUsedAtReset !== null && projection?.projectedUsedAtReset !== undefined
        ? h('span', `About ${Math.round(projection.projectedUsedAtReset)}% at reset`) : null,
      h('span.muted', `${projection ? ' · ' : ''}resets ${C.fmtWhen(resetsAt, now())}`));
    if (projection?.estimated) {
      outcome.append(h('span.est', { title: 'Straight-line estimate from the window average. Account history gives a better rate once available.' }, 'est.'));
    }

    return h('div.meter-block',
      h('div.meter-head', h('span.meter-name', name), h('span.meter-value', C.fmtPct(primary.usedPercent), h('span.muted', ' used'))),
      meter,
      h('div.meter-foot', detail),
      outcome);
  }

  function sessionMeter(account) {
    if (account.provider !== 'claude') return null;
    const session = account.observed?.session;
    const hits = typeof account.sessionCapHits7d === 'number' ? account.sessionCapHits7d : null;
    if (!session) return null;
    const used = Math.min(100, Math.max(0, session.usedPercent));
    const level = used >= 100 ? 'out' : used >= 85 ? 'tight' : 'ok';
    return h('div.meter-block.compact',
      h('div.meter-head', h('span.meter-name', '5-hour window'),
        h('span.meter-value', C.fmtPct(session.usedPercent))),
      h(`div.meter.thin.risk-${level}`, {
        role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(used), 'aria-label': `5-hour window ${Math.round(used)}% used`
      }, h('div.fill', { style: { width: `${used}%` } })),
      h('div.meter-foot',
        session.resetsAt ? h('span', `resets ${C.fmtRelative(C.timeOf(session.resetsAt), now())}`) : null,
        hits !== null ? h(`span${hits > 0 ? '.warn-text' : ''}`, `${hits} cap ${hits === 1 ? 'hit' : 'hits'} in 7 days`) : null));
  }

  function personChip(row, account) {
    const roster = account.roster || [];
    const label = row.unmatched ? 'Not matched to a PC' : row.personId ? nameOf(row.personId) : row.deviceIds.join(', ');
    const off = row.personId && !roster.includes(row.personId);
    const classes = ['chip', row.unmatched ? 'unmatched' : row.personId ? '' : 'unknown', off ? 'off-roster' : '',
      row.todayTokens || row.unreported ? '' : 'idle'].filter(Boolean).join('.');
    const title = [
      row.unmatched ? UNMATCHED_TITLE : row.personId ? `${label} (${row.personId})` : 'Device with no person yet',
      row.deviceIds.length ? `Devices: ${row.deviceIds.join(', ')}` : '',
      off ? 'Not on this account\'s roster' : '',
      row.ambiguous ? 'This PC reported two logins today; tokens go to the newest' : '',
      row.unreported ? 'This PC has not said which Cursor chats are its own; its usage is counted under "Not matched to a PC"' : ''
    ].filter(Boolean).join('\n');
    return h(`span.${classes}`, { title },
      h('span.chip-name', label), h('span.chip-value', row.unreported && !row.todayTokens ? '?' : C.fmtTokens(row.todayTokens)),
      row.ambiguous ? h('span.chip-flag', { 'aria-label': 'ambiguous' }, '?') : null);
  }

  function mismatchBadges(account) {
    const m = account.rosterMismatch || { unlistedUsers: [], idleRostered: [] };
    const out = [];
    const unreported = account.unreportedDeviceIds || [];
    if (unreported.length) {
      out.push(h('span.badge.mismatch', {
        title: `These PCs have not said which Cursor chats are theirs, so their usage shows as not matched: ${unreported.join(', ')}. Update their agent, or check they can reach the hub.`
      }, `${unreported.length} ${unreported.length === 1 ? 'PC needs' : 'PCs need'} the current agent`));
    }
    if (m.unlistedUsers.length) {
      out.push(h('span.badge.mismatch', { title: 'Used this account today but is not on its roster' },
        `Not on roster: ${m.unlistedUsers.map(nameOf).join(', ')}`));
    }
    if (m.idleRostered.length) {
      out.push(h('span.badge.idle', { title: 'On the roster but no usage on this account today' },
        `Idle today: ${m.idleRostered.map(nameOf).join(', ')}`));
    }
    return out;
  }

  function sourceNote(account) {
    const observed = account.observed;
    if (!observed) return null;
    const parts = [];
    if (observed.source === 'central') parts.push('via central poll');
    if (observed.status && observed.status !== 'ok') parts.push(`status: ${observed.status}`);
    const age = now() - (C.timeOf(observed.updatedAt) || now());
    parts.push(`reading ${C.fmtRelative(C.timeOf(observed.updatedAt), now())}`);
    return h(`span${age > 30 * C.MINUTE || (observed.status && observed.status !== 'ok') ? '.warn-text' : '.muted'}`, parts.join(' · '));
  }

  function emptyState(title, body) {
    return h('div.empty-state', h('p.empty-title', title), body ? h('p.muted', body) : null);
  }

  // --- Accounts board ---------------------------------------------------------

  function boardView() {
    const o = state.overview;
    const t = now();
    const all = o.accounts;
    const live = all.filter((a) => !a.archived);
    const visible = C.sortAccounts(all.filter((a) => (state.showArchived || !a.archived)
      && (state.filter === 'all' || a.provider === state.filter)), t);
    const atRisk = live.filter((a) => C.riskOf(a, t) === 'out').length;
    const tight = live.filter((a) => C.riskOf(a, t) === 'tight').length;
    const online = o.devices.filter((d) => !d.stale).length;
    const totalTokens = live.reduce((sum, a) => sum + (a.todayTokens || 0), 0);
    const archivedCount = all.length - live.length;

    const needsMapping = attentionCount(o);
    const kpis = h('section.kpis', { 'aria-label': 'Summary' },
      kpi('Accounts at risk', String(atRisk), atRisk ? 'risk-out' : 'risk-ok', tight ? `${tight} more tight` : atRisk ? 'the rest on track' : 'all on track'),
      kpi('Tokens today', C.fmtTokens(totalTokens), '', `${live.length} accounts`),
      kpi('PCs reporting', `${online}/${o.devices.length}`, online < o.devices.length ? 'risk-tight' : '', `${o.devices.length - online} stale`),
      kpi('Needs mapping', String(needsMapping), needsMapping ? 'risk-tight' : '',
        h('a', { href: '#/people' }, 'People & devices →')));

    const filters = h('div.toolbar',
      h('div.segmented', { role: 'group', 'aria-label': 'Provider' },
        ['all', 'claude', 'cursor'].map((f) => h('button', {
          type: 'button', 'aria-pressed': String(state.filter === f),
          onclick: () => { state.filter = f; render(); }
        }, f === 'all' ? 'All' : C.PROVIDER_NAMES[f]))),
      archivedCount ? h('label.toggle', h('input', {
        type: 'checkbox', checked: state.showArchived,
        onchange: (e) => { state.showArchived = e.target.checked; render(); }
      }), ` Show archived (${archivedCount})`) : null);

    const cards = visible.length
      ? h('div.board', visible.map(accountCard))
      : emptyState(all.length ? 'No accounts match this filter.' : 'No accounts yet.',
        all.length ? null : 'Accounts appear here as soon as the first PC on that login reports to the hub.');

    return h('div.view', { dataset: { key: 'accounts' } },
      h('header.view-head', h('h1', 'Accounts'), h('p.muted', 'Soonest projected run-out first.')),
      kpis,
      suggestionsPanel(),
      filters,
      cards);
  }

  function kpi(label, value, cls, sub) {
    return h('div.kpi', h('div.kpi-label', label), h(`div.kpi-value${cls ? `.${cls}` : ''}`, value), h('div.kpi-sub', sub));
  }

  function accountCard(account) {
    const meta = [account.plan, C.fmtMoney(account.monthlyCost) && `${C.fmtMoney(account.monthlyCost)}/mo`,
      account.observed?.email && account.observed.email !== account.displayName ? account.observed.email : '']
      .filter(Boolean).join(' · ');
    const people = account.people.filter((p) => p.todayTokens > 0 || p.personId);
    // The whole card opens the detail; the title link is the keyboard target.
    return h(`article.card.account-card.risk-${C.riskOf(account, now())}${account.archived ? '.archived' : ''}`, {
      onclick: (e) => { if (!e.target.closest('a, button') && !getSelection()?.toString()) location.hash = accountHref(account.id); }
    },
      h('header.card-head',
        h('div.card-title', providerTag(account.provider), h('h2', h('a', { href: accountHref(account.id) }, account.displayName)), account.archived ? h('span.badge', 'Archived') : null),
        riskBadge(account)),
      meta ? h('p.card-meta', meta) : null,
      primaryMeter(account),
      sessionMeter(account),
      h('div.people-block',
        h('div.section-label', 'People today'),
        people.length ? h('div.chips', people.map((p) => personChip(p, account))) : h('p.muted.small', 'Nobody has used this account today.')),
      h('div.badges', mismatchBadges(account)),
      h('footer.card-foot',
        h('span', `${C.fmtTokens(account.todayTokens)} tokens today`),
        h('span', `${account.devices.length} ${account.devices.length === 1 ? 'PC' : 'PCs'}`),
        sourceNote(account)));
  }

  // --- Suggestions -----------------------------------------------------------

  function suggestionsPanel() {
    const data = state.suggestions;
    if (!state.features.suggestions || !data) return null;
    const moves = Array.isArray(data.moves) ? data.moves : [];
    const notes = Array.isArray(data.notes) ? data.notes : [];
    if (!moves.length && !notes.length) return null;
    return h('section.panel.suggestions', { 'aria-labelledby': 'suggestions-title' },
      h('header.panel-head', h('h2#suggestions-title', 'Suggested moves'),
        h('p.muted.small', 'Moving someone means they log in to the other account. Applying here only updates the rosters.')),
      moves.length ? h('ul.moves', moves.map(moveRow)) : h('p.muted', 'No moves suggested right now.'),
      notes.length ? h('ul.notes', notes.map((n) => h('li', typeof n === 'string' ? n : n?.text || JSON.stringify(n)))) : null);
  }

  function moveRow(move) {
    const before = move.before || {};
    const after = move.after || {};
    const pair = (label, value) => h('span.pct-pair', label, ' ', h('strong', C.fmtPct(value?.from)), ' / ', h('strong', C.fmtPct(value?.to)));
    return h('li.move',
      h('div.move-main',
        h('div.move-title', h('strong', nameOf(move.personId)), ' ',
          h('span.muted', 'from'), ' ', h('a', { href: accountHref(move.fromAccountId) }, accountName(move.fromAccountId)), ' ',
          h('span.arrow', { 'aria-hidden': 'true' }, '→'), h('span.sr-only', 'to'), ' ',
          h('a', { href: accountHref(move.toAccountId) }, accountName(move.toAccountId))),
        move.reason ? h('p.move-reason', move.reason) : null,
        h('div.move-numbers.muted.small', 'Projected at reset (from / to): ', pair('now', before), h('span', ' → '), pair('after', after))),
      h('button.secondary', { type: 'button', onclick: (e) => applyMove(move, e.currentTarget) }, 'Update rosters'));
  }

  async function applyMove(move, button) {
    const from = accountById(move.fromAccountId);
    const to = accountById(move.toAccountId);
    if (!from || !to) return;
    const who = nameOf(move.personId);
    if (!confirm(`Move ${who} from ${from.displayName} to ${to.displayName} on the rosters?\n\n${who} still has to log in to ${to.displayName}; the next reading from their PC confirms it.`)) return;
    button.disabled = true;
    await mutate(`${who} moved to ${to.displayName} on the rosters`, async () => {
      await api(`/admin/api/accounts/${encodeURIComponent(from.id)}`, { method: 'PUT', body: { roster: from.roster.filter((id) => id !== move.personId) } });
      await api(`/admin/api/accounts/${encodeURIComponent(to.id)}`, { method: 'PUT', body: { roster: [...new Set([...to.roster, move.personId])] } });
    });
    button.disabled = false;
  }

  // --- Account detail ----------------------------------------------------------

  function accountView(id) {
    const account = accountById(id);
    if (!account) {
      return h('div.view', { dataset: { key: `account:${id}` } },
        h('a.back', { href: '#/accounts' }, '← Accounts'),
        emptyState('This account is not known to the hub.', 'It may have been removed, or the link is wrong.'));
    }
    const meta = [account.observed?.email, account.observed?.planLabel && `${C.PROVIDER_NAMES[account.provider]} ${account.observed.planLabel}`]
      .filter(Boolean).join(' · ');
    return h('div.view', { dataset: { key: `account:${id}` } },
      h('a.back', { href: '#/accounts' }, '← Accounts'),
      h('header.view-head.detail-head',
        h('div', h('div.card-title', providerTag(account.provider), h('h1', account.displayName), riskBadge(account)),
          h('p.muted', meta || account.id), h('div.badges', mismatchBadges(account)))),
      h('div.detail-grid',
        h('div.detail-main',
          h('section.panel', h('h2', 'Limits'), h('div.limits', primaryMeter(account, { large: true }), sessionMeter(account)),
            h('p.small', sourceNote(account))),
          historyPanel(account),
          peoplePanel(account)),
        h('aside.detail-side',
          rosterPanel(account),
          settingsPanel(account),
          centralPanel(account))));
  }

  function historyPanel(account) {
    const history = state.history.get(account.id);
    if (!state.features.history || history === 'missing') return null;
    const panel = h('section.panel', { 'aria-labelledby': 'history-title' }, h('h2#history-title', 'Last 30 days'));
    if (!history) {
      panel.append(h('p.muted', 'Loading history…'));
      return panel;
    }
    const days = history.days;
    if (!days.length) {
      panel.append(h('p.muted', 'No history yet. The hub records a day once PCs on this account have reported.'));
      return panel;
    }
    const readout = h('p.readout', { 'aria-live': 'polite' });
    const holder = h('div.chart-holder', { dataset: { chart: account.id } });
    holder._chart = { days, primaryName: C.PRIMARY_NAMES[account.provider] || 'Limit', readout };
    const totals = days.reduce((acc, d) => {
      acc.tokens += d.tokens || 0;
      acc.hits += d.sessionCapHits || 0;
      return acc;
    }, { tokens: 0, hits: 0 });
    panel.append(
      h('div.history-stats.muted.small',
        h('span', `${C.fmtTokens(totals.tokens)} tokens`),
        h('span', `${C.fmtTokens(totals.tokens / days.length)} / day average`),
        account.provider === 'claude' ? h('span', `${totals.hits} 5-hour cap ${totals.hits === 1 ? 'hit' : 'hits'}`) : null),
      holder, readout,
      h('div.legend.small.muted', h('span.key.key-bar', 'tokens'), h('span.key.key-line', 'daily peak'),
        account.provider === 'claude' ? h('span.key.key-hit', '5-hour cap hit') : null));
    return panel;
  }

  function drawCharts() {
    for (const holder of document.querySelectorAll('.chart-holder')) {
      const chart = holder._chart;
      if (!chart) continue;
      const describe = (d) => {
        const parts = [`${shortDate(d.date)}: ${C.fmtTokens(d.tokens || 0)} tokens`];
        if (typeof d.maxPrimaryPercent === 'number') parts.push(`peak ${C.fmtPct(d.maxPrimaryPercent)}`);
        if (typeof d.primaryConsumed === 'number') parts.push(`${C.fmtPct(d.primaryConsumed)} of the limit used that day`);
        if (d.sessionCapHits) parts.push(`${d.sessionCapHits} cap ${d.sessionCapHits === 1 ? 'hit' : 'hits'}`);
        chart.readout.textContent = parts.join(' · ');
      };
      holder.replaceChildren(dailyChart(chart.days, {
        width: holder.clientWidth || 600, primaryName: chart.primaryName, onFocus: describe
      }));
      describe(chart.days[chart.days.length - 1]);
    }
  }

  function peoplePanel(account) {
    const history = state.history.get(account.id);
    const monthly = new Map();
    if (history && history !== 'missing') {
      for (const day of history.days) {
        for (const [personId, tokens] of Object.entries(day.tokensByPerson || {})) {
          monthly.set(personId, (monthly.get(personId) || 0) + (tokens || 0));
        }
      }
    }
    const rows = new Map();
    for (const p of account.people) rows.set(p.unmatched ? 'unmatched' : p.personId || `device:${p.deviceIds.join(',')}`, p);
    for (const id of account.roster) if (!rows.has(id)) rows.set(id, { personId: id, deviceIds: [], todayTokens: 0 });
    for (const id of monthly.keys()) if (!rows.has(id) && personById(id)) rows.set(id, { personId: id, deviceIds: [], todayTokens: 0 });
    const list = [...rows.values()].sort((a, b) => b.todayTokens - a.todayTokens || (monthly.get(b.personId) || 0) - (monthly.get(a.personId) || 0));
    const total = account.todayTokens || 0;
    const showMonthly = monthly.size > 0;

    return h('section.panel', { 'aria-labelledby': 'split-title' },
      h('h2#split-title', 'Who uses it'),
      list.length ? h('div.table-wrap', h('table',
        h('thead', h('tr', h('th', 'Person'), h('th.hide-sm', 'PCs'), h('th.num', 'Today'), h('th.num', 'Share'),
          showMonthly ? h('th.num', '30 days') : null, h('th', 'Roster'))),
        h('tbody', list.map((p) => {
          const onRoster = p.personId && account.roster.includes(p.personId);
          const share = total ? (p.todayTokens / total) * 100 : 0;
          return h('tr',
            h('td', p.unmatched ? h('span.muted', { title: UNMATCHED_TITLE }, 'Not matched to a PC') : p.personId ? h('span', nameOf(p.personId)) : h('span.muted', 'No person'), p.ambiguous ? h('span.chip-flag', { title: 'This PC reported two logins today' }, '?') : null),
            h('td.hide-sm.small.mono', p.deviceIds.join(', ') || '—'),
            h('td.num', p.unreported && !p.todayTokens ? h('span.muted', { title: 'This PC has not said which Cursor chats are its own' }, '?') : C.fmtTokens(p.todayTokens)),
            h('td.num', h('span.share', h('span.share-bar', { style: { width: `${Math.round(share)}%` } }), h('span', total && !(p.unreported && !p.todayTokens) ? C.fmtPct(share) : '—'))),
            showMonthly ? h('td.num', p.personId ? C.fmtTokens(monthly.get(p.personId) || 0) : '—') : null,
            h('td', p.unmatched ? h('span.muted', '—') : !p.personId ? h('a', { href: '#/people' }, 'Assign PC')
              : onRoster ? (p.todayTokens ? h('span.ok-text', 'On roster') : p.unreported ? h('span.muted', 'On roster, PC not reporting') : h('span.muted', 'On roster, idle'))
                : h('span.warn-text', 'Not on roster')));
        })))) : h('p.muted', 'Nobody uses this account yet.'));
  }

  function markDirty(panel, dirty) {
    panel.classList.toggle('dirty', dirty);
    for (const b of panel.querySelectorAll('[data-needs-dirty]')) b.disabled = !dirty;
  }

  function rosterPanel(account) {
    let roster = [...account.roster];
    const panel = h('section.panel', { dataset: { panel: `roster:${account.id}` }, 'aria-labelledby': 'roster-title' });
    const usedBy = new Set(account.people.filter((p) => p.personId && p.todayTokens > 0).map((p) => p.personId));
    const list = h('ul.roster');
    const select = h('select', { 'aria-label': 'Person to add' });
    const addButton = h('button.secondary', { type: 'button', onclick: () => { if (select.value) { roster.push(select.value); update(); } } }, 'Add');
    const suggestions = h('div.roster-hints');

    function update() {
      markDirty(panel, JSON.stringify(roster) !== JSON.stringify(account.roster));
      list.replaceChildren(...(roster.length ? roster.map((id) => h('li.roster-item',
        h('span', nameOf(id)),
        usedBy.has(id) ? h('span.small.ok-text', 'active today') : h('span.small.muted', 'idle today'),
        h('button.icon', { type: 'button', 'aria-label': `Remove ${nameOf(id)}`, title: 'Remove from roster', onclick: () => { roster = roster.filter((r) => r !== id); update(); } }, '×')))
        : [h('li.muted', 'Nobody on the roster yet.')]));
      const candidates = people().filter((p) => p.active && !roster.includes(p.id));
      select.replaceChildren(h('option', { value: '' }, candidates.length ? 'Choose a person…' : 'Everyone is on the roster'),
        ...candidates.map((p) => h('option', { value: p.id }, p.name)));
      select.disabled = addButton.disabled = !candidates.length;
      const unlisted = (account.rosterMismatch?.unlistedUsers || []).filter((id) => !roster.includes(id) && personById(id));
      suggestions.replaceChildren(...unlisted.map((id) => h('button.link', { type: 'button', onclick: () => { roster.push(id); update(); } },
        `+ Add ${nameOf(id)} (using it today)`)));
    }
    update();

    panel.append(
      h('h2#roster-title', 'Roster'),
      h('p.muted.small', 'Who is meant to use this login. Usage that doesn\'t match is flagged on the board.'),
      list, suggestions,
      h('div.inline-form', select, addButton),
      h('div.actions',
        h('button', { type: 'button', dataset: { needsDirty: '' }, disabled: true, onclick: async (e) => {
          const button = e.currentTarget;
          button.disabled = true;
          const ok = await mutate('Roster saved', () => api(`/admin/api/accounts/${encodeURIComponent(account.id)}`, { method: 'PUT', body: { roster } }), panel);
          if (!ok) button.disabled = false;
        } }, 'Save roster'),
        h('button.secondary', { type: 'button', dataset: { needsDirty: '' }, disabled: true, onclick: () => { roster = [...account.roster]; update(); } }, 'Revert')));
    return panel;
  }

  const PLAN_OPTIONS = ['pro', 'max-100', 'max-200', 'team', 'cursor-pro', 'cursor-business', 'cursor-ultra'];

  function settingsPanel(account) {
    const panel = h('section.panel', { dataset: { panel: `settings:${account.id}` }, 'aria-labelledby': 'settings-title' });
    const fieldId = (name) => `acct-${name}`;
    const label = h('input', { id: fieldId('label'), name: 'label', value: account.label, maxLength: 200, placeholder: account.observed?.email || 'e.g. Max-200 #2' });
    const plan = h('input', { id: fieldId('plan'), name: 'plan', value: account.plan, maxLength: 200, list: 'plan-options', placeholder: 'e.g. max-200' });
    const amount = h('input', { id: fieldId('amount'), name: 'amount', type: 'number', min: 0, step: 'any', inputMode: 'decimal', value: account.monthlyCost?.amount ?? '' });
    const currency = h('input', { id: fieldId('currency'), name: 'currency', value: account.monthlyCost?.currency || 'USD', maxLength: 3, size: 4, 'aria-label': 'Currency', autocapitalize: 'characters' });
    const notes = h('textarea', { id: fieldId('notes'), name: 'notes', rows: 2, maxLength: 2000 }, account.notes || '');
    const archived = h('input', { id: fieldId('archived'), name: 'archived', type: 'checkbox', checked: account.archived });
    const error = h('p.form-error', { role: 'alert' });

    const form = h('form', {
      oninput: () => markDirty(panel, true),
      onchange: () => markDirty(panel, true),
      onsubmit: async (e) => {
        e.preventDefault();
        error.textContent = '';
        const body = { label: label.value.trim(), plan: plan.value.trim(), notes: notes.value, archived: archived.checked };
        if (amount.value === '') body.monthlyCost = null;
        else {
          const value = Number(amount.value);
          const code = currency.value.trim().toUpperCase();
          if (!Number.isFinite(value) || value < 0) { error.textContent = 'Monthly cost must be a positive number.'; return; }
          if (!/^[A-Z]{3}$/.test(code)) { error.textContent = 'Currency must be a 3-letter code such as USD or INR.'; return; }
          body.monthlyCost = { amount: value, currency: code };
        }
        await mutate('Account saved', () => api(`/admin/api/accounts/${encodeURIComponent(account.id)}`, { method: 'PUT', body }), panel);
      }
    },
    h('div.field', h('label', { for: fieldId('label') }, 'Label'), label),
    h('div.field', h('label', { for: fieldId('plan') }, 'Plan'), plan,
      h('datalist#plan-options', PLAN_OPTIONS.map((p) => h('option', { value: p })))),
    h('div.field', h('label', { for: fieldId('amount') }, 'Monthly cost'), h('div.inline-form', amount, currency)),
    h('div.field', h('label', { for: fieldId('notes') }, 'Notes'), notes),
    h('label.toggle', archived, ' Archived (hidden from the board and suggestions)'),
    error,
    h('div.actions', h('button', { type: 'submit', dataset: { needsDirty: '' }, disabled: true }, 'Save'),
      h('button.secondary', { type: 'button', dataset: { needsDirty: '' }, disabled: true, onclick: () => { markDirty(panel, false); render(); } }, 'Revert')));
    panel.append(h('h2#settings-title', 'Account details'), form);
    return panel;
  }

  const CENTRAL_KINDS = {
    claude: [{ value: 'claude-session-key', label: 'Claude web sessionKey' }],
    cursor: [{ value: 'cursor-session', label: 'Cursor session cookie' }]
  };

  /** Workstream D: shown only when the overview carries `centralSource`. */
  function centralPanel(account) {
    const status = account.centralSource;
    if (!status || typeof status !== 'object') return null;
    const panel = h('section.panel', { dataset: { panel: `central:${account.id}` }, 'aria-labelledby': 'central-title' });
    const kinds = CENTRAL_KINDS[account.provider] || [];
    const kind = h('select', { id: 'central-kind', name: 'kind' }, kinds.map((k) => h('option', { value: k.value, selected: status.kind === k.value }, k.label)));
    const secret = h('input', { id: 'central-secret', name: 'secret', type: 'password', autocomplete: 'off', spellcheck: false, required: true, placeholder: status.configured ? 'Paste a new value to replace' : 'Paste the value' });
    const error = h('p.form-error', { role: 'alert' });
    const statusLine = status.configured
      ? h('p.small', h('span.badge.risk-ok', 'Configured'),
        status.lastOkAt ? h('span.muted', ` last good poll ${C.fmtRelative(C.timeOf(status.lastOkAt), now())}`) : h('span.muted', ' not polled yet'),
        status.lastError ? h('span.error-text', ` · last error: ${typeof status.lastError === 'string' ? status.lastError : status.lastError.message || 'unknown'}`) : null)
      : h('p.small.muted', account.provider === 'claude'
        ? 'Not configured. A PC on this account that is signed in to Claude Code reports its limits; PCs that use only the Claude desktop app cannot, so add a source here if none is.'
        : 'Not configured. PCs on this login report its limits.');

    const form = h('form', {
      oninput: () => markDirty(panel, secret.value.length > 0),
      onsubmit: async (e) => {
        e.preventDefault();
        error.textContent = '';
        const value = secret.value.trim();
        if (!value) { error.textContent = 'Paste the session value first.'; return; }
        secret.value = '';
        await mutate('Central source saved', () => api(`/admin/api/accounts/${encodeURIComponent(account.id)}/central-source`, { method: 'PUT', body: { kind: kind.value, secret: value } }), panel);
      }
    },
    h('div.field', h('label', { for: 'central-kind' }, 'Type'), kind),
    h('div.field', h('label', { for: 'central-secret' }, 'Session value'), secret),
    h('p.muted.small', 'Stored on the hub only and never shown again. Use this for accounts used only in the browser or desktop chat app.'),
    error,
    h('div.actions',
      h('button', { type: 'submit' }, status.configured ? 'Replace' : 'Save'),
      status.configured ? h('button.danger', { type: 'button', onclick: async () => {
        if (!confirm('Stop polling this account centrally and delete the stored session?')) return;
        await mutate('Central source removed', () => api(`/admin/api/accounts/${encodeURIComponent(account.id)}/central-source`, { method: 'DELETE' }));
      } }, 'Remove') : null));

    panel.append(h('h2#central-title', 'Central limit source'), statusLine, form);
    return panel;
  }

  // --- People & devices --------------------------------------------------------

  function peopleView() {
    const o = state.overview;
    const deviceById = new Map(o.devices.map((d) => [d.deviceId, d]));
    const attention = [];

    if (o.unregisteredPeople.length) {
      attention.push(h('section.panel.attention', { 'aria-labelledby': 'unregistered-title' },
        h('h2#unregistered-title', 'New people'),
        h('p.muted.small', 'PCs installed with these names report to the hub, but nobody by that name exists yet.'),
        h('ul.attention-list', o.unregisteredPeople.map((slug) => {
          const devices = o.devices.filter((d) => slugOfDevice(d.deviceId) === slug);
          return h('li',
            h('div', h('strong', C.nameFromSlug(slug)), h('span.muted.small.mono', ` ${slug}`),
              h('div.small.muted', devices.map((d) => d.deviceId).join(', '))),
            h('button', { type: 'button', onclick: (e) => {
              e.currentTarget.disabled = true;
              mutate(`${C.nameFromSlug(slug)} added`, () => api(`/admin/api/people/${encodeURIComponent(slug)}`, { method: 'PUT', body: { name: C.nameFromSlug(slug) } }));
            } }, `Create ${C.nameFromSlug(slug)}`));
        }))));
    }

    const plainUnassigned = plainUnassignedDevices(o);
    if (plainUnassigned.length) {
      attention.push(h('section.panel.attention', { 'aria-labelledby': 'unassigned-title' },
        h('h2#unassigned-title', 'PCs without a person'),
        h('p.muted.small', 'Their usage counts toward the account but not toward anyone. Pick who uses each one.'),
        h('ul.attention-list', plainUnassigned.map((id) => {
          const d = deviceById.get(id);
          return h('li',
            h('div', h('strong.mono', id), d ? h('div.small.muted', `${d.platform || 'unknown platform'} · seen ${C.fmtRelative(C.timeOf(d.lastSeenAt), now())} · ${C.fmtTokens(d.todayTokens)} today`) : null),
            ownerSelect(id, null, `Person for ${id}`));
        }))));
    }

    return h('div.view', { dataset: { key: 'people' } },
      h('header.view-head', h('h1', 'People & devices'), h('p.muted', 'Each PC belongs to one person. The installer names it; you can override it here.')),
      attention,
      devicesPanel(o),
      peopleListPanel(o));
  }

  /** Unassigned PCs that a "create person" action would not already fix. */
  function plainUnassignedDevices(o) {
    return o.unassignedDevices.filter((id) => !o.unregisteredPeople.includes(slugOfDevice(id)));
  }

  /** Items on the People & devices page that need the manager. */
  function attentionCount(o) {
    return o.unregisteredPeople.length + plainUnassignedDevices(o).length;
  }

  /** The person slug an installer encoded in "slug@HOSTNAME" (D2), or ''. */
  function slugOfDevice(deviceId) {
    const at = deviceId.indexOf('@');
    return at > 0 ? C.slugify(deviceId.slice(0, at)) : '';
  }

  function ownerSelect(deviceId, device, label) {
    const autoSlug = slugOfDevice(deviceId);
    const manual = device?.personSource === 'manual';
    const autoPerson = autoSlug && personById(autoSlug);
    const select = h('select', {
      'aria-label': label,
      onchange: async () => {
        const value = select.value;
        select.disabled = true;
        const person = value ? nameOf(value) : 'automatic';
        const ok = await mutate(`${deviceId} → ${person}`, () => api(`/admin/api/devices/${encodeURIComponent(deviceId)}/owner`, { method: 'PUT', body: { personId: value || null } }));
        if (!ok) select.disabled = false;
      }
    },
    h('option', { value: '', selected: !manual }, autoPerson ? `Automatic (${autoPerson.name})` : device ? 'Nobody (automatic)' : 'Choose a person…'),
    people().map((p) => h('option', { value: p.id, selected: manual && device.personId === p.id }, p.name + (p.active ? '' : ' (inactive)'))));
    return select;
  }

  function devicesPanel(o) {
    const devices = [...o.devices].sort((a, b) => Number(b.stale) - Number(a.stale) || a.deviceId.localeCompare(b.deviceId));
    return h('section.panel', { dataset: { panel: 'devices' }, 'aria-labelledby': 'devices-title' },
      h('h2#devices-title', `PCs (${o.devices.length})`),
      devices.length ? h('div.table-wrap', h('table.devices',
        h('thead', h('tr', h('th', 'PC'), h('th', 'Person'), h('th.hide-sm', 'Accounts'), h('th.num', 'Today'), h('th', 'Last seen'))),
        h('tbody', devices.map((d) => h(`tr${d.stale ? '.stale' : ''}`,
          h('td.td-pc', h('div.mono', d.deviceId), h('div.small.muted', d.platform || '')),
          h('td.td-person', ownerSelect(d.deviceId, d, `Person for ${d.deviceId}`),
            d.personSource === 'manual' ? h('div.small.muted', 'set by hand') : null),
          h('td.hide-sm', d.accountIds.length ? d.accountIds.map((id) => h('div', h('a', { href: accountHref(id) }, accountName(id)))) : h('span.muted', 'none')),
          h('td.num.td-today', C.fmtTokens(d.todayTokens)),
          h('td.td-seen', d.stale ? h('span.badge.stale', { title: 'No report within the stale window' }, `stale · ${C.fmtRelative(C.timeOf(d.lastSeenAt), now())}`)
            : h('span.muted', C.fmtRelative(C.timeOf(d.lastSeenAt), now())))))))) : emptyState('No PCs have reported yet.', 'Install the agent on a PC and it appears here within a few minutes.'));
  }

  function peopleListPanel(o) {
    const panel = h('section.panel', { dataset: { panel: 'people' }, 'aria-labelledby': 'people-title' });
    const name = h('input', { id: 'new-person-name', placeholder: 'Full name', maxLength: 200, required: true, autocomplete: 'off' });
    const slug = h('input', { id: 'new-person-id', placeholder: 'id (from the name)', maxLength: 40, pattern: '[a-z0-9][a-z0-9\\-]*', autocomplete: 'off', class: 'mono' });
    let slugTouched = false;
    const error = h('p.form-error', { role: 'alert' });
    const form = h('form.add-person', {
      oninput: (e) => {
        if (e.target === slug) slugTouched = slug.value !== '';
        if (e.target === name && !slugTouched) slug.value = C.slugify(name.value);
        markDirty(panel, Boolean(name.value || slug.value));
      },
      onsubmit: async (e) => {
        e.preventDefault();
        error.textContent = '';
        const id = C.slugify(slug.value || name.value);
        if (!id) { error.textContent = 'Enter a name.'; return; }
        if (personById(id)) { error.textContent = `${nameOf(id)} already has the id "${id}".`; return; }
        await mutate(`${name.value.trim()} added`, () => api(`/admin/api/people/${encodeURIComponent(id)}`, { method: 'PUT', body: { name: name.value.trim() } }), panel);
      }
    },
    h('div.field', h('label', { for: 'new-person-name' }, 'Name'), name),
    h('div.field', h('label', { for: 'new-person-id' }, 'Id'), slug),
    h('button', { type: 'submit' }, 'Add person'));

    const list = o.people;
    panel.append(
      h('h2#people-title', `People (${list.length})`),
      h('p.muted.small', 'A PC installed as "id@HOSTNAME" maps to the person with that id automatically.'),
      list.length ? h('div.table-wrap', h('table',
        h('thead', h('tr', h('th', 'Name'), h('th.hide-sm', 'Id'), h('th.hide-sm', 'PCs'), h('th', 'Accounts today'), h('th', 'Active'), h('th', h('span.sr-only', 'Actions')))),
        h('tbody', list.map((p) => h(`tr${p.active ? '' : '.inactive'}`,
          h('td', p.name),
          h('td.hide-sm.mono.small', p.id),
          h('td.small.hide-sm', p.deviceIds.length ? p.deviceIds.join(', ') : h('span.muted', 'none')),
          h('td.small', p.accountIds.length ? p.accountIds.map((id) => h('div', h('a', { href: accountHref(id) }, accountName(id)))) : h('span.muted', '—')),
          h('td', h('input', { type: 'checkbox', checked: p.active, 'aria-label': `${p.name} active`, onchange: (e) => {
            const active = e.target.checked;
            mutate(`${p.name} ${active ? 'is active' : 'marked inactive'}`, () => api(`/admin/api/people/${encodeURIComponent(p.id)}`, { method: 'PUT', body: { name: p.name, active } }));
          } })),
          h('td', h('button.icon.danger', { type: 'button', title: `Delete ${p.name}`, 'aria-label': `Delete ${p.name}`, onclick: () => {
            if (!confirm(`Delete ${p.name}? They are removed from every roster and their hand-set PC mappings are cleared. Their PCs keep reporting.`)) return;
            mutate(`${p.name} deleted`, () => api(`/admin/api/people/${encodeURIComponent(p.id)}`, { method: 'DELETE' }));
          } }, '×'))))))) : h('p.muted', 'No people yet.'),
      h('h3', 'Add a person'), form, error);
    return panel;
  }

  // --- Wiring -------------------------------------------------------------------

  $('#login').addEventListener('submit', onLogin);
  $('#logout').addEventListener('click', logout);
  $('#refresh').addEventListener('click', async (e) => {
    const button = e.currentTarget;
    button.disabled = true;
    try { await refresh(); } catch (error) { if (error.status !== 401) toast(`Refresh failed: ${error.message}`, 'error'); }
    button.disabled = false;
  });
  window.addEventListener('hashchange', () => {
    const route = currentRoute();
    render();
    if (route.view === 'account' && !state.history.has(route.id)) loadHistory(route.id).then(render);
    if (route.view === 'accounts' && state.features.suggestions && !state.suggestions) loadSuggestions().then(render);
  });
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(drawCharts, 150);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.overview && now() - state.loadedAt > REFRESH_MS) refresh().catch(() => {});
  });
  boot();
})();
