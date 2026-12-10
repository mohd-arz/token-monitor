'use strict';

// Phase 0 placeholder: proves the API end to end. Workstream B replaces it.
(() => {
  const $ = (selector) => document.querySelector(selector);
  const fmt = (n) => (typeof n === 'number' ? n.toLocaleString() : '—');
  const pct = (w) => (w && typeof w.usedPercent === 'number' ? `${Math.round(w.usedPercent)}%` : '—');

  async function api(path, options = {}) {
    const response = await fetch(path, {
      ...options,
      headers: { 'content-type': 'application/json', ...(options.headers || {}) },
      credentials: 'same-origin'
    });
    if (response.status === 401) throw Object.assign(new Error('unauthorized'), { status: 401 });
    return response.json();
  }

  function cell(text, className) {
    const td = document.createElement('td');
    td.textContent = text;
    if (className) td.className = className;
    return td;
  }

  function row(cells) {
    const tr = document.createElement('tr');
    for (const c of cells) tr.append(c);
    return tr;
  }

  async function render() {
    const data = await api('/admin/api/overview');
    const accounts = $('#accounts tbody');
    accounts.replaceChildren(...data.accounts.map((a) => row([
      cell(`${a.displayName} (${a.provider})`),
      cell(pct(a.observed && a.observed.primary), 'num'),
      cell(pct(a.observed && a.observed.session), 'num'),
      cell(fmt(a.todayTokens), 'num'),
      cell(a.people.map((p) => `${p.personId || p.deviceIds.join(',')}: ${fmt(p.todayTokens)}`).join(' · '))
    ])));
    const devices = $('#devices tbody');
    devices.replaceChildren(...data.devices.map((d) => row([
      cell(d.deviceId),
      cell(d.personId ? `${d.personId} (${d.personSource})` : 'unassigned'),
      cell(d.lastSeenAt ? new Date(d.lastSeenAt).toLocaleString() : '—'),
      cell(fmt(d.todayTokens), 'num')
    ])));
  }

  function show(authenticated) {
    $('#login').hidden = authenticated;
    $('#app').hidden = !authenticated;
  }

  async function boot() {
    try {
      await api('/admin/api/session');
      show(true);
      await render();
    } catch (_) {
      show(false);
    }
  }

  $('#login').addEventListener('submit', async (event) => {
    event.preventDefault();
    const password = new FormData(event.target).get('password');
    const result = await fetch('/admin/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password })
    });
    $('#login-error').textContent = result.ok ? '' : (result.status === 429 ? 'Too many attempts, wait a minute.' : 'Wrong password.');
    if (result.ok) boot();
  });
  $('#logout').addEventListener('click', async () => { await api('/admin/api/logout', { method: 'POST', body: '{}' }); show(false); });
  $('#refresh').addEventListener('click', () => render().catch(boot));
  boot();
})();
