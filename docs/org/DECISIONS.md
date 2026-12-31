---
summary: "Decision log for the Org edition: shared-subscription usage monitoring for an office. Each decision is final unless superseded by a later entry."
read_when:
  - Starting any work under src/org/, hub /admin routes, the org agent or installers
  - Unsure whether a product or architecture choice is open or already made
---

# Org edition — decisions

The Org edition turns Token Monitor into an office-wide monitor for **shared personal AI subscriptions** (Claude Pro/Max, Cursor). One account is logged in on several employees' PCs at once; managers (PM/MD) need to see which accounts drain fast or slow and move people between accounts.

Decisions are numbered and append-only. To change one, add a new entry that says `Supersedes Dn` and update the old entry's status line. Session briefs and PRs cite these numbers.

## Product

**D1 — Sharing model.** One subscription account is logged in on many people's own PCs at the same time. Account identity comes from the provider login on each PC (`limits.providers[].accountKey`), never typed by hand.

**D2 — Person attribution.** Each PC is labelled with its person once, at install time. The installer sets `TOKEN_MONITOR_DEVICE_ID=<person-slug>@<hostname>`; the hub derives the person from the part before `@`. The manager can override any device → person mapping in the dashboard. No wire-shape change is needed (see D11).

**D3 — v1 tools: Claude and Cursor only.** Claude (Claude Code CLI / Desktop: 5-hour, weekly windows, tokens) and Cursor (included-usage window, tokens). Other providers keep working upstream-style but get no org-specific features in v1.

**D4 — What "draining" means.** The dashboard must show, per account: weekly limit % plus projected run-out time at the current pace; daily usage history; per-person split within the account; how often the account hits its 5-hour cap.

**D5 — Access and privacy.** The dashboard is manager-only behind a password. Employee PCs collect **numbers only**: projects and session titles are disabled on org agents (`TOKEN_MONITOR_PROJECTS_ENABLED=0`, `TOKEN_MONITOR_SYNC_SESSION_TITLES=0`), and the org layer never displays project or session text even if a device sends it.

**D6 — Rebalancing.** The system shows data and suggests moves ("move Bala from Max-200 #2 to Max-100 #1"). It never changes logins. The manager applies a move by editing the roster; the next agent reading confirms it.

## Deployment

**D7 — Topology.** One always-on office machine runs the Node hub (`src/org/server.js`). Employee PCs run the silent headless agent. Managers use a browser at `http://<hub>:17321/admin`.

**D8 — Scale and platforms.** 30–100 PCs, Windows and macOS. Hub host: Windows (service/startup task) **and** Docker are both supported.

**D9 — Installers.** One-click installers for Windows and macOS that bundle Node + the agent, ask for person name and hub address once, and register a startup task (Windows) / launchd login agent (macOS). No git or npm on employee PCs.

**D10 — Limit sources.** Default: each agent reads limits from the Claude Code / Cursor login on that PC (existing upstream providers, no cookies needed). Optional per account: the manager pastes a web session in the dashboard and the hub polls that account centrally — for accounts used only in the Claude chat app / browser.

## Engineering

**D11 — Additive module, upstream stays mergeable.** All org code lives in `src/org/`, `tests/org/`, `docs/org/` and `installers/`. Upstream files get only minimal, clearly marked hooks (`// ORG HOOK:`). No changes to the device wire shape, existing endpoints, settings keys or env vars (AGENTS.md "Compatibility surfaces"). We keep merging `Javis603/token-monitor` `main`.

**D12 — Separate org storage.** Org state (people, accounts, rosters, device owners) lives in its own file, `data/org.json` (`TOKEN_MONITOR_ORG_DATA_FILE`), never inside the hub's `devices.json`. History has its own file (see CONTRACTS). Central-poll credentials have their own restricted file.

**D13 — Admin auth is separate from the device secret.** Agents keep using `TOKEN_MONITOR_SECRET`. Managers log in with `TOKEN_MONITOR_ADMIN_PASSWORD`; the hub issues an HttpOnly, `SameSite=Strict` session cookie. Admin routes live under `/admin` and never accept the device secret, and device routes never accept the admin cookie.

