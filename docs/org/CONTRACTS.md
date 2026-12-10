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
| `TOKEN_MONITOR_ORG_CREDENTIALS_FILE` | `org-credentials.json` beside the org data file | Central-poll sessions (workstream D). Owner-only: mode `0600` on POSIX; on Windows inheritance removed and full control for the hub's user SID only. |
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
- **Token attribution**: a device's `today.clients[<client>]` tokens are attributed to the account that device reports for the matching provider. Client → provider map: `ORG_PROVIDER_CLIENTS = { claude: ['claude'], cursor: ['cursor'] }`. If a device reports two accounts of the same provider (switched login), tokens go to the account whose row has the newest `updatedAt` and the person row is flagged `ambiguous: true`.
- **Stale devices**: `now - device.updatedAt > staleAfterMs` → `stale: true`; stale devices still count for today's tokens but not for window values.
- Never read `sessions`, `projects`, `projectLabel` or titles (D5).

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
    "devices": ["arun@ARUN-PC"],
    "rosterMismatch": { "unlistedUsers": ["chitra"], "idleRostered": ["bala"] }
  }],
  "people": [{ "id": "arun", "name": "Arun K", "active": true, "deviceIds": ["arun@ARUN-PC"], "accountIds": ["claude:sha256:ab12…"] }],
  "devices": [{ "deviceId": "arun@ARUN-PC", "personId": "arun", "personSource": "auto", "hostname": "ARUN-PC", "platform": "win32-x64", "lastSeenAt": "…", "stale": false, "accountIds": ["…"], "todayTokens": 900000 }],
  "unassignedDevices": ["build-box"],
  "unregisteredPeople": ["chitra"]
}
```

`observed` is `null` until any device (or a central source) reports the account. `observed.source` is `"device"` or `"central"`; `centralSource` is the secret-free status described under Central polling. `people[].personId` is `null` for usage from a device with no person yet (its `deviceIds` say which). A device whose own day has ended contributes no `todayTokens`. Phase 1 adds fields (`projection`, `sessionCapHits`, …); readers must ignore unknown fields.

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

## Workstream boundaries

Each Phase 1 workstream owns new files only and touches shared files only at the listed seams. If you need to change a seam, change it here in the same PR.

| WS | Owns | Seams it may touch |
|---|---|---|
| A — History & projection | `src/org/history.js`, `src/org/projection.js`, `tests/org/history*.test.js` | `extension.js` (register listener + `/admin/api/history`), overview `projection` field |
| B — Dashboard UI | `src/org/public/**` | none (consumes the API) |
| C — Suggestions | `src/org/suggest.js`, `tests/org/suggest*.test.js` | `extension.js` (`/admin/api/suggestions`) |
| D — Central polling | `src/org/central/**`, `tests/org/central*` | `extension.js` (routes, tick, overview decorator, `stop()`), `server.js` (`orgCredentialsFile`), overview `observed.source` + `centralSource` |
| E — Agent, installers, hub deploy | `installers/**`, `src/org/agentDefaults.js`, `deploy/**`, `docs/org/install.md` | `package.json` scripts (org-prefixed only) |

`src/org/extension.js` is the shared seam: keep each workstream's registration to a few lines in clearly separated blocks so parallel PRs merge with trivial conflicts.
