// Sums and selections of the page. Nothing is drawn here, so a test runs this file as it is.

/** Plain-Map grouping helper so browsers without `Map.groupBy` (Safari 16.4) open every area. */
function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push(item);
  }
  return groups;
}

/** Adds amounts as `sumValuations` does: an end that one usage leaves open stays open. */
function totalOf(amounts) {
  const count = (key) => amounts.reduce((sum, amount) => sum + amount[key], 0);
  const add = (key) => amounts.reduce((sum, amount) => sum + BigInt(amount[key]), 0n);
  const valued = count('valued');
  const gaps = {};
  for (const amount of amounts)
    for (const [reason, records] of Object.entries(amount.gaps))
      gaps[reason] = (gaps[reason] ?? 0) + records;
  let method = amounts.some((amount) => amount.interval) ? 'interval' : 'exact';
  if (count('upper') > 0) method = 'upper';
  if (count('lower') > 0) method = 'lower';
  if (valued === 0) method = null;
  return {
    valued,
    gaps,
    method,
    min: method === null || method === 'upper' ? null : add('min'),
    max: method === null || method === 'lower' ? null : add('max'),
  };
}

/** A total for each of `count` outcomes, rounded outward. Without an outcome there is none. */
function perOutcome(total, count) {
  if (count === 0) return null;
  const by = BigInt(count);
  return {
    ...total,
    min: total.min === null ? null : total.min / by,
    max: total.max === null ? null : (total.max + by - 1n) / by,
  };
}

/** The size of a total for sorting, or `null` when it is unknown. */
const sizeOf = (total) => (total.valued === 0 ? null : (total.max ?? total.min));
/** The upper bound of a total for shares, bars and ranking, or `null` when open above. */
const upperOf = (total) => (total.valued === 0 ? null : total.max);

const CENT = 10_000_000n;
function dollars(nano, rounding) {
  const shift = { down: 0n, nearest: CENT / 2n, up: CENT - 1n }[rounding];
  const digits = String((nano + shift) / CENT).padStart(3, '0');
  return `${digits.slice(0, -2).replace(/\B(?=(\d{3})+$)/gu, ',')}.${digits.slice(-2)}`;
}

/**
 * An amount in dollars that is never narrower than it is known, or `null` when it is unknown. With
 * `sure: false` some cost is not in it, so it is what was recorded and no upper bound.
 */
function money({ method, min, max, sure = true }) {
  if (method === null) return null;
  if (method === 'lower') return `≥ ${dollars(min, 'down')}`;
  if (method === 'upper') return `${sure ? '≤ ' : ''}${dollars(max, 'up')}`;
  if (method === 'interval' && min !== max) return `${dollars(min, 'down')}–${dollars(max, 'up')}`;
  return max > 0n && max < CENT ? '< 0.01' : dollars(max, 'nearest');
}

function percent(part, whole) {
  if (part === null || !whole) return null;
  const share = Number((part * 1000n) / whole) / 10;
  return part > 0n && share < 1 ? '< 1 %' : `${Math.round(share)} %`;
}

/** A total's share of `whole`, or `null` when either has no upper bound. */
const sharePercent = (part, whole) => percent(upperOf(part), upperOf(whole));

/** A setup in the address and in a filter. A model alone stands for each of its efforts. */
const keyOf = ({ model, effort }) => `${model}|${effort ?? ''}`;
const bySize = (a, b) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? 1 : -1);
const costs = (items) => items.flatMap((item) => item.cost ?? []);

/** The setups that worked in a role on one outcome. */
function setupsIn({ work }, role) {
  const setups = work
    .filter((entry) => entry.role === role && entry.model !== null)
    .map(({ model, effort }) => ({ model, effort }));
  return [...new Map(setups.map((entry) => [keyOf(entry), entry])).values()];
}

/** The roles in the order of the work. Any other role of the project follows by its name. */
const ROLE_ORDER = [
  'architect',
  'implementer',
  'advisor',
  'helper',
  'qa',
  'review',
  'image-checker',
];
const rankOf = (role) => (ROLE_ORDER.includes(role) ? ROLE_ORDER.indexOf(role) : ROLE_ORDER.length);
/** A role of the project that is none of these goes by its configured name. */
const roleOf = ({ role, name }) => (role === 'other' ? (name ?? role) : role);
const byRank = (a, b) => rankOf(a.role) - rankOf(b.role);

