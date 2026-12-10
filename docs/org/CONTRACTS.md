---
summary: "Org edition contracts: module ownership, org.json data model, attribution rules, admin HTTP API, and the extension points each workstream builds on."
read_when:
  - Changing anything under src/org/ or tests/org/
  - Adding an /admin route or reading hub device records from org code
  - Starting a Phase 1 workstream (find your section under "Workstream boundaries")
---

# Org edition — contracts

Decisions referenced as Dn live in [DECISIONS.md](DECISIONS.md). The plan and workstream briefs are in [PLAN.md](PLAN.md).

## Runtime shape

```
employee PC (agent)  --POST /api/ingest (device secret)-->  org hub  <--browser /admin (admin cookie)--  manager
                                                            |
                                     createHub() upstream core + src/org/ extension
```

- `src/org/server.js` — org hub entry point (`npm run org:hub`). Builds the upstream hub with `createHub({ requestHandlers })` and attaches the org extension. The upstream `npm run hub` keeps working unchanged.
- `src/org/extension.js` — `createOrgExtension({ getDevices, ... })`: owns the org store, admin auth, `/admin` routes and a 60 s tick. Every Phase 1 module plugs in through three seams: `router.get/put/post/del(pattern, handler)`, `onTick((devices, at) => …)` and `decorateOverview((overview, devices) => …)`.
- Org code must **not** register `hub.onStats`: any stats listener makes the hub build a full aggregate on every ingest (100 PCs posting every few seconds). Periodic work runs on the tick and reads `hub.getDevices()`.
- The only upstream hook is `createHub({ requestHandlers })` in `src/hub/server.js` (marked `// ORG HOOK:`): each handler is `async (req, res, url) => boolean`, called before the device-secret gate; returning `true` means handled. Handlers must only claim paths under `/admin`.

## Files and env

| Env | Default | Meaning |
|---|---|---|
| `TOKEN_MONITOR_ADMIN_PASSWORD` | — (required) | Manager password. The org hub refuses to start without it. |
| `TOKEN_MONITOR_ORG_DATA_FILE` | `data/org.json` | People, accounts, rosters, device owners. |
| `TOKEN_MONITOR_ORG_HISTORY_FILE` | `data/org-history.json` | Daily account history (workstream A). |
| `TOKEN_MONITOR_ORG_CREDENTIALS_FILE` | `org-credentials.json` beside the org data file | Central-poll sessions (workstream D). Owner-only: mode `0600` on POSIX; on Windows a protected DACL whose only entry is full control for the hub's user (no inherited or explicit SYSTEM/Administrators entries). |
| `TOKEN_MONITOR_ADMIN_SESSION_HOURS` | `12` | Admin cookie lifetime. |

Existing hub env (`TOKEN_MONITOR_SECRET`, `TOKEN_MONITOR_PORT`, `TOKEN_MONITOR_DATA_FILE`, …) is unchanged.

## `org.json` (owner: `src/org/store.js`)

```json
{
  "version": 1,
  "updatedAt": "2026-12-10T09:00:00.000Z",
  "people": {
    "arun": { "id": "arun", "name": "Arun K", "active": true, "createdAt": "…" }
  },
  "deviceOwners": {
    "arun@ARUN-PC": { "personId": "arun", "source": "manual" }
  },
  "accounts": {
    "claude:sha256:ab12…": {
      "id": "claude:sha256:ab12…",
      "provider": "claude",
      "accountKey": "sha256:ab12…",
      "label": "Max-200 #2",
      "plan": "max-200",
      "monthlyCost": { "amount": 200, "currency": "USD" },
      "roster": ["arun", "bala"],
      "notes": "",
      "archived": false,
      "firstSeenAt": "…"
    }
  }
}
```

Rules:
- Person ids are slugs: lowercase `[a-z0-9-]`, 1–40 chars (`slugifyPerson()`).
- `deviceOwners` holds **manual overrides only**. Auto mapping (D2) is computed, not stored: device id `arun@ARUN-PC` → person `arun` if that person exists, otherwise an auto-created person is proposed in the overview as `unregisteredPeople`, not written.
- `accounts` entries are created by the manager (PUT) or by `store.observeAccount()` on first sighting (keeps `firstSeenAt`). Display falls back to the provider email / plan label when `label` is empty.
- All writes go through `store.update(mutator)`: validate → apply to a copy → `writeJsonAtomic` → swap in memory. A failed write leaves memory untouched (same rollback contract as the upstream hub).
- `roster` is the **planned** assignment. Actual usage comes from device observations. The dashboard shows both; a mismatch is a finding, not an error.

