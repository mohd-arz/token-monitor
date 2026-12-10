---
summary: "Org edition delivery plan: phases, workstreams with acceptance criteria, dependencies and the owner's verification checklist."
read_when:
  - Starting or reviewing any Org edition workstream
  - Checking what is done, in flight or next
---

# Org edition — plan

Read [DECISIONS.md](DECISIONS.md) first, then [CONTRACTS.md](CONTRACTS.md). This file says **what** gets built in which order and how each piece is accepted.

## Phases

| Phase | Content | Runs |
|---|---|---|
| 0 — Foundation | Docs, org store, admin auth, `/admin` routes, live overview, org hub entry point, minimal placeholder page | One session (done first; everything depends on it) |
| 1 — Workstreams A–E | History & projection, dashboard UI, suggestions, central polling, agent + installers + hub deploy | Five parallel sessions, one PR each, all branched from the Phase 0 branch |
| 2 — Integration | Merge order A → C → D → B → E, end-to-end run with 2+ simulated agents, owner acceptance on real PCs | Owner + one session |

Phase 1 PRs target `main` on `mohd-arz/token-monitor` and state "depends on the Phase 0 PR". Until Phase 0 merges, their diffs include Phase 0 commits; that is expected.

## Phase 0 — Foundation (acceptance)

- `npm run org:hub` starts the hub with org routes; refuses to start without `TOKEN_MONITOR_ADMIN_PASSWORD` or `TOKEN_MONITOR_SECRET`.
- Login/logout/session work; wrong password → 401; brute force → 429; device secret cannot open `/admin/api/*`; admin cookie cannot post `/api/ingest`.
- People / device-owner / account CRUD persist to `data/org.json` with rollback on write failure.
- `GET /admin/api/overview` returns the CONTRACTS shape from real ingested device records (tested with fixture records for 2 accounts × 3 devices).
- Upstream `npm run hub` and all upstream tests unchanged; `npm run verify` green.

## Phase 1 workstreams

### A — History & projection

Store per-account history and predict run-out.

- On the extension tick (`onTick`, every 60 s) sample each org account's primary and session `usedPercent` at most every 5 minutes per account (plus on every change of `resetsAt`).
- Daily rollup per account and day (hub's local date): tokens per person (device `today` counters are cumulative per device-day — take the max per device per `periodWindows.today.key`, then sum), max primary %, primary % consumed that day (handling resets), session-cap hits (a hit = session `usedPercent` crosses ≥ 100, counted once per 5-hour window `resetsAt`).
- Projection for the current primary window: burn rate from samples since the window started (fallback: last 24 h), `projectedUsedAtReset`, `runOutAt` (null if it doesn't run out before reset), `pace` = used % ÷ elapsed % of the window.
- Retention 120 days; file `TOKEN_MONITOR_ORG_HISTORY_FILE`; atomic writes; bounded size (≤ 288 samples/account/day, older days keep only the rollup).
- API: `GET /admin/api/history?accountId=&days=30` → `{ days: [{ date, tokens, tokensByPerson, maxPrimaryPercent, primaryConsumed, sessionCapHits }], samples: [...last 7 days] }`. Overview gains `accounts[].projection` and `accounts[].sessionCapHits7d`.
- Tests: reset in the middle of a day, device day rollover, stale device, two devices on one account, projection with no samples.

### B — Dashboard UI

Plain HTML/CSS/JS in `src/org/public/` (D15), served at `/admin`.

- Login screen. Accounts board: one card per account sorted by soonest projected run-out, with weekly % bar, a pace marker (elapsed % of window), run-out time vs reset time, 5-hour window bar, 5h hits (7 days), people chips with today's tokens, roster-mismatch badges.
- Account detail: 30-day daily chart (SVG), per-person split table, roster editor, label/plan/cost editor.
- People & devices: device → person mapping, unassigned devices, unregistered people (one click to create).
- Suggestions panel (renders `/admin/api/suggestions`); central-source form on account detail (D's endpoints).
- Feature-detect Phase 1 endpoints (404 → hide that panel) so B can merge before or after A/C/D.
- Auto-refresh 60 s; works at 1280 px and on a phone; no external CDN requests.
- Verified with the built-in browser against a hub seeded by `scripts/org-seed.js` (B writes it); screenshots in the PR.

### C — Rebalancing suggestions

Pure `suggestMoves({ accounts, history, people, options })` in `src/org/suggest.js`.

- Only same-provider moves. An account is **over** when projected use at reset ≥ 100 % (or runs out > 12 h before reset); **under** when projected < 60 %.
- Person load = that person's share of the account's tokens over the last 7 days × the account's consumed %. Greedy: move the smallest set of people that brings over-accounts under 95 % without pushing the target over 90 %. Never suggest moving someone onto an archived account or a person inactive for 7 days.
- Each move: `{ personId, fromAccountId, toAccountId, reason, before: {from, to}, after: {from, to} }` with plain-English `reason`.
- API: `GET /admin/api/suggestions` → `{ generatedAt, moves, notes }`. Tests cover: no history, single account, tie-breaking, a person on two accounts.

### D — Central polling (D10)

- Manager pastes a Claude web `sessionKey` or Cursor session cookie per account; stored in `TOKEN_MONITOR_ORG_CREDENTIALS_FILE` (owner-only permissions on POSIX, user-only ACL on Windows), never returned by any API (only `configured: true`, `lastOkAt`, `lastError`).
- Poll every 5 min reusing the upstream provider fetchers (no forked copies of provider code). Verify the fetched `accountKey` matches the target account; mismatch → refuse and report.
- Results join observations as `observed.source: "central"` when no fresher device reading exists.
- API: `PUT /admin/api/accounts/:id/central-source` `{ kind, secret }`, `DELETE` same path, status in overview.
- Tests with injected transport fixtures; no real network in tests.

### E — Agent defaults, installers, hub deploy

- `src/org/agentDefaults.js` + docs: org agent env = `TOKEN_MONITOR_DEVICE_ID=<person-slug>@<hostname>`, `TOKEN_MONITOR_CLIENTS=claude,cursor`, `TOKEN_MONITOR_LIMITS_ENABLED=1`, `TOKEN_MONITOR_PROJECTS_ENABLED=0`, `TOKEN_MONITOR_SYNC_SESSION_TITLES=0`, hub URL + secret.
- Windows installer: bundles a pinned Node 22 runtime, the agent and the platform tokscale binary; asks for name + hub URL + secret; registers a per-user logon scheduled task; uninstaller removes it. macOS: same via a `.pkg` or signed script + launchd LaunchAgent. Propose the packaging tool in the PR (AGENTS.md: new tooling needs discussion) — prefer what electron-builder/OS ships already.
- Hub deploy: `deploy/docker/` (Dockerfile + compose with a data volume) and `deploy/windows/` (PowerShell that registers the org hub as a startup task and opens the firewall port).
- `docs/org/install.md`: manager-facing step-by-step for hub and for employee PCs.
- Verified: Windows installer run on this PC end to end (agent appears in overview); macOS path verified by script lint + dry-run, stated as untested on hardware if no Mac is available.

## Owner verification checklist (end of Phase 2)

1. Start the org hub on the office machine; open `/admin`, log in.
2. Install the agent on 2–3 PCs sharing one Claude account and 1 PC on another account.
3. Within ~5 minutes: both accounts appear, people auto-mapped, today's tokens per person, weekly %.
4. Label accounts and set rosters; reload — data persists across hub restart.
5. After a day: history chart shows a bar; projection and suggestions are plausible.
6. Confirm no project names or session titles appear anywhere in `/admin`.