/** Whether a run could be the one of a role in the matrix. A session has no key to compare. */
const isRunOf = (item) => (entry) =>
  entry.role === item.role && (item.name === null || entry.name === item.name);
/** Why no run of a role stands in an outcome: it was not used, or nothing says so and why. */
function idleLine(item, { work, absence, demanded, notYet, implementer }) {
  const { role, name } = item;
  const line = (gap, why) => ({ role: roleOf(item), name, entry: null, gap, why });
  if (demanded.some((asked) => asked.name === name)) return line('unrecorded', 'demanded');
  // The project did not have the role yet, so nothing could run in it.
  if (notYet.includes(name)) return line('unused', null);
  if (name === null && role === 'implementer')
    return implementer === 'unused' ? line('unused', null) : line('unrecorded', role);
  if (name === null && absence[role] === undefined) return line('unrecorded', role);
  // The key of a run is not always recorded. Then it may have been this role's.
  const keyless = ({ client, ...entry }) =>
    entry.role === role && entry.name === null && (role !== 'implementer' || client === 'router');
  if (work.some(keyless)) return line('unrecorded', 'keyless');
  const state = role === 'implementer' ? absence.worker : absence[role];
  return state === 'unused' ? line('unused', null) : line('unrecorded', state ?? role);
}
/** Somebody merged it on GitHub by hand, and no session is known that wrote it. */
const mergedByHand = ({ headless, implementer, evidence }) =>
  headless && implementer === null && evidence.gate.length === 0;
/**
 * What brings the heads for an outcome: its own one, and those of the latest others like it, 20 in all.
 * Git refuses the whole call for a name that is not there, as when a title ends with the number of an
 * issue. A pattern that finds nothing is no error. The quotes keep every shell from reading it.
 */
function fetchHeads(outcome, outcomes) {
  const others = outcomes
    .filter((item) => mergedByHand(item) && item.pullRequest !== outcome.pullRequest)
    .toSorted((a, b) => Date.parse(b.landedAt) - Date.parse(a.landedAt))
    .slice(0, 19);
  const numbers = [outcome, ...others].map((item) => item.pullRequest).toSorted((a, b) => b - a);
  const heads = numbers.map((number) => `refs/pull/${number}/head*`);
  return `git fetch origin ${heads.map((head) => `"${head}:${head}"`).join(' ')}`;
}
/**
 * One outcome's lines: first what worked, each setup of each role with the largest cost of a role
 * on top, then every role of the `matrix` without a run. `gap` says why a line has no cost: the role
 * was not used, the cost of its work is not recorded, or nothing says whether it worked.
 */
function linesOf(outcome, matrix = []) {
  const { work, absence, demanded } = outcome;
  const size = ({ entry: { cost } }) => (cost === null ? null : sizeOf(totalOf([cost])));
  const worked = work.map((entry) => ({
    ...{ role: roleOf(entry), name: entry.name, entry },
    ...{ gap: entry.cost === null ? 'cost' : null, why: null },
  }));
  // A role that the project no longer names has a line where nothing rules its work out.
  const unnamed = ['qa', 'review']
    .filter((role) => absence[role] !== 'unused' && !matrix.some((item) => item.role === role))
    .map((role) => ({ role, name: null }));
  const further = demanded.filter(({ name }) => !matrix.some((item) => item.name === name));
  const idle = [...matrix, ...further, ...unnamed].filter((item) => !work.some(isRunOf(item)));
  return [
    ...worked.toSorted((a, b) => byRank(a, b) || bySize(size(a), size(b))),
    ...idle.map((item) => idleLine(item, outcome)).toSorted(byRank),
  ];
}
const roleHas = (item, role, wanted) =>
  wanted === '' ||
  setupsIn(item, role).some((entry) => wanted === entry.model || wanted === keyOf(entry));