## Observations (owner: `src/org/observe.js`)

`observe(devices, store, { now, staleAfterMs })` is a pure function from hub device records (`hub.getDevices()`) + org store → the live overview. It is the single place that reads the upstream wire shape.

- **Org providers**: `ORG_PROVIDERS = ['claude', 'cursor']` (D3). Limits rows of other providers are ignored.
- **Account of a device**: every `limits.providers[]` row with an org provider and a non-empty `accountKey` → `accountId`. Rows with `status !== 'ok'` still link the device but carry no window values.
- **Primary window** (`primaryWindow(provider, windows)`): Claude → the `kind: 'weekly'` window **without** a `label` (labelled weekly windows are model-scoped promos); Cursor → the window labelled `Included usage`. **Session window**: Claude `kind: 'session'` (the 5-hour window); Cursor has none.
- **Same account, several devices**: window values come from the most recent `updatedAt` among non-stale rows (the hub already dedupes by `accountKey` the same way).
- **Stored vs wire shape**: `hub.getDevices()` returns normalized records whose usage lives under `periods.today` / `periods.month` / `periods.allTime` (the ingest payload has them at the top level). Read `device.periods?.today ?? device.today`.
- **Token attribution**: a device's `today.clients[<client>]` tokens are attributed to the account that device reports for the matching provider (Cursor and Claude desktop-app PCs differ, see below). Client → provider map: `ORG_PROVIDER_CLIENTS = { claude: ['claude'], cursor: ['cursor'] }`. If a device reports two accounts of the same provider (switched login), tokens go to the account whose row has the newest `updatedAt` and the person row is flagged `ambiguous: true`.
- **Stale devices**: `now - device.updatedAt > staleAfterMs` → `stale: true`; stale devices still count for today's tokens but not for window values.
- **Cursor (D19)**: a device's Cursor usage is the whole account's. The account's `todayTokens` is the largest `today.clients.cursor` among its devices, not their sum. Each device is credited the `totalTokens` of the `today.sessions["cursor:<id>"]` entries whose id it listed through the Cursor conversations route below; a conversation is credited once per account. A device with no list in the last 15 minutes gets nothing, its person row is marked `unreported: true` (and is not counted as idle on the roster), and its id goes into the account's `unreportedDeviceIds`. The rest of the account total is one people row `{ personId: null, deviceIds: [], todayTokens, unmatched: true }`.
- **Claude desktop app (D20)**: when a device has sent its desktop sessions through the route below, each `today.sessions["claude:<id>"]` it listed is credited to account `claude:<accountKey>` of that session, whether or not the device reports a limits row for it; the rest of its `today.clients.claude` goes to the account of its Claude limits row, else to its `currentAccountKey`. Such accounts appear in `accounts[]` and the store like any other, with `observed: null` until a device with a Claude Code login or a central source reads them; the device is listed in each account's `devices`, and its person row is never `ambiguous`. A device without a report is attributed as before.
- Read only session keys and `totalTokens` (Cursor and Claude desktop attribution); never `projects`, `projectLabel` or titles (D5).

### Agent routes (owner: `src/org/agentRoutes.js`; agent side `src/org/cursorLocal.js`, `src/org/claudeDesktopLocal.js`)

Both take `Authorization: Bearer <hub secret>` (the ingest secret; agents hold no manager session) and an `application/json` body of at most 256 KiB with a `deviceId`. `200 {ok, accepted}`; `400` invalid body, `401` wrong or no secret (also when the hub has none), `405` other methods, `413` too large, `415` not JSON. The hub keeps the latest report per device in memory only; the org launcher resends at least every 5 minutes, so a restarted hub relearns within that.

#### `PUT /org/agent/cursor-conversations`

Body `{ deviceId, conversationIds: string[] }`: at most 2000 ids matching `[A-Za-z0-9._:-]{1,128}`. A list older than 15 minutes counts as not reported. The launcher sends the ids of this PC's Cursor conversations updated in the last 7 days, read from the Cursor app's global `state.vscdb` (`composerHeaders` table and the legacy `composer.composerHeaders` key), and only when the agent tracks Cursor.

