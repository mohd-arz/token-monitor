// @ts-check
'use strict';

/**
 * Rebalancing suggestions (D6): which people to move between accounts of the
 * same provider so no account runs dry before its primary window resets.
 * Pure: no I/O, no clock reads beyond `options.now`. Input shapes and the
 * defaults below are documented in docs/org/CONTRACTS.md "Suggestions input".
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

const DEFAULT_SUGGEST_OPTIONS = Object.freeze({
  /** An account is over when its projected use at reset reaches this %. */
  overPercent: 100,
  /** …or when it runs out more than this many hours before its window resets. */
  earlyRunOutHours: 12,
  /** Only accounts below this % may receive people. */
  underPercent: 60,
  /** Moves try to bring each over account below this %. */
  relieveBelowPercent: 95,
  /** A move never pushes its target above this %. */
  targetMaxPercent: 90,
  /** Days of history behind each person's share (today included). */
  lookbackDays: 7
});

const PROVIDER_NAMES = /** @type {Record<string, string>} */ ({ claude: 'Claude', cursor: 'Cursor' });
const WINDOW_NOUNS = /** @type {Record<string, string>} */ ({ claude: 'weekly limit', cursor: 'included usage' });

/**
 * @typedef {{ usedPercent: number, resetsAt: string | null }} WindowReading
 * @typedef {{ projectedUsedAtReset?: number | null, runOutAt?: string | null }} Projection
 * @typedef {{ personId: string | null, todayTokens: number, unmatched?: boolean }} AccountPerson
 * @typedef {{
 *   id: string, provider: string, displayName?: string, plan?: string, archived?: boolean,
 *   observed?: { primary?: WindowReading | null } | null,
 *   projection?: Projection | null,
 *   todayTokens?: number,
 *   people?: AccountPerson[]
 * }} SuggestAccount
 * @typedef {{ date: string, tokens?: number, unmatchedTokens?: number, tokensByPerson?: Record<string, number> }} HistoryDay
 * @typedef {Record<string, { days?: HistoryDay[] } | undefined>} SuggestHistory
 * @typedef {{ id: string, name?: string, active?: boolean }} SuggestPerson
 * @typedef {Partial<typeof DEFAULT_SUGGEST_OPTIONS> & { now?: number }} SuggestOptions
 * @typedef {{ from: number, to: number }} PercentPair
 * @typedef {{
 *   personId: string, personName: string, provider: string,
 *   fromAccountId: string, toAccountId: string, reason: string,
 *   before: PercentPair, after: PercentPair
 * }} Move
 * @typedef {{ fromHistory: boolean, total: number, byPerson: Map<string, number>, unmatched: number }} Usage
 * @typedef {{
 *   account: SuggestAccount, name: string, basis: number, current: number,
 *   projected: boolean, leadHours: number | null, usage: Usage
 * }} AccountState
 */

/** @param {unknown} value @returns {value is number} */
function positive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** @param {unknown} value */
function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Hub-local calendar day, the same keying workstream A uses for daily rollups. @param {number} ms */
function localDateKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Hours between run-out and reset, or null when either is unknown. @param {unknown} runOutAt @param {unknown} resetsAt */
function runOutLeadHours(runOutAt, resetsAt) {
  const out = typeof runOutAt === 'string' ? Date.parse(runOutAt) : NaN;
  const reset = typeof resetsAt === 'string' ? Date.parse(resetsAt) : NaN;
  return Number.isFinite(out) && Number.isFinite(reset) ? (reset - out) / HOUR_MS : null;
}

/**
 * Tokens per person on one account: earlier lookback days from history plus
 * today's live tokens from the overview.
 * @param {SuggestAccount} account
 * @param {{ days?: HistoryDay[] } | undefined} accountHistory
 * @param {string} fromKey @param {string} toKey
 * @returns {Usage}
 */
function usageOf(account, accountHistory, fromKey, toKey) {
  // Today always comes from the live overview: history's row for today lags
  // the devices by up to a tick. History supplies the earlier days only, and
  // the history endpoint zero-fills days it never saw, so a range with no
  // tokens counts as no history.
  const days = (Array.isArray(accountHistory?.days) ? accountHistory.days : [])
    .filter((day) => typeof day?.date === 'string' && day.date >= fromKey && day.date < toKey);
  /** @type {Map<string, number>} */
  const byPerson = new Map();
  let total = 0;
  // Account-wide usage no PC claimed (Cursor, D19): not fixable by assigning PCs.
  let unmatched = 0;
  for (const day of days) {
    if (positive(day.unmatchedTokens)) unmatched += day.unmatchedTokens;
    let attributed = 0;
    for (const [personId, tokens] of Object.entries(day.tokensByPerson || {})) {
      if (!positive(tokens)) continue;
      byPerson.set(personId, (byPerson.get(personId) || 0) + tokens);
      attributed += tokens;
    }
    total += Math.max(positive(day.tokens) ? day.tokens : 0, attributed);
  }
  const fromHistory = total > 0;
  let today = 0;
  for (const person of account.people || []) {
    if (!positive(person.todayTokens)) continue;
    today += person.todayTokens;
    if (person.unmatched) unmatched += person.todayTokens;
    if (person.personId) byPerson.set(person.personId, (byPerson.get(person.personId) || 0) + person.todayTokens);
  }
  total += Math.max(today, positive(account.todayTokens) ? account.todayTokens : 0);
  return { fromHistory, total, byPerson, unmatched };
}