const DAY = 86_400_000;
/** The outcomes that match every filter, and the usage without an outcome in the same period. */
function select(model, { period, result, implementer, reviewer, search }, now) {
  const since = period === 'all' ? -Infinity : now - Number(period) * DAY;
  const recent = (at) => since === -Infinity || (at !== null && Date.parse(at) >= since);
  const words = search.trim().replace(/^#/u, '').toLowerCase();
  return {
    proofsStarted: model.proofsStarted,
    outcomes: model.outcomes.filter(
      (item) =>
        recent(item.landedAt ?? item.refusedAt ?? item.lastUsageAt) &&
        (result === '' || item.state === result) &&
        roleHas(item, 'implementer', implementer) &&
        roleHas(item, 'review', reviewer) &&
        (item.id.toLowerCase().includes(words) ||
          String(item.pullRequest).includes(words) ||
          item.title?.toLowerCase().includes(words) ||
          item.subject?.toLowerCase().includes(words)),
    ),
    // Unassigned work has no result, setup of an outcome or number.
    unbound: [result, implementer, reviewer, words].every((value) => value === '')
      ? model.unbound.filter((item) => recent(item.at))
      : [],
  };
}

/** Whether only some of the runs in a line have a cost. */
const isPartlyPriced = (entry) => entry.priced > 0 && entry.priced < entry.runs;
/** Whether a review can have run beside the known ones, because verdicts were not stored yet. */
const mayLackReviews = ({ work, reviewsKept }) =>
  !reviewsKept && work.some(({ role }) => role === 'review');
/**
 * The roles of an outcome with a run whose cost is not known, unless a role is known as not used.
 * Nothing records whether an architect, an advisor or a helper worked, so none of them decides here.
 */
function openRoles(outcome) {
  const { work, absence, demanded, implementer } = outcome;
  const without = ['implementer', 'qa', 'review'].filter(
    (role) =>
      !work.some((entry) => entry.role === role) &&
      (role === 'implementer' ? implementer !== 'unused' : absence[role] !== 'unused'),
  );
  const open = work.filter((entry) => entry.cost === null || isPartlyPriced(entry)).map(roleOf);
  const more = mayLackReviews(outcome) ? ['review'] : [];
  return [...new Set([...open, ...without, ...more, ...demanded.map(roleOf)])].sort(
    (a, b) => rankOf(a) - rankOf(b),
  );
}
/** Whether an open role neither ran in `work` nor was demanded by the gate. */
const unconfirmedRole = ({ work, demanded }, role) =>
  !work.some((entry) => roleOf(entry) === role) &&
  !demanded.some((entry) => roleOf(entry) === role);
const measurementOf = (outcome) => {
  if (outcome.cost.valued === 0) return 'unknown';
  const gaps = Object.keys(outcome.cost.gaps).length + openRoles(outcome).length;
  return outcome.complete && gaps === 0 ? 'complete' : 'partial';
};
const isMeasured = (outcome) => measurementOf(outcome) === 'complete';
/** What outcomes cost together. It is a bound only when nothing in any of them is unknown. */
const costOf = (outcomes) => ({ ...totalOf(costs(outcomes)), sure: outcomes.every(isMeasured) });

/** Sessions work in these roles. Their time is recorded for all sessions of a role together. */
const isOfSession = (role) => role === 'architect' || role === 'implementer';
// A Git duration can be unknown even when the displayed duration is known.
const comparisonTime = ({ comparisonSeconds, startToLandedSeconds }) =>
  comparisonSeconds === undefined ? startToLandedSeconds : comparisonSeconds;
/** Whether the time of an outcome is recorded, and which of the roles that worked have none. */
function timingOf(outcome) {
  const { sessionSeconds, work, implementer } = outcome;
  // An advisor or a helper works inside the turn of the session that called it.
  const untimed = work.filter(
    ({ role, caller, seconds, timed, runs }) =>
      !isOfSession(role) && caller === null && (seconds === null || timed < runs),
  );
  const planned = work.some(({ role }) => role === 'architect');
  const made = implementer === 'unused' ? [] : ['implementer'];
  const turn = [...(planned ? ['architect'] : []), ...made].filter(
    (role) => sessionSeconds[role] === undefined,
  );
  const roles = [...new Set([...turn, ...untimed.map(roleOf)])];
  if (comparisonTime(outcome) === null) return { state: 'unknown', roles };
  return { state: roles.length === 0 ? 'complete' : 'partial', roles };
}

/** Below this many known values a figure for each outcome or a median says nothing. */
const MINIMUM = 3;
/** A figure over the values that are known, and how many these are. */
function over(values, read) {
  const known = values.filter((value) => value !== null).sort((a, b) => a - b);
  return { count: known.length, value: known.length < MINIMUM ? null : read(known) };
}
const medianOf = (values) =>
  over(values, (known) => {
    const middle = known.length >> 1;
    return known.length % 2 === 1 ? known[middle] : (known[middle - 1] + known[middle]) / 2;
  });
const meanOf = (values) =>
  over(values, (known) => known.reduce((sum, value) => sum + value, 0) / known.length);

/** The finished reviews of an outcome, or `null` when none is recorded. */
function reviewsOf({ evidence }) {
  const finished = evidence.reviews.filter((item) => item.status === 'finished');
  return finished.length === 0 ? null : finished;
}
const isClean = (reviews) => reviews.every((item) => item.verdict === 'approve');

/** Keep the old figures only while the selection has no change under the new rule. */
function figureSelection(items, proofsStarted) {
  const earlier = items.filter((item) => item.state === 'earlier');
  const current = items.filter((item) => item.state !== 'earlier');
  // Before this clone stores its first proof, all costs still belong to one rule.
  const legacy =
    earlier.length > 0 &&
    proofsStarted === false &&
    !current.some((item) => item.state === 'verified' || item.state === 'proof_open');
  const previous = earlier.length > 0 && (legacy || current.length === 0);
  const outcomes = legacy ? items : previous ? earlier : current;
  return { outcomes, previous, legacy, oldCount: earlier.length };
}
const countedOutcome = (item) => item.state === 'verified' || item.state === 'earlier';

/** What a set of outcomes cost for each one that landed verified, and how fast and clean it was. */
function summaryOf(outcomes) {
  const landed = outcomes.filter((item) => item.landedAt !== null);
  const verified = outcomes.filter(countedOutcome);
  const priced = verified.filter((item) => item.cost.valued > 0);
  const total = costOf(outcomes);
  const reviews = landed.map(reviewsOf);
  const unnamed = (items) => items.filter((item) => item.implementer === null).length;
  return {
    landed: landed.length,
    verified: verified.length,
    priced: priced.length,
    total,
    allIn: perOutcome(total, verified.length),
    direct: perOutcome({ ...costOf(priced), sure: verified.every(isMeasured) }, priced.length),
    /** How many outcomes have a cost that is unknown or partly unknown. */
    unsure: outcomes.filter((item) => !isMeasured(item)).length,
    // An outcome without a recorded implementer costs more than its records say.
    unnamed: { allIn: unnamed(outcomes), direct: unnamed(priced) },
    time: medianOf(landed.map(comparisonTime)),
    verifiedTime: medianOf(verified.map(comparisonTime)),
    reviews: meanOf(reviews.map((items) => items && items.length)),
    // The records do not say which review was the first, but whether one asked for changes.
    clean: meanOf(reviews.map((items) => items && Number(isClean(items)))),
    findings: meanOf(landed.map((item) => item.findings)),
  };
}

function unboundTotal(entries) {
  const total = totalOf(costs(entries));
  return { ...total, sure: Object.keys(total.gaps).length === 0 };
}

function figuresOf({ outcomes: items, unbound: outsideWork, proofsStarted }) {
  const selection = figureSelection(items, proofsStarted);
  const { outcomes, previous } = selection;
  const unbound = previous && !selection.legacy ? [] : outsideWork;
  const everything = [...outcomes, ...unbound];
  const count = (state) => outcomes.filter((item) => measurementOf(item) === state).length;
  const measured = outcomes.filter(isMeasured);
  const outside = unboundTotal(unbound);
  const sure = outside.sure && measured.length === outcomes.length;
  return {
    ...summaryOf(outcomes),
    ...selection,
    proofOpen: outcomes.filter((item) => item.state === 'proof_open').length,
    refused: outcomes.filter((item) => item.state === 'refused').length,
    open: outcomes.filter((item) => item.state === 'open').length,
    recorded: { ...totalOf(costs(everything)), sure },
    lost: { ...totalOf(costs(everything.filter((item) => !countedOutcome(item)))), sure },
    unbound: outside,
    partial: count('partial'),
    unknown: count('unknown'),
    /** The same figures over those outcomes only in whose cost nothing is unknown. */
    measured: { count: measured.length, ...summaryOf(measured) },
  };
}

/** Whether an outcome or a row goes by the setup of its implementer, not by a word or by nothing. */
const isSetup = (implementer) => implementer !== null && typeof implementer !== 'string';
// A missing source affects completeness. A recorded call without a price also prevents a rank.
const unpricedUsage = ({ total }) => Object.keys(total.gaps).length > 0;
const costRank = (row) =>
  row.verified < MINIMUM || unpricedUsage(row) ? null : upperOf(row.allIn);
const timeRank = ({ verifiedTime }) => verifiedTime.value;

const REVIEW_LEVELS = [
  'tests',
  'tests + review',
  'no test',
  'earlier tests',
  'earlier tests + review',
];
function checkGroup({ state, level }) {
  if (state === 'earlier' && (level === 'tests' || level === 'tests + review'))
    return 'earlier ' + level;
  if (state === 'verified' && ['tests', 'tests + review', 'no test'].includes(level)) return level;
  return null;
}
const reviewGroups = (outcomes) => groupBy(outcomes, checkGroup);

/** Keep every outcome in one setup row. Only rank within a known kind of check. */
function setupsOf(outcomes, rank = costRank) {
  const groups = reviewGroups(outcomes);
  return [...REVIEW_LEVELS, null].flatMap((level) =>
    setupSummaries(groups.get(level) ?? [], level, rank),
  );
}

function setupSummaries(outcomes, level, rank) {
  const groups = groupBy(outcomes, ({ implementer }) =>
    isSetup(implementer) ? keyOf(implementer) : implementer,
  );
  const rows = [...groups.values()].map((group) => {
    const { implementer } = group[0];
    const figures = summaryOf(group);
    const named = isSetup(implementer);
    const size = named && level !== null ? rank(figures) : null;
    const order = named ? 0 : ['several', 'unused', null].indexOf(implementer) + 1;
    return { implementer, level, ...figures, size, order, outcomes: group };
  });
  return rows.sort(
    (a, b) =>
      a.order - b.order ||
      (a.size !== null && b.size !== null ? bySize(b.size, a.size) : bySize(a.size, b.size)) ||
      b.verified - a.verified ||
      b.landed - a.landed,
  );
}

/** Spans that hold the whole outcome, which is no part of its time. */
const WHOLE = ['delivery', 'opened_to_merge'];
/** The phases and waits of one outcome, by name. A wait has its reason as the name. */
const spansOf = ({ secondsByPhase, secondsWaited }) => [
  ...Object.entries(secondsByPhase)
    // A job's wait for a slot is among the waits as well.
    .filter(([name]) => !WHOLE.includes(name) && !name.endsWith('_wait'))
    .map(([name, seconds]) => ({ key: name, seconds })),
  ...Object.entries(secondsWaited).map(([name, seconds]) => ({ key: `wait-${name}`, seconds })),
];
/** The median of each recorded phase, the longest first. */
function phasesOf(outcomes) {
  const spans = groupBy(outcomes.flatMap(spansOf), ({ key }) => key);
  return [...spans]
    .map(([key, group]) => ({ key, ...medianOf(group.map(({ seconds }) => seconds)) }))
    .sort((a, b) => bySize(a.value, b.value) || b.count - a.count);
}

/** What landed in the same length of time before and after a moment, without what landed at it. */
function around(outcomes, moment, length) {
  const landed = outcomes
    .filter((item) => item.landedAt !== null)
    .map((item) => [Date.parse(item.landedAt) - moment, item]);
  const pick = (test) => landed.filter(([distance]) => test(distance)).map(([, item]) => item);
  return [pick((at) => at < 0 && at >= -length), pick((at) => at > 0 && at <= length)];
}

const tokensOf = (works) => ({
  count: works.reduce((sum, { tokens }) => sum + tokens.input + tokens.output, 0),
  open: works.some(({ tokens }) => tokens.open > 0),
});
/** The cost of the outcomes by role and, within a role, by setup, the largest first. */
function rolesOf(outcomes) {
  const sure = outcomes.every(isMeasured);
  const works = outcomes.flatMap(({ id, work }) =>
    work.filter(({ cost }) => cost !== null).map((entry) => ({ ...entry, id })),
  );
  const sum = (items) => ({
    total: { ...totalOf(costs(items)), sure },
    tokens: tokensOf(items),
    outcomes: new Set(items.map((item) => item.id)).size,
  });
  const roles = new Set([...ROLE_ORDER, ...works.map(roleOf)]);
  return [...roles].flatMap((role) => {
    const own = works.filter((work) => roleOf(work) === role);
    if (own.length === 0) return [];
    const setups = [...groupBy(own, keyOf).values()].map((group) => ({
      setup: { model: group[0].model, effort: group[0].effort },
      ...sum(group),
    }));
    setups.sort((a, b) => bySize(sizeOf(a.total), sizeOf(b.total)));
    return [{ role, setups, ...sum(own) }];
  });
}