#### `PUT /org/agent/claude-desktop-sessions`

Body `{ deviceId, accounts: [{ accountKey, sessionIds: string[] }], currentAccountKey }`: at most 50 accounts and 2000 session ids in all; `accountKey` and `currentAccountKey` (or `null`) match `sha256:<64 hex>`, ids match `[A-Za-z0-9._:-]{1,128}`. A report does not expire: a session's account never changes. The launcher sends the `cliSessionId` of each Claude desktop-app session active in the last 7 days (`lastActivityAt`), grouped by `hashKey('claude-account', 'account:<account uuid>:organization:<organization uuid>')` of its `claude-code-sessions/<account>/<organization>/` folder (the app-data folders and the Windows Store build's `%LOCALAPPDATA%\Claude-Data\claude_*`), and as `currentAccountKey` the account of the newest one; only when the agent tracks Claude and the desktop app has a session store.

## Admin HTTP API (owner: `src/org/routes.js`)

All JSON. Everything under `/admin/api/*` except `login` requires the admin session cookie `tm_admin`; otherwise `401 {"error":"unauthorized"}`. Mutating requests must carry `content-type: application/json` (blocks form-post CSRF together with `SameSite=Strict`).

| Method & path | Body → Response |
|---|---|
| `GET /admin` | Dashboard HTML (static files from `src/org/public/`). |
| `GET /admin/static/*` | Static assets from `src/org/public/`. |
| `POST /admin/api/login` | `{password}` → `200 {ok:true}` + cookie, or `401`. 5 failures per IP per minute → `429`. |
| `POST /admin/api/logout` | → `200`, clears the cookie. |
| `GET /admin/api/session` | → `{authenticated:true, expiresAt}` |
| `GET /admin/api/overview` | → live overview (shape below). |
| `GET /admin/api/suggestions` | → `{generatedAt, moves, notes}` (see "Suggestions input"). |
| `PUT /admin/api/people/:id` | `{name, active?}` → person. Creates if missing. |
| `DELETE /admin/api/people/:id` | Removes the person, their roster slots and manual device mappings. |
| `PUT /admin/api/devices/:deviceId/owner` | `{personId}` (or `{personId:null}` to clear the override) → mapping. |
| `PUT /admin/api/accounts/:accountId` | `{label?, plan?, monthlyCost?, roster?, notes?, archived?}` → account. `accountId` is URL-encoded. |