/** @param {AccountState} a @param {AccountState} b */
function byName(a, b) {
  return a.name.localeCompare(b.name) || a.account.id.localeCompare(b.account.id);
}

/**
 * Suggests the fewest same-provider moves that keep accounts from running out
 * (docs/org/PLAN.md "C — Rebalancing suggestions").
 *
 * Moves are listed in the order they should be applied; each move's `before`
 * already includes the moves above it. Percentages are of each account's
 * primary window (Claude weekly, Cursor included usage) and assume accounts of
 * one provider have equal capacity.
 *
 * @param {{
 *   accounts: SuggestAccount[],
 *   history?: SuggestHistory | null,
 *   people?: SuggestPerson[],
 *   options?: SuggestOptions
 * }} input
 * @returns {{ generatedAt: string, moves: Move[], notes: string[] }}
 */
function suggestMoves({ accounts, history = null, people = [], options = {} }) {
  const opts = { ...DEFAULT_SUGGEST_OPTIONS, now: Date.now(), ...options };
  /** @type {string[]} */
  const notes = [];
  /** @param {string} text */
  const note = (text) => { if (!notes.includes(text)) notes.push(text); };
  const names = new Map(people.map((p) => [p.id, p.name || p.id]));
  const inactive = new Set(people.filter((p) => p.active === false).map((p) => p.id));
  const toKey = localDateKey(opts.now);
  const fromKey = localDateKey(opts.now - (opts.lookbackDays - 1) * DAY_MS);
  const period = `over the last ${opts.lookbackDays} days`;

  /** @type {AccountState[]} */
  const states = [];
  const unprojected = [];
  for (const account of accounts) {
    const name = account.displayName || account.id;
    const primary = account.observed?.primary;
    if (!primary || finiteOrNull(primary.usedPercent) === null) {
      if (!account.archived) note(`Skipped ${name}: no limit reading yet.`);
      continue;
    }
    const projected = finiteOrNull(account.projection?.projectedUsedAtReset);
    if (projected === null && !account.archived) unprojected.push(name);
    const basis = projected ?? primary.usedPercent;
    states.push({
      account, name, basis, current: basis,
      projected: projected !== null,
      leadHours: projected === null ? null : runOutLeadHours(account.projection?.runOutAt, primary.resetsAt),
      usage: usageOf(account, history?.[account.id], fromKey, toKey)
    });
  }

  if (!states.length) {
    note('No Claude or Cursor account has reported a limit reading yet.');
    return { generatedAt: new Date(opts.now).toISOString(), moves: [], notes };
  }
  if (!history) note("No usage history yet: each person's share is based on today's tokens only.");
  if (unprojected.length) {
    note(unprojected.length === states.filter((s) => !s.account.archived).length
      ? 'No projection yet: accounts are judged on their current limit % instead of projected use at reset.'
      : `No projection yet for ${unprojected.join(', ')}: judged on current limit % instead of projected use at reset.`);
  }

  /** @param {AccountState} s */
  const isOver = (s) => s.basis >= opts.overPercent || (s.leadHours !== null && s.leadHours > opts.earlyRunOutHours);

  /** @type {Move[]} */
  const moves = [];
  /** Person per provider is moved at most once per run. */
  const moved = new Set();
  const providers = [...new Set(states.map((s) => s.account.provider))].sort();
  let anyOver = false;

  for (const provider of providers) {
    const group = states.filter((s) => s.account.provider === provider);
    const sources = group.filter(isOver).sort((a, b) => b.basis - a.basis || byName(a, b));
    const targets = group.filter((s) => !s.account.archived && !isOver(s) && s.basis < opts.underPercent);
    const providerName = PROVIDER_NAMES[provider] || provider;
    const windowNoun = WINDOW_NOUNS[provider] || 'limit';
    if (sources.length) anyOver = true;

    for (const source of sources) {
      const { usage } = source;
      if (history && !usage.fromHistory) note(`No history yet for ${source.name}: its people's shares use today's tokens.`);

      let known = 0;
      /** @type {Array<{ personId: string, share: number, load: number }>} */
      let candidates = [];
      for (const [personId, tokens] of usage.byPerson) {
        if (!names.has(personId)) continue;
        known += tokens;
        if (inactive.has(personId) || moved.has(`${provider}:${personId}`) || !usage.total) continue;
        const share = tokens / usage.total;
        candidates.push({ personId, share, load: share * source.basis });
      }
      candidates.sort((a, b) => b.load - a.load || a.personId.localeCompare(b.personId));
      const unmatched = Math.min(usage.unmatched, Math.max(0, usage.total - known));
      const unassigned = usage.total - known - unmatched;
      if (usage.total && unassigned / usage.total >= 0.05) {
        note(`About ${Math.round(unassigned / usage.total * 100)}% of ${source.name}'s tokens come from devices with no person assigned; assign them in People & devices so they can be moved.`);
      }
      if (usage.total && unmatched / usage.total >= 0.05) {
        note(`About ${Math.round(unmatched / usage.total * 100)}% of ${source.name}'s tokens are Cursor chats no PC has claimed; PCs on this login need the current agent so their people can be moved.`);
      }

      /** @param {number} load */
      const bestTarget = (load) => targets
        .filter((t) => t.current + load <= opts.targetMaxPercent)
        .sort((a, b) => a.current - b.current || byName(a, b))[0];

      const startCount = moves.length;
      while (source.current >= opts.relieveBelowPercent && candidates.length) {
        const feasible = candidates
          .map((c) => ({ c, target: bestTarget(c.load) }))
          .filter((f) => f.target);
        if (!feasible.length) break;
        // Finish in one step with the lightest person who is enough; otherwise
        // take the heaviest who fits, which keeps the set of moves smallest.
        const finishers = feasible.filter((f) => source.current - f.c.load < opts.relieveBelowPercent);
        const pick = finishers.length
          ? finishers.reduce((best, f) => (f.c.load < best.c.load ? f : best))
          : feasible[0];
        const target = /** @type {AccountState} */ (pick.target);
        const { personId, share, load } = pick.c;
        const before = { from: source.current, to: target.current };
        source.current -= load;
        target.current += load;
        moved.add(`${provider}:${personId}`);
        candidates = candidates.filter((c) => c !== pick.c);

        const personName = /** @type {string} */ (names.get(personId));
        const state = !source.projected
          ? `${source.name} is already at ${Math.round(source.basis)}% of its ${windowNoun}.`
          : source.leadHours !== null && source.leadHours > opts.earlyRunOutHours
            ? `${source.name} is on pace to run out about ${Math.round(source.leadHours)} hours before its ${windowNoun} resets (projected ${Math.round(source.basis)}% at reset).`
            : `${source.name} is projected to reach ${Math.round(source.basis)}% of its ${windowNoun} by reset.`;
        moves.push({
          personId,
          personName,
          provider,
          fromAccountId: source.account.id,
          toAccountId: target.account.id,
          reason: `${state} ${personName} made up ${Math.round(share * 100)}% of its tokens ${usage.fromHistory ? period : 'today'}. `
            + `Moving ${personName} to ${target.name} should take ${source.name} from ${Math.round(before.from)}% to about ${Math.round(source.current)}% `
            + `and ${target.name} from ${Math.round(before.to)}% to about ${Math.round(target.current)}%.`,
          before: { from: Math.round(before.from), to: Math.round(before.to) },
          after: { from: Math.round(source.current), to: Math.round(target.current) }
        });
        const sourcePlan = source.account.plan;
        const targetPlan = target.account.plan;
        if (sourcePlan && targetPlan && sourcePlan !== targetPlan) {
          note(`${source.name} (${sourcePlan}) and ${target.name} (${targetPlan}) are on different plans; the after % assumes equal capacity.`);
        }
      }

      if (source.current >= opts.relieveBelowPercent) {
        if (moves.length > startCount) {
          note(`${source.name} would still be at about ${Math.round(source.current)}% after the suggested moves; no other ${providerName} account has room for more people.`);
        } else if (candidates.length) {
          note(`${source.name} is over, but no other ${providerName} account under ${opts.underPercent}% can take anyone without passing ${opts.targetMaxPercent}%.`);
        } else {
          note(`${source.name} is over, but none of its recent usage belongs to an active person who can be moved.`);
        }
      }
    }
  }

  if (!anyOver) note('No account is on track to run out before it resets; no moves needed.');
  return { generatedAt: new Date(opts.now).toISOString(), moves, notes };
}

module.exports = { DEFAULT_SUGGEST_OPTIONS, suggestMoves };