**D14 — Account identity.** `accountId = "<provider>:<accountKey>"`. Accounts auto-appear when any device reports them; the manager adds label, plan, monthly cost and roster.

**D15 — No new dependencies without discussion** (AGENTS.md). The dashboard is plain HTML/CSS/JS served by the hub — no build step, no framework. Charts are hand-drawn SVG.

## Process

**D16 — Delivery.** One branch + one PR per workstream on `mohd-arz/token-monitor`. **Always pass `--repo mohd-arz/token-monitor` to `gh pr create`** (and `--base main`): this repo is a fork, and `gh` defaults PRs to the upstream `Javis603/token-monitor`, which must never receive org work. Sessions never merge; the owner verifies and merges.

**D17 — Definition of done** for every PR: `npm run verify` passes; new behaviour has `node:test` tests under `tests/org/`; the narrowest doc in `docs/org/` is updated; the PR description states what was verified and what was not (platforms, manual checks).

**D19 — Cursor usage is credited per conversation.** Cursor's token usage comes from cursor.com for the whole login, so every PC on a shared Cursor account reports all of that account's usage; summing PCs would multiply it and give everyone the same share. Only the local Cursor app knows which conversations were held on a PC (its `composerHeaders` list). The org launcher therefore sends the hub the ids (never titles or content) of this PC's Cursor conversations active in the last 7 days, and the hub credits each of today's Cursor sessions to the PC that holds it. An account's Cursor total is the largest total any of its PCs reported; whatever no PC claims shows as "Not matched to a PC": PCs whose agent predates D19 or cannot reach the hub (flagged on the account), Cursor used where no agent runs, and usage Cursor records without a conversation. Claude is unaffected: each PC's Claude Code logs hold only its own usage. Assumes Cursor keeps chat history per machine; if it ever syncs history across machines, two PCs would list the same conversation and the first one claims it.

**D20 — Claude desktop-app PCs are attributed per session.** A PC reports a Claude limits row (and so an account) only when Claude Code on it has its own login, but many people use Claude only through the Claude desktop app, whose sign-in stays inside the app; asking each of them to sign in again with a shared account's credentials is not workable. The desktop app keeps each Claude Code session's record under `claude-code-sessions/<account uuid>/<organization uuid>/`, linked to the session's usage log by `cliSessionId`. The org launcher sends the hub, for this PC's sessions active in the last 7 days, the session ids grouped by `sha256` account key, computed with the same formula Claude's limits rows use (`hashKey('claude-account', 'account:<uuid>:organization:<uuid>')`), so the PC lands on the same org account a Claude Code login or a central claude.ai source would report; it sends no titles, folders or raw ids. The hub credits each of today's Claude sessions to the account it ran under; usage the desktop app does not list goes to the PC's Claude Code login account when it has one, else to the account the desktop app used last. Limits still need one reading per account, not per PC: a Central limit source on the account, or one PC on that account signed in to Claude Code. Rejected: reading the desktop app's stored sign-in, which would reuse a person's credentials without them knowing. Assumes the desktop app's folder names are Claude's account and organization UUIDs (the upstream provider note describes them so); if not, desktop-only PCs land on an account no limits source matches, which the dashboard shows as an account with tokens but "no reading yet".

**D21 — The org hub keeps device data in `devices.json`.** Upstream's own hub now defaults to SQLite and, on first start, moves `data/devices.json` into it. The org hub names its JSON file explicitly, which upstream still supports with atomic writes, so updating the hub migrates nothing and going back to an older version needs no restore. Org data and history are separate files either way (D12). Pointing `TOKEN_MONITOR_DATA_FILE` at a `.sqlite` file starts an empty database; it does not import the JSON.

**D18 — Commit trailers.** AGENTS.md says "never add an AI Co-Authored-By trailer" for upstream contributions. This fork's owner has not overridden that, so org commits follow AGENTS.md: no AI trailer.