Phase 1 adds (see PLAN.md): `GET /admin/api/history`, `GET /admin/api/suggestions`, and the central-source routes in [Central polling](#central-polling-owner-srcorgcentral).

Errors: `400 {error:"bad_request", message}`, `404 {error:"not_found"}`, `409 {error:"conflict"}`, `415 {error:"unsupported_media_type"}` (mutation without a JSON content type).

Route handlers return `{ status?, body?, headers? }`; throwing `OrgInputError` maps to 400/404. Admin responses carry no CORS headers and `cache-control: no-store`; HTML gets a strict CSP (`script-src 'self'; style-src 'self'`), so `src/org/public/` must not use inline scripts or inline styles.

### Overview shape

```json
{
  "generatedAt": "…",
  "accounts": [{
    "id": "claude:sha256:ab12…", "provider": "claude",
    "label": "Max-200 #2", "displayName": "Max-200 #2", "plan": "max-200",
    "monthlyCost": { "amount": 200, "currency": "USD" },
    "roster": ["arun", "bala"],
    "observed": {
      "email": "team2@example.com", "planLabel": "Max",
      "updatedAt": "…", "status": "ok",
      "primary": { "usedPercent": 71, "resetsAt": "…" },
      "session": { "usedPercent": 40, "resetsAt": "…" },
      "source": "device"
    },
    "centralSource": { "configured": false },
    "todayTokens": 1234567,
    "people": [{ "personId": "arun", "deviceIds": ["arun@ARUN-PC"], "todayTokens": 900000, "ambiguous": false }],
    "unreportedDeviceIds": [],
    "devices": ["arun@ARUN-PC"],
    "rosterMismatch": { "unlistedUsers": ["chitra"], "idleRostered": ["bala"] }
  }],
  "people": [{ "id": "arun", "name": "Arun K", "active": true, "deviceIds": ["arun@ARUN-PC"], "accountIds": ["claude:sha256:ab12…"] }],
  "devices": [{ "deviceId": "arun@ARUN-PC", "personId": "arun", "personSource": "auto", "hostname": "ARUN-PC", "platform": "win32-x64", "lastSeenAt": "…", "stale": false, "accountIds": ["…"], "todayTokens": 900000 }],
  "unassignedDevices": ["build-box"],
  "unregisteredPeople": ["chitra"]
}
```

`observed` is `null` until any device (or a central source) reports the account. `observed.source` is `"device"` or `"central"`; `centralSource` is the secret-free status described under Central polling. `people[].personId` is `null` for usage from a device with no person yet (its `deviceIds` say which). A device whose own day has ended contributes no `todayTokens`. Phase 1 adds fields (`projection` and `sessionCapHits7d`: see [History](#history-owner-srcorghistoryjs-srcorgprojectionjs); `observed.source` and `centralSource`: see [Central polling](#central-polling-owner-srcorgcentral)); readers must ignore unknown fields.

## History (owner: `src/org/history.js`, `src/org/projection.js`)

History is fed by the extension tick (60 s) from the decorated overview and `hub.getDevices()`; it never registers `hub.onStats`. It lives in `TOKEN_MONITOR_ORG_HISTORY_FILE`, default `org-history.json` **beside `org.json`** (so `data/org-history.json` for the default org file). The file is rewritten atomically, compact JSON, and only on a tick where something changed; a failed write keeps memory and retries on the next tick.

**Dates.** Day keys are `YYYY-MM-DD` in the hub process's time zone (`TZ`; a Docker hub needs `TZ` set to the office zone). Token rollups use the agent's own `periodWindows.today.key`, which in one office is the same date.

**Sampling.** Per account, from `observed.primary` / `observed.session` (so central readings join too once D fills `observed`). A sample is taken when the reading is newer than the last sample and ≥ 5 min have passed (≥ 30 min if both percents and both `resetsAt` are unchanged), or at once when any `resetsAt` changes, appears or disappears. At most 288 samples per account per day; raw samples are kept 8 days, day rollups 120 days.

**Rollup rules** (per account and day):
- `reportedTokens` (Cursor only, D19): the largest whole-account `today.clients.cursor` any device reported that day; 0 for Claude.
- `tokensByDevice`: each device's growth of its cumulative `today` counter for the provider's clients (`ORG_PROVIDER_CLIENTS`); for Cursor, of the tokens of its own conversations (as in observe; a device that has not reported its conversations adds nothing), added to the account the device is on now (newest limits row, as in observe). For a device that stays on one account this equals the max per device per day key; a device that switches account mid-day splits its day. An out-of-order record from an older device-day is ignored. Stale devices keep the tokens they already reported. A device with a Claude desktop report (D20) instead records, per Claude account, the day's largest total it had on that account (as in observe); once a device-day is recorded that way, ticks without its report add nothing for that device-day.
- `maxPrimaryPercent`: highest sampled primary %.
- `primaryConsumed`: percentage points used that day, summed between consecutive samples. A `resetsAt` change (> 1 h apart; jitter is the same window) means the meter restarted at 0, so the new value counts in full; a drop within the same known window counts 0; a drop where either side lacks `resetsAt` counts as a reset. The first sample ever is a baseline.
- `sessionCapHits`: session `usedPercent ≥ 100`, checked every tick, counted once per 5-hour window (`resetsAt`), on the day it is first seen. Cursor has no session window: `null`.
- Person attribution is resolved **at read time** with the current device → person mapping, so a manager's correction also fixes past days.

### `GET /admin/api/history?accountId=<id>&days=30`

`accountId` is `<claude|cursor>:<accountKey>` (URL-encoded); `days` is an integer 1–120 (default 30). `400` on bad input, `404` if neither the org store nor history knows the account.

```json
{
  "accountId": "claude:sha256:ab12…",
  "generatedAt": "2026-12-10T09:00:00.000Z",
  "timeZone": "Asia/Kolkata",
  "days": [{
    "date": "2026-12-10",
    "tokens": 1300,
    "tokensByPerson": { "arun": 1000 },
    "tokensByDevice": { "arun@ARUN-PC": 1000, "build-box": 300 },
    "unassignedTokens": 300,
    "unmatchedTokens": 0,
    "maxPrimaryPercent": 71,
    "primaryConsumed": 12.5,
    "sessionCapHits": 1
  }],
  "samples": [{
    "at": "2026-12-10T08:55:00.000Z",
    "primaryPercent": 70, "primaryResetsAt": "2026-12-14T00:00:00.000Z",
    "sessionPercent": 100, "sessionResetsAt": "2026-12-10T12:00:00.000Z"
  }]
}
```

`days` is dense, oldest first, ending today; a day with no data has zero tokens, `maxPrimaryPercent: null`, `primaryConsumed: 0`. `tokens = Σ tokensByPerson + unassignedTokens`. `unmatchedTokens` (Cursor) is the day's `reportedTokens` not credited to any device; it is included in `unassignedTokens` and `tokens`. `samples` covers the last 7 days, oldest first; any percent or `resetsAt` may be `null`.

### Overview additions

Each `accounts[]` row gains:
- `sessionCapHits7d`: session-cap hits over the last 7 hub days including today (`null` for Cursor).
- `projection`: `null` when there is no current primary reading, else:

```json
{
  "usedPercent": 71,
  "resetsAt": "2026-12-14T00:00:00.000Z",
  "windowStartsAt": "2026-12-07T00:00:00.000Z",
  "elapsedPercent": 50.6,
  "pace": 1.4,
  "burnRatePerHour": 0.85,
  "basis": "window",
  "projectedUsedAtReset": 141.6,
  "runOutAt": "2026-12-11T23:07:00.000Z"
}
```

- Window start: Claude weekly = `resetsAt − 7 days`; Cursor included usage = one calendar month before `resetsAt` (clamped, Dec 31 → Nov 30).
- `burnRatePerHour` (percentage points per hour) and `basis`, best evidence first: `window` = samples of the current window spanning ≥ 1 h, (current − first) ÷ span; `24h` = samples of the last 24 h spanning ≥ 1 h, consumed with the reset rules above; `window-average` = current % ÷ hours since the window started (used when there are no samples); `none` = less than 1 h of anything, rate `null`.
- `pace` = `usedPercent ÷ elapsedPercent`; 1 means on track to reach 100 % exactly at reset. `null` before 1 % of the window has elapsed.
- `projectedUsedAtReset` = current + rate × hours to reset; not clamped, so > 100 means it would run out. `null` without a rate or a `resetsAt`.
- `runOutAt`: when 100 % is reached at the current rate, or `null` if that is not before reset. An account already at ≥ 100 % reports the current time.

## Suggestions input (owner: `src/org/suggest.js`)

`suggestMoves({ accounts, history, people, options })` is pure. `GET /admin/api/suggestions` calls it with the live overview's `accounts` and `people` and returns `{ generatedAt, moves, notes }`.

- **`accounts`**: overview `accounts[]`. Reads `id`, `provider`, `displayName`, `plan`, `archived`, `observed.primary.{usedPercent,resetsAt}`, `todayTokens`, `people[].{personId,todayTokens,unmatched}` and, when workstream A adds it, `projection.{projectedUsedAtReset,runOutAt}`. Accounts with no primary reading are skipped with a note. Unmatched Cursor usage (`people[].unmatched`, history `unmatchedTokens`) gets its own note asking for the current agent, not the "assign them in People & devices" note.
- **`history`** (optional): per-account daily rollups, the per-account `days` of `GET /admin/api/history`:
  ```json
  { "claude:sha256:ab12…": { "days": [{ "date": "2026-12-10", "tokens": 1234567, "tokensByPerson": { "arun": 900000 } }] } }
  ```
  `date` is the hub-local day (`YYYY-MM-DD`); `tokens` is the account's total for that day, including usage no person is mapped to; `tokensByPerson` keys are person ids (other keys count as unattributed). Days outside the lookback window and unknown fields are ignored. The route builds it from A's history (`history.query`, `lookbackDays` days per account); an account first seen since the last tick has no entry yet and falls back to today's tokens.
- **`people`**: overview `people[]` (`id`, `name`, `active`). Only listed people are moved; `active: false` people never are.
- **Degraded input**: with no `history` (or no days for an over account), a person's share comes from today's tokens; with no `projection`, an account is judged on its current primary %. Both are stated in `notes`.

Each move is `{ personId, personName, provider, fromAccountId, toAccountId, reason, before: {from, to}, after: {from, to} }` (whole percents of the primary window). Moves are listed in the order to apply them, and each move's `before` already includes the moves above it. `notes` are plain-English strings for the dashboard (degraded input, accounts left over, devices with no person, plan mismatches, or "no moves needed").

Rules and `options` (defaults in `DEFAULT_SUGGEST_OPTIONS`):

| Option | Default | Meaning |
|---|---|---|
| `overPercent` | `100` | Over: projected use at reset (else current %) at or above this. |
| `earlyRunOutHours` | `12` | Also over: `projection.runOutAt` more than this many hours before `resetsAt`. |
| `underPercent` | `60` | Only accounts below this may receive people; archived accounts never do. |
| `relieveBelowPercent` | `95` | Moves try to bring each over account below this. |
| `targetMaxPercent` | `90` | A move never pushes its target above this. |
| `lookbackDays` | `7` | History days behind each person's share. A person with no tokens in this window has no load, so is never moved. |
| `now` | `Date.now()` | Clock for `generatedAt` and the lookback window. |

- **Load**: person's share of the account's tokens in the window × the account's basis % (projected at reset, else current). Moving the person subtracts that load from the source and adds the same points to the target: accounts of one provider are assumed to have **equal capacity**, and a note flags moves between different `plan` values.
- **Greedy**: per provider, over accounts most-over first. Each step takes the lightest person whose move alone brings the source below `relieveBelowPercent`, else the heaviest person who fits somewhere. A person's target is the eligible account with the lowest resulting %. A person moves at most once per provider per run; Claude and Cursor are never mixed. If no move fits, or the source stays over, a note says so.
- **Tie-breaks**: equal loads → person id ascending; equal target % → display name, then account id ascending.

## Central polling (owner: `src/org/central/`)

Optional per account (D10): a manager pastes a claude.ai `sessionKey` or a cursor.com `WorkosCursorSessionToken` and the hub polls that account itself.

- **Reuse, not copies.** `central/fetchers.js` calls the upstream `fetchClaudeLimits()` (web path, pinned to the pasted cookie and organization, prepaid balance off) and `fetchCursorLimits()` (with `listAccounts` returning only the pasted session), handing both the hub's `fetch` transport. Both run unchanged in a plain Node process. A Claude secret that does not normalize never reaches `fetchClaudeLimits`: without a cookie it would read the hub machine's own Claude Code login. `createOrgExtension({ centralTransport, centralFetchers })` is the injection seam (tests use fixture transports only).
- **Verify before storing.** `PUT` fetches once and stores the session only if the reading is `ok` and its `accountKey` matches `:accountId`; otherwise nothing is written. `POST` is the same without a target: it stores the session under whatever account it reads and creates that account in `org.json` (chat-only accounts are never reported by a device, so the manager cannot know their id).
- **Polling.** Every 5 min per account, started from the extension's 60 s tick. Failures back off exponentially (10, 20, 40 … min, capped at 60 min) and keep the last good reading. An `account_mismatch` on a scheduled poll stops that source until it is replaced or removed. Claude session renewals (`Set-Cookie: sessionKey`) are written back to the credentials file.
- **Merge.** `decorateOverview` replaces `observed` with the central reading (`source: "central"`) only when it is newer than the freshest non-stale device reading; device-derived fields (tokens, people, devices) are untouched. An account's `displayName` falls back to the central email when it has no label.
- **Secrets never leave the file.** No route, overview field or log line carries a session. Status (`centralSource`) is `{ configured: false }` or `{ configured: true, kind, lastOkAt, lastError, lastErrorCode, lastErrorAt, nextPollAt }` (`nextPollAt: null` = stopped after a mismatch).

| Method & path | Body → Response |
|---|---|
| `GET /admin/api/accounts/:accountId/central-source` | → `{ accountId, centralSource }` |
| `PUT /admin/api/accounts/:accountId/central-source` | `{ kind: "claude-web" | "cursor-web", secret, organizationId? }` → `{ accountId, centralSource }` |
| `POST /admin/api/central-sources` | same body → `{ accountId, centralSource }` for the account the session belongs to |
| `DELETE /admin/api/accounts/:accountId/central-source` | → `{ accountId, centralSource: { configured: false } }` (idempotent) |

`kind` must match the account's provider. `organizationId` picks one organization of a Claude login that has several. Refusals store nothing: `400 bad_request` (invalid kind / secret / id, checked before any request), `400 session_rejected` (provider refused the session), `400 organization_required` (with `organizationChoices: [{ id, name, plan }]`), `409 account_mismatch` (with `actualAccountId`), `502 source_unavailable` (outage, rate limit, Cloudflare challenge).

`org-credentials.json`: `{ "version": 1, "sources": { "<accountId>": { "kind", "secret", "organizationId", "updatedAt" } } }`. It is written atomically through a temp file that is restricted *before* the secret is written; if the restriction fails nothing is stored. Invalid entries are dropped on load; unparseable JSON stops the hub rather than being overwritten.

### What the dashboard reads from Phase 1 (workstream B)

The dashboard (`src/org/public/`) feature-detects every Phase 1 addition, so A, C and D can merge in any order. If a producer ships a different name or shape, change the consumer in `src/org/public/app.js` / `core.js` in the same PR.

| Producer | Dashboard reads | When it is absent |
|---|---|---|
| A | `accounts[].projection = { projectedUsedAtReset, runOutAt \| null, pace }` (numbers in %, ISO time) | Board falls back to a straight-line estimate from the window average (used % ÷ elapsed time) and marks it "est." |
| A | `accounts[].sessionCapHits7d` (number) | The "cap hits in 7 days" line is hidden. |
| A | `GET /admin/api/history?accountId=&days=30` → `days[].{date, tokens, tokensByPerson, maxPrimaryPercent, primaryConsumed, sessionCapHits}` | `404` hides the 30-day chart and the "30 days" column. |
| C | `GET /admin/api/suggestions` → `{ moves[], notes[] }`; `notes` entries are strings | `404` hides the panel for the rest of the page load. "Update rosters" on a move only PUTs the two rosters (D6). |
| D | `accounts[].centralSource = { configured, kind?, lastOkAt?, lastError? }` (never the secret) | The central-source form is hidden. |
| D | `PUT …/central-source` with `{ kind, secret }`; `kind` is `claude-session-key` or `cursor-session` (`CENTRAL_KINDS` in `app.js`) | — |
| D | `observed.source === 'central'` | Shown as "via central poll" on the card. |

The primary window's length, used for the pace marker and the fallback estimate, is 7 days for Claude and the calendar month before `resetsAt` for Cursor.

`scripts/org-seed.js` starts a throwaway org hub with fake devices for reviewing the dashboard by hand (`node scripts/org-seed.js --mock-phase1`, password `demo`). `--mock-phase1` adds stand-ins for the endpoints and fields above only where the real modules have not registered them.

## Workstream boundaries

Each Phase 1 workstream owns new files only and touches shared files only at the listed seams. If you need to change a seam, change it here in the same PR.

| WS | Owns | Seams it may touch |
|---|---|---|
| A — History & projection | `src/org/history.js`, `src/org/projection.js`, `tests/org/history*.test.js`, `tests/org/projection*.test.js` | `extension.js` (tick handler, overview decorator, `/admin/api/history`), overview `projection` / `sessionCapHits7d` fields |
| B — Dashboard UI | `src/org/public/**`, `scripts/org-seed.js`, `tests/org/dashboard*.test.js` | none (consumes the API) |
| C — Suggestions | `src/org/suggest.js`, `tests/org/suggest*.test.js` | `extension.js` (`/admin/api/suggestions`) |
| D — Central polling | `src/org/central/**`, `tests/org/central*` | `extension.js` (routes, tick, overview decorator, `stop()`), `server.js` (`orgCredentialsFile`), overview `observed.source` + `centralSource` |
| E — Agent, installers, hub deploy | `installers/**`, `src/org/agentDefaults.js`, `deploy/**`, `docs/org/install.md` | `package.json` scripts (org-prefixed only) |

`src/org/extension.js` is the shared seam: keep each workstream's registration to a few lines in clearly separated blocks so parallel PRs merge with trivial conflicts.
