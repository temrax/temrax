// What the page of `temrax ui` knows about cost: one entry per outcome, copied field by field from
// the analysis and the journal's evidence. Only the local page receives the proof's criterion text.
import {
  fromVersion8,
  reviewSettings,
  workSettings,
  writtenByEntries,
  type EffectiveConfig,
} from '@temrax/core/config';
import {
  analysisEvents,
  closedSpans,
  withQueueDecisions,
  type CostPart,
  type OutcomeProof,
  type PageTitles,
  type DeliveryAnalysis,
  type ProcessView,
  type SetupDay,
  type UsageMeasurement,
  unrecordedSentence,
} from '@temrax/observer';
import { sumValuations, type Valuation } from '@temrax/pricing';
import type { ObserverEvent } from '@temrax/schema/observer-event';
import type { StoredRuns } from '../observe-records.ts';
import { deliveryProofs, type JournalView } from '../observe.ts';
import { cures, mixedProof, proofParts, proofReasons } from '../cures.ts';
import type { DeliveryProof } from '@temrax/schema/governance';
import type { ConfigHistory } from './config-history.ts';

/**
 * An amount that adds up: the known lower and upper ends in whole nano dollars as decimal text, and
 * how many usages leave one end open. The page adds entries of a selection and then reads the total
 * as `sumValuations` does.
 */
export interface Amount {
  readonly valued: number;
  readonly min: string;
  readonly max: string;
  /** Usages with an upper bound alone, and usages with a lower bound alone. */
  readonly upper: number;
  readonly lower: number;
  /** Whether a usage has a range. */
  readonly interval: boolean;
  /** Usages without an amount, by reason. */
  readonly gaps: Readonly<Record<string, number>>;
}

/** What a role of the matrix does. The journal and its reports say author for the implementer. */
export type Role = 'architect' | 'implementer' | 'advisor' | 'helper' | 'qa' | 'review' | 'other';

/** One role of the project: what it does and its key. What every client has goes without a key. */
export interface MatrixRole {
  readonly role: Role;
  readonly name: string | null;
}

/** The roles whose runs leave a record of their own. */
export type Recorded = 'implementer' | 'qa' | 'review' | 'other';
/** The roles whose runs leave a stored governance record of their own. */
export type StoredRole = 'qa' | 'review' | 'other';
/**
 * What it means that no record of a role names a change. It was not used, or nothing says so: no
 * store was read, one of its records was not readable, the change has not landed, or the first
 * record of the role is from a later change.
 */
export type Absence = 'unused' | 'unread' | 'damaged' | 'open' | 'earlier';

/** The roles that only a session or positive plan proof can mark unused. */
export type SessionRole = 'architect' | 'implementer' | 'advisor' | 'helper';

export type Payment = 'api' | 'subscription';

/** What does the work in a role: a model at an effort, both as recorded. */
export interface Setup {
  readonly model: string;
  /** `null` when the record names none. */
  readonly effort: string | null;
}

/** What one setup did for an outcome in one role. */
export interface Work {
  readonly role: Role;
  /** The role's key in the configuration, where a record of the run holds it. */
  readonly name: string | null;
  /** Who called an advisor or a helper. */
  readonly caller: 'architect' | 'implementer' | null;
  /** `null`: a review counted, and no record says which model gave it. */
  readonly model: string | null;
  readonly effort: string | null;
  readonly client: string | null;
  /** Jobs and sessions, and calls that belong to neither. */
  readonly runs: number | null;
  /** For how many of these runs a cost is known. */
  readonly priced: number;
  /** What its runs were paid by, and for how many of them that is recorded. */
  readonly paidBy: readonly Payment[];
  readonly billed: number;
  /** How many of its runs went on by subscription after the API refused. */
  readonly switched: number;
  /** `null`, both: a record shows the work and no usage of it. */
  readonly tokens: Tokens | null;
  readonly cost: Amount | null;
  /** The first start and the last end that are recorded for it. */
  readonly from: string | null;
  readonly to: string | null;
  /** The time its jobs took, and for how many of them it is recorded. A session has none here. */
  readonly seconds: number | null;
  readonly timed: number;
}

export interface Tokens {
  /** Everything read, with what came from a cache. */
  readonly input: number;
  readonly cached: number;
  readonly output: number;
  /** Usages that leave a count open, so the sums are a lower bound. */
  readonly open: number;
}

export interface Outcome {
  readonly id: string;
  readonly pullRequest: number | null;
  /** What the commits of its last landing call it. Absent where Git does not say. */
  readonly title?: string;
  /** The original subject remains searchable when the plan supplies the title. */
  readonly subject?: string;
  /** `refused`: it has not landed, and the tests or the gate stopped its last delivery. */
  readonly state: 'verified' | 'earlier' | 'proof_open' | 'not_verified' | 'refused' | 'open';
  readonly proof?: ReturnType<typeof proofDisplay>;
  /** What was green, where a stored merge decision shows it. */
  readonly level: 'tests' | 'tests + review' | 'no test' | null;
  /**
   * Whether the merge queue decided to land each commit of it. The gate decides so only with a green
   * test result for that commit, so the tests passed even where no run of them is recorded here.
   */
  readonly queued: boolean;
  /** Whether the judged head itself became the main line, so it went through no merge queue. */
  readonly direct: boolean;
  readonly reasons: readonly string[];
  /** When it landed, or `null` for work that is still open. */
  /** Original endpoint for sorting, filtering and attribution. */
  readonly landedAt: string | null;
  /** GitHub's time for the displayed landing and duration. */
  readonly confirmedAt?: string;
  readonly landingNote?: string;
  readonly estimatedLanding?: true;
  /** When its last delivery was refused, for a change that is in this state. */
  readonly refusedAt: string | null;
  readonly lastUsageAt: string | null;
  readonly cost: Amount;
  readonly work: readonly Work[];
  readonly absence: Readonly<
    Record<StoredRole, Absence> & { readonly worker?: Absence } & Partial<
        Record<SessionRole, 'unused'>
      >
  >;
  /**
   * Whether the store already held a verdict when it landed. Before that a review can have run and
   * left nothing, so the ones that are known may not be all.
   */
  readonly reviewsKept: boolean;
  /** Keys that the project did not have yet when the change landed, so they cannot have run. */
  readonly notYet: readonly string[];
  /** Roles by their keys that the last gate decision asked for and no run names. */
  readonly demanded: readonly (MatrixRole & { readonly name: string })[];
  /**
   * The sole implementer setup, or `several` when the work was shared. `unused`: the change holds only files
   * of the plan, and an architect wrote them. `null`: no implementer is recorded.
   */
  readonly implementer: Setup | 'several' | 'unused' | null;
  readonly startToLandedSeconds: number | null;
  /** Original elapsed time, including an unknown value, when the display uses GitHub. */
  readonly comparisonSeconds?: number | null;
  /** Closed spans of the phases that were recorded. Phases can lie inside one another. */
  readonly secondsByPhase: Readonly<Record<string, number>>;
  /** The working time of the sessions that planned the change, and of those that made it. */
  readonly sessionSeconds: Readonly<Partial<Record<'architect' | 'implementer', number>>>;
  /** Waiting time by its reason. */
  readonly secondsWaited: Readonly<Record<string, number>>;
  /** The first start and the last end of each phase and each reason to wait. */
  readonly spans: Readonly<Record<string, readonly [from: string, to: string]>>;
  /** Blockers and majors of all finished reviews. `null`: not known for each of them. */
  readonly findings: number | null;
  readonly complete: boolean;
  /** Its recorded work began before the project got Temrax, so earlier sessions can be left out. */
  readonly begunBefore: boolean;
  /** It landed, and nothing on this computer names the head of its branch. */
  readonly headless: boolean;
  /** Missing records by `dimension/reason`. */
  readonly missing: Readonly<Record<string, number>>;
  readonly evidence: Evidence;
}

export interface Evidence {
  readonly verification: readonly {
    readonly status: string;
    readonly complete: boolean;
    readonly gateValid: boolean | null;
    readonly run: string;
    readonly commit: string;
    readonly tree: string | null;
    readonly at: string | null;
  }[];
  readonly reviews: readonly {
    readonly role: string | null;
    readonly round: number | null;
    readonly status: string;
    readonly verdict: string | null;
    readonly findings: {
      readonly blocker: number;
      readonly major: number;
      readonly minor: number;
    } | null;
    readonly reviewer: Setup | null;
    readonly result: string;
    readonly at: string | null;
  }[];
  readonly gate: readonly {
    readonly decision: string;
    readonly reasons: readonly string[];
    readonly digest: string | null;
    readonly at: string | null;
  }[];
  readonly merges: readonly {
    readonly commit: string;
    readonly base: string | null;
    readonly tree: string;
    readonly at: string;
  }[];
}

export interface FailedLandedOutcome {
  readonly id: string;
  readonly pullRequest: number | null;
}

export interface CostModel {
  readonly outcomes: readonly Outcome[];
  /** Landed post-setup changes whose last matching pre-merge test run failed, until a later green landing. */
  readonly failedLanded?: readonly FailedLandedOutcome[];
  readonly proofsStarted?: boolean;
  /** Changes without a record before setup or, if unknown, before the first recorded landing. */
  readonly earlier: number;
  /** Without either date the excluded changes may have landed after setup. */
  readonly startKnown: boolean;
  /** Pull requests the gate let through that the local copy of the main line does not hold. */
  readonly unfetched: number;
  /** Commits pushed to the main branch without Temrax and without a pull request since the first recorded delivery. */
  readonly directCommits?: number;
  /** Said where nothing is Verified and the main line names results without a record here. */
  readonly unrecorded?: string;
  /** Sources whose Git read timed out during collection. */
  readonly timedOut?: readonly string[];
  /** Responses from sessions also marked in other projects that could not be assigned here (0 USD). */
  readonly undecidableSharedUsage?: number;
  /** A rolling period can split a UTC day, so only simultaneous calls share an amount. */
  readonly unbound: readonly {
    readonly at: string | null;
    readonly day: string | null;
    readonly cost: Amount;
    readonly unpricedModels: readonly string[];
  }[];
  /** Set where this call left out sessions that ended before the project got Temrax. */
  readonly setup: SetupDay | null;
  /**
   * Whether the main line got a commit without a pull request since that usage began. It can be a change
   * that somebody merged on GitHub, and Git holds nothing that says so.
   */
  readonly unnamed: boolean;
  /** What the project's configuration sets for the roles that Temrax starts itself. */
  readonly current: readonly (Setup & { readonly role: Role; readonly name: string })[];
  /** Every role of the project: what the clients have, then what its configuration names. */
  readonly matrix: readonly MatrixRole[];
  /** The landed changes of the process itself and the marks that someone set, the newest first. */
  readonly changes: readonly {
    readonly at: string;
    /** The name of a mark. `null`: a landed change of the named groups. */
    readonly mark: string | null;
    readonly groups: readonly string[];
  }[];
}

const ROLES: Readonly<Record<CostPart, Role>> = {
  worker: 'implementer',
  review: 'review',
  qa: 'qa',
  architect: 'architect',
  verification: 'other',
  gate: 'other',
};

const kindOf = (value: Valuation) =>
  value.status === 'gap'
    ? 'gap'
    : value.method === 'lower'
      ? 'lower'
      : value.basis === 'attempt'
        ? 'upper'
        : 'response';

/** Splits usages by the ends they leave open. Each group's sum is the product's own. */
export function amountOf(valuations: readonly Valuation[]): Amount {
  const groups = Object.groupBy(valuations, kindOf);
  const response = sumValuations(groups.response ?? []);
  const upper = sumValuations(groups.upper ?? []);
  const lower = sumValuations(groups.lower ?? []);
  const all = sumValuations(valuations);
  return {
    valued: all.valued,
    min: String((response.minNano ?? 0n) + (lower.minNano ?? 0n)),
    max: String((response.maxNano ?? 0n) + (upper.maxNano ?? 0n)),
    upper: upper.valued,
    lower: lower.valued,
    interval: response.method === 'interval',
    gaps: Object.fromEntries(Object.entries(all.gaps).filter(([, count]) => count > 0)),
  };
}

type Of<K extends ObserverEvent['kind']> = Extract<ObserverEvent, { kind: K }>;
const only = <K extends ObserverEvent['kind']>(events: readonly ObserverEvent[], kind: K) =>
  events.filter((event): event is Of<K> => event.kind === kind);

interface Usage {
  readonly event: Of<'usage'>;
  readonly setup: Setup;
  readonly role: Role;
  /** The role as a record or a window names it. */
  readonly name: string | null;
  readonly caller: Work['caller'];
  /** What the session of a call said it works as. */
  readonly says: string | null;
  /** The digest of the review or QA result that this call belongs to. */
  readonly result: string | null;
  readonly valuation: Valuation;
}

const keyOf = ({ model, effort }: Setup) => JSON.stringify([model, effort]);
const amountOfAll = (usages: readonly Usage[]) => amountOf(usages.map((usage) => usage.valuation));

function unboundCosts(usages: readonly Usage[]): CostModel['unbound'] {
  const calls = Map.groupBy(usages, ({ event }) => event.occurredAt);
  return [...calls].map(([at, group]) => {
    const models = new Set<string>();
    for (const { valuation, setup } of group)
      if (valuation.status === 'gap' && valuation.reason === 'model_not_in_catalog')
        models.add(setup.model);
    return {
      at,
      day: at?.slice(0, 10) ?? null,
      cost: amountOfAll(group),
      unpricedModels: [...models],
    };
  });
}

function tokensOf(usages: readonly Usage[]): Tokens {
  const counts = usages.map(({ event }) => event.payload.tokens);
  const sum = (key: 'input' | 'cachedInput' | 'output') =>
    counts.reduce((total, tokens) => total + (tokens[key] ?? 0), 0);
  return {
    input: sum('input'),
    cached: sum('cachedInput'),
    output: sum('output'),
    open: counts.filter((tokens) => tokens.input === null || tokens.output === null).length,
  };
}

/** What the stored record of a job says about it: its configured role and the setup it used. */
interface Job {
  readonly role: Role;
  readonly name: string | null;
  readonly setup: Setup | null;
}

function jobsOf(events: readonly ObserverEvent[]): ReadonlyMap<string, Job> {
  const byResult = Map.groupBy(only(events, 'review_outcome'), (event) => event.payload.result);
  return new Map(
    [...byResult].map(([result, records]) => {
      const { operation } = records[0]!.payload;
      const profile = records
        .flatMap((event) => (event.schemaVersion === 2 ? [event.payload.profile] : []))
        .find((item) => item !== null);
      return [
        result,
        {
          role: operation === 'review' || operation === 'qa' ? operation : 'other',
          name: records.find((event) => event.context.role)?.context.role ?? null,
          setup: profile ? { model: profile.model, effort: profile.effort } : null,
        },
      ];
    }),
  );
}

type Times = Pick<Work, 'from' | 'to' | 'seconds' | 'timed'>;
const earliest = (times: readonly string[]) =>
  times.reduce<string | null>(
    (first, at) => (first === null || Date.parse(at) < Date.parse(first) ? at : first),
    null,
  );

/** The time that each job took, by the digest of its result. */
function jobTimes(events: readonly ObserverEvent[]) {
  const jobs = only(events, 'time_span').filter(
    ({ payload: { phase }, context }) =>
      context.run && (phase === 'review' || phase === 'qa' || phase === 'image'),
  );
  return Map.groupBy(closedSpans(jobs).closed, ({ start }) => start.context.run!);
}

function timesOf(
  results: readonly string[],
  usages: readonly Usage[],
  timed: ReturnType<typeof jobTimes>,
): Times {
  const spans = results.flatMap((result) => timed.get(result) ?? []);
  const calls = usages.flatMap(({ event }) => event.occurredAt ?? []);
  return {
    from: earliest([...calls, ...spans.map(({ start }) => start.occurredAt!)]),
    to: latest([...calls, ...spans.map(({ end }) => end)]),
    seconds: spans.length === 0 ? null : spans.reduce((sum, { seconds }) => sum + seconds, 0),
    timed: results.filter((result) => timed.has(result)).length,
  };
}

const UNPAID = { priced: 0, paidBy: [], billed: 0, switched: 0 };
/**
 * Everything that is recorded about who worked: the usages by role, setup and client. A job that left
 * a record and no usage joins the jobs of the same setup, or stands alone. `paid` holds the results
 * that a usage belongs to, `switched` those that changed what pays.
 */
function workOf(
  usages: readonly Usage[],
  jobs: ReadonlyMap<string, Job>,
  paid: ReadonlySet<string>,
  switched: ReadonlySet<string>,
  timed: ReturnType<typeof jobTimes>,
): readonly Work[] {
  const runOf = ({ result, event: { context, eventId } }: Usage) =>
    result ?? context.session ?? context.run ?? eventId;
  const measured = Map.groupBy(usages, (usage) =>
    JSON.stringify([
      ...[usage.role, usage.name, usage.caller],
      keyOf(usage.setup),
      usage.event.context.client ?? null,
    ]),
  );
  const unmeasured = Map.groupBy(
    [...jobs].filter(([result]) => !paid.has(result)),
    ([, { role, name, setup }]) => JSON.stringify([role, name, setup]),
  );
  return [
    ...[...measured.values()].map((group): Work => {
      const [first] = group as [Usage];
      const { role, name, caller } = first;
      const paidResults = new Set(group.flatMap(({ result }) => result ?? []));
      const same = JSON.stringify([role, name, first.setup]);
      const unpaid = paidResults.size === 0 ? [] : (unmeasured.get(same) ?? []);
      if (unpaid.length > 0) unmeasured.delete(same);
      const priced = group.filter(({ valuation }) => valuation.status !== 'gap');
      const billed = group.filter(({ event }) => event.payload.billing !== null);
      const paidBy = new Set(billed.map(({ event }) => event.payload.billing!));
      const tokens = tokensOf(group);
      return {
        ...{ role, name, caller, ...first.setup },
        client: first.event.context.client ?? null,
        runs: new Set(group.map(runOf)).size + unpaid.length,
        priced: new Set(priced.map(runOf)).size,
        paidBy: [...paidBy].toSorted(),
        billed: new Set(billed.map(runOf)).size,
        switched: [...paidResults].filter((result) => switched.has(result)).length,
        tokens: { ...tokens, open: tokens.open + unpaid.length },
        cost: amountOfAll(group),
        ...timesOf([...paidResults, ...unpaid.map(([result]) => result)], group, timed),
      };
    }),
    ...[...unmeasured.values()].map((group): Work => {
      const [, { role, name, setup }] = group[0]!;
      const results = group.map(([result]) => result);
      return {
        ...{ role, name, caller: null, model: setup?.model ?? null, effort: setup?.effort ?? null },
        ...{ client: null, runs: group.length, tokens: null, cost: null, ...UNPAID },
        ...timesOf(results, [], timed),
      };
    }),
  ];
}

function implementerOf(usages: readonly Usage[], nothingToBuild: boolean): Outcome['implementer'] {
  const setups = new Map<string, Setup>();
  for (const { role, setup } of usages) {
    if (role === 'implementer') setups.set(keyOf(setup), setup);
  }
  if (setups.size > 1) return 'several';
  return setups.values().next().value ?? (nothingToBuild ? 'unused' : null);
}

/**
 * What each key of the configuration does, as `review run`, `qa` and `route` use it. A key that a
 * recorded run used for something else goes by that.
 */
function dutiesOf(config: EffectiveConfig, jobs: ReadonlyMap<string, Job>) {
  const works = workSettings(config).roles;
  const plans = (fromVersion8(config) ? (config.qa?.required ?? []) : []).map((item) => item.role);
  const others = [...jobs.values()].flatMap(({ role, name }) => (role === 'other' ? [name] : []));
  const dutyOf = (name: string): Recorded => {
    if (works.includes(name)) return 'implementer';
    if (plans.includes(name)) return 'qa';
    if (name === 'image-checker') return 'other';
    return others.includes(name) ? 'other' : 'review';
  };
  const names = [
    ...config.router.assignments.map((item) => item.role),
    ...[...works, ...plans, ...reviewSettings(config).required.map((item) => item.role)],
  ];
  return { dutyOf, keys: [...new Set(names)].map((name) => ({ role: dutyOf(name), name })) };
}
type Duties = ReturnType<typeof dutiesOf>;
const RAN_BY_TEMRAX = [
  { role: 'implementer', key: 'worker' },
  { role: 'qa', key: 'qa' },
  { role: 'review', key: 'review' },
] as const;
/**
 * What the project's own configuration rules out for a change: the keys and the kinds of roles that
 * stood in it at none of the landings. `null` when it is not known for each of them.
 */
function ruledOut(
  landed: JournalView['deliveries'][number]['merges'],
  history: ConfigHistory,
  duties: Duties,
) {
  const then = landed.map((merge) => history.get(baseOf(merge) ?? ''));
  if (then.length === 0 || then.includes(undefined)) return null;
  const had = then.flatMap((config) => dutiesOf(config!, new Map()).keys);
  return {
    kinds: RAN_BY_TEMRAX.filter(({ role }) => !had.some((key) => key.role === role)).map(
      ({ key }) => key,
    ),
    keys: duties.keys
      .map(({ name }) => name)
      .filter((name) => !had.some((key) => key.name === name)),
  };
}
/** What stood on the main line when a change landed on it. */
export const baseOf = ({ base, decision }: JournalView['deliveries'][number]['merges'][number]) =>
  decision?.base ?? base ?? null;

/** The roles that every client has. Nothing of the project names them. */
const CLIENT_ROLES = ['architect', 'implementer', 'advisor', 'helper'] as const;

/** The first profile of a list is the one its role runs. A session's model is chosen in the client. */
function currentOf({ config }: JournalView, { dutyOf }: Duties): CostModel['current'] {
  const lists = [...config.router.assignments, ...writtenByEntries(config)];
  return lists.flatMap(({ role: name, profiles }) => {
    const profile = config.models.find((item) => item.id === profiles[0]);
    const role = dutyOf(name);
    if (role === 'implementer' || !profile) return [];
    return [{ role, name, model: profile.model, effort: profile.effort }];
  });
}

const latest = (times: readonly (string | null)[]) =>
  times
    .filter((at) => at !== null)
    .reduce<string | null>(
      (last, at) => (last === null || Date.parse(at) > Date.parse(last) ? at : last),
      null,
    );
const byTime = <T extends { readonly at: string | null }>(items: readonly T[]) =>
  items.toSorted((a, b) => Date.parse(a.at ?? '') - Date.parse(b.at ?? '') || 0);

// The router and the review store each record the same review under the digest of its result.
function reviewsOf(
  events: readonly ObserverEvent[],
  reviewers: ReadonlyMap<string, Setup>,
  timed: ReturnType<typeof jobTimes>,
): Evidence['reviews'] {
  const byResult = Map.groupBy(
    only(events, 'review_outcome').filter((event) => event.payload.operation === 'review'),
    (event) => event.payload.result,
  );
  return byTime(
    [...byResult].map(([result, records]) => {
      const stored = records.flatMap((event) => (event.schemaVersion === 2 ? [event.payload] : []));
      const profile = stored.find((payload) => payload.profile)?.profile;
      const { status, verdict, findings } = records[0]!.payload;
      return {
        role: records.find((event) => event.context.role)?.context.role ?? null,
        round: stored.find((payload) => payload.round !== null)?.round ?? null,
        status,
        verdict,
        findings:
          findings === null
            ? null
            : { blocker: findings.blocker, major: findings.major, minor: findings.minor },
        reviewer: profile
          ? { model: profile.model, effort: profile.effort }
          : (reviewers.get(result) ?? null),
        result,
        at: latest([
          ...records.map((event) => event.occurredAt),
          ...(timed.get(result) ?? []).map(({ end }) => end),
        ]),
      };
    }),
  );
}

/**
 * The gate's decisions on a change in their order. A record holds no time, but the store of this
 * computer knows when it took each one. What landed was let through, so on a verified change a
 * decision to merge stands last.
 */
function decisionsOf(
  events: readonly ObserverEvent[],
  verified: boolean,
  times: ReadonlyMap<string, string | null>,
) {
  const timed = only(events, 'gate_decision').map((event) => ({
    ...{ event, at: event.occurredAt ?? times.get(event.payload.digest) ?? null },
    passed: verified && /^(?:would-)?merge$/u.test(event.payload.decision),
  }));
  return byTime(timed).toSorted((a, b) => Number(a.passed) - Number(b.passed));
}

/**
 * Every decision on a change. The journal holds those on the landed head, and the store of this
 * computer the ones on earlier heads of the same pull request as well.
 */
function allDecisions(
  landing: Evidence['gate'],
  landed: readonly { readonly pullRequest: number | null }[],
  stored: ReadonlyMap<number, JournalView['decisions']>,
): Evidence['gate'] {
  const known = new Set(landing.map(({ digest }) => digest));
  const numbers = new Set(landed.flatMap(({ pullRequest }) => pullRequest ?? []));
  const earlier = [...numbers]
    .flatMap((number) => stored.get(number) ?? [])
    .flatMap(({ said, digest, decidedAt }) =>
      said && !known.has(digest) ? [{ ...said, digest, at: decidedAt }] : [],
    );
  const last = landing.at(-1);
  return byTime([...earlier, ...landing]).toSorted(
    (a, b) => Number(a === last) - Number(b === last),
  );
}

// Without collected governance records, the decision store of this computer shows what let it land.
function gateOf(
  events: readonly ObserverEvent[],
  collected: ReturnType<typeof decisionsOf>,
  landed: JournalView['deliveries'][number]['merges'],
  decisionsByHeadVerify: ReadonlyMap<string, JournalView['decisions'][number]>,
): Evidence['gate'] {
  if (collected.length === 0)
    return landed.flatMap<Evidence['gate'][number]>(
      ({ decision, pullRequest, commit, decisionAt, mergedAt }) => {
        if (decision === undefined) return [];
        // Direct pushes carry the matched decision on the landing itself, outside the pull request store.
        if (pullRequest === null)
          return decision.head === commit && decision.verify !== null
            ? [{ decision: 'merge', reasons: [], digest: null, at: decisionAt ?? mergedAt }]
            : [];
        const stored = decisionsByHeadVerify.get(`${decision.head}\0${decision.verify ?? ''}`);
        if (!stored) return [];
        return [{ decision: 'merge', reasons: [], digest: stored.digest, at: stored.decidedAt }];
      },
    );
  const reasons = Map.groupBy(only(events, 'gate_reason'), (event) => event.payload.decisionId);
  return collected.map(({ event, at }) => ({
    decision: event.payload.decision,
    reasons: (reasons.get(event.eventId) ?? [])
      .toSorted((a, b) => a.payload.position - b.payload.position)
      .map((reason) => reason.payload.code),
    digest: event.payload.digest,
    at,
  }));
}

const verificationOf = (events: readonly ObserverEvent[]): Evidence['verification'] =>
  byTime(
    only(events, 'verification_outcome').map(({ schemaVersion, occurredAt, payload }) => ({
      status: payload.status,
      complete: payload.complete,
      gateValid: payload.gateValid,
      run: payload.run,
      commit: payload.candidate,
      tree: schemaVersion === 2 ? payload.tree : null,
      at: occurredAt,
    })),
  );

/** Where each recorded phase or wait began and ended. The model's own work stands with its role. */
function spansOf(events: readonly ObserverEvent[]): Outcome['spans'] {
  const { closed } = closedSpans(only(events, 'time_span'));
  const groups = Map.groupBy(
    closed,
    ({ start: { payload } }) => payload.waitReason ?? payload.phase,
  );
  return Object.fromEntries(
    [...groups].map(([name, spans]) => [
      name,
      [
        earliest(spans.map(({ start }) => start.occurredAt!))!,
        latest(spans.map(({ end }) => end))!,
      ] as const,
    ]),
  );
}

/** What a session did within a day before the setup is read in any case. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** The first of the moments that are known. A call takes no list this long as its arguments. */
const firstMoment = (moments: readonly number[]) =>
  moments.reduce((first, moment) => (moment < first ? moment : first), Infinity);

const RECORDS = [
  { role: 'qa', operation: 'qa', store: 'role-result' },
  { role: 'review', operation: 'review', store: 'verdict' },
  { role: 'other', operation: 'role', store: 'role-result' },
] as const;
/**
 * What the absence of a record means for a change that landed at a moment. Records can only answer
 * once the store holds one, so from the landing of the first change on that has one. A role that
 * neither the project nor a record names was never there. `landings` holds the moments of the
 * landings by delivery, `routed` those with a routed worker.
 */
function absenceOf(
  runs: StoredRuns | null,
  landings: ReadonlyMap<string, number>,
  routed: readonly number[],
  { keys }: Duties,
) {
  const recorded = RECORDS.map(({ role, operation, store }) => ({
    role,
    moments: only(runs?.events ?? [], 'review_outcome').flatMap(({ payload, context }) =>
      payload.operation === operation ? (landings.get(context.delivery ?? '') ?? []) : [],
    ),
    doubt: runs === null ? 'unread' : runs.unread.has(store) ? 'damaged' : null,
  }));
  const hasWorkers = routed.length > 0 || keys.some((key) => key.role === 'implementer');
  const workers = hasWorkers ? [{ role: 'worker' as const, moments: routed, doubt: null }] : [];
  const kinds = [...recorded, ...workers].map(({ moments, ...kind }) => ({
    ...kind,
    known: moments.length > 0,
    since: moments.length > 0 ? firstMoment(moments) : -Infinity,
    never:
      moments.length === 0 &&
      !keys.some((key) => key.role === (kind.role === 'worker' ? 'implementer' : kind.role)),
  }));
  return (landed: number | null) => {
    const absence = kinds.map(({ role, doubt, since, never }) => {
      if (never) return [role, 'unused'];
      return [role, doubt ?? (landed === null ? 'open' : landed < since ? 'earlier' : 'unused')];
    });
    const { known, since, doubt } = kinds.find(({ role }) => role === 'review')!;
    return {
      absence: Object.fromEntries(absence) as Outcome['absence'],
      reviewsKept: known && doubt === null && landed !== null && landed >= since,
    };
  };
}

/** The roles that the last decision of the gate names as missing, unless a run could be theirs. */
function demandedOf(
  events: readonly ObserverEvent[],
  last: ObserverEvent | undefined,
  work: readonly Work[],
  { dutyOf }: Duties,
): Outcome['demanded'] {
  const names = only(events, 'gate_reason').flatMap(({ payload }) =>
    payload.decisionId === last?.eventId && payload.role !== null ? [payload.role] : [],
  );
  return [...new Set(names)]
    .map((name) => ({ role: dutyOf(name), name }))
    .filter(
      ({ role, name }) =>
        !work.some((entry) => entry.name === name || (entry.role === role && entry.name === null)),
    );
}

/** The first version of each session reader that tells an advisor and a helper apart. */
const TELLS_CALLED: Readonly<Record<string, number>> = {
  'claude-transcript': 3,
  'codex-rollout': 3,
  'antigravity-transcript': 3,
};
const sessionKey = ({ source, context }: ObserverEvent) =>
  context.session === undefined ? null : `${source.adapter}\n${context.session}`;
/** The sessions that such a reader read without leaving out an answer. */
function fullyRead(events: readonly ObserverEvent[]): ReadonlySet<string> {
  const read = new Set<string>();
  const partly = new Set<string>();
  for (const event of events) {
    const key = sessionKey(event);
    const since = TELLS_CALLED[event.source.adapter];
    if (key === null || since === undefined) continue;
    if (event.source.adapterVersion >= since) read.add(key);
    if (event.kind === 'gap' && event.payload.dimension === 'usage') partly.add(key);
  }
  return read.difference(partly);
}
/**
 * The roles that no session of a change called or took, where its sessions prove it. An advisor and
 * a helper are ruled out when every session was read by a reader that knows both. An architect is
 * ruled out when a session said what it works as and none said architect. A session that said
 * nothing goes as the author, which proves nothing.
 */
function ruledOutBySessions(
  usages: readonly Usage[],
  read: ReadonlySet<string>,
): Partial<Record<SessionRole, 'unused'>> {
  const own = usages.filter(({ event }) => event.context.client !== 'router');
  const complete = own.length > 0 && own.every(({ event }) => read.has(sessionKey(event) ?? ''));
  const named = own.some(({ says }) => says !== null && says !== 'author');
  const has = (role: Role) => own.some((usage) => usage.role === role);
  return {
    ...(named && !has('architect') && { architect: 'unused' }),
    ...(complete && !has('advisor') && { advisor: 'unused' }),
    ...(complete && !has('helper') && { helper: 'unused' }),
  };
}

/** Names of the journal that say what a role does and are no key of the project. */
const PLAIN_NAMES = new Set(['author', ...CLIENT_ROLES]);
/** Who made a call: the role, its key, and for an advisor or a helper of a session who called it. */
function whoOf(part: UsageMeasurement['part'], name: string | null) {
  const role = part ? ROLES[part] : 'other';
  const called = name === 'advisor' || name === 'helper';
  return {
    role: called ? name : role,
    says: called ? null : name,
    name: name !== null && PLAIN_NAMES.has(name) ? null : name,
    caller: called && (role === 'architect' || role === 'implementer') ? role : null,
  };
}

/**
 * What is missing for the API equivalent of a change. The page shows nothing else, so an unknown
 * amount paid is no gap here. `unpaid` holds the gaps that say only this. A missing time is none
 * either: it hides no usage, and the performance area says by itself which times are known.
 */
function missingOf({ coverage }: DeliveryAnalysis, unpaid: ReadonlySet<string>) {
  const missing = new Map(Object.entries(coverage.gapEvents));
  for (const [key, records] of Object.entries(coverage.sessionGapEvents))
    missing.set(key, (missing.get(key) ?? 0) + records);
  const key = 'cost/missing_cost';
  const ignored = coverage.gapEventIds.filter((id) => unpaid.has(id)).length;
  if (ignored > 0) missing.set(key, (missing.get(key) ?? 0) - ignored);
  return new Map([...missing].filter(([gap, records]) => records > 0 && !gap.startsWith('time/')));
}

function processOf(process: ProcessView | undefined) {
  return {
    ...(process?.landedAt && { confirmedAt: process.landedAt }),
    ...(process?.landingNote && { landingNote: process.landingNote }),
    startToLandedSeconds: process?.startToMergeSeconds ?? null,
    ...(process?.comparisonTimes && {
      comparisonSeconds: process.comparisonTimes.startToMergeSeconds,
    }),
    secondsByPhase: process?.secondsByPhase ?? {},
    secondsWaited: process?.waitSecondsByReason ?? {},
  };
}

/** Two sessions of one role can work at the same time, and then their time counts once. */
function sessionSecondsOf({ secondsByPhase, turnSecondsByRole }: DeliveryAnalysis) {
  const { architect, ...others } = turnSecondsByRole;
  const rest = Object.values(others);
  const made = architect === undefined ? secondsByPhase.turn : rest.reduce((a, b) => a + b, 0);
  return {
    ...(architect !== undefined && { architect }),
    ...(made !== undefined &&
      (architect === undefined || rest.length > 0) && { implementer: made }),
  };
}

/** Blockers and majors of all finished reviews, unless one of them is not known. */
function findingsOf(reviews: Evidence['reviews']): number | null {
  const counts = reviews.flatMap(({ status, findings }) =>
    status === 'finished' ? [findings && findings.blocker + findings.major] : [],
  );
  return counts.length === 0 || counts.includes(null)
    ? null
    : counts.reduce<number>((sum, count) => sum + count!, 0);
}

type LocalProof = OutcomeProof<DeliveryProof>;
type Criterion = DeliveryProof['criteria'][number];
const landingReasons = {
  other_base: cures.changedLandingBase,
  other_head: 'The merged commit is not the one Temrax checked.',
  head_unknown:
    'Temrax does not know which commit of the branch was merged. Run temrax observe with the number of the pull request.',
  no_record: 'No proof is stored on this computer for this landing.',
  records_unreadable: 'A stored proof could not be read. A newer Temrax may have written it.',
} as const;

function criterionAnswer(item: Criterion, record: DeliveryProof) {
  const answer =
    item.state === 'open'
      ? 'Open: ' +
        (proofReasons({ ...record, criteria: [item], review: null, unreadable: 0 })[0] ??
          item.reason)
      : item.state === 'dropped'
        ? 'Dropped: ' + item.reason
        : item.by === 'test'
          ? 'Proven by a test'
          : item.by === 'file'
            ? 'Proven by a line in ' + item.in
            : 'Proven by ' + item.id;
  return [
    answer,
    ...(item.named === 'after' ? ['named after the work began'] : []),
    ...(item.changed ? ['first ' + item.changed.expected] : []),
  ].join(' · ');
}
function checkedBy(
  record: DeliveryProof,
  events: readonly ObserverEvent[],
  usages: readonly Usage[],
  pullRequest: number | null,
) {
  const ran = record.criteria.some((item) => item.state === 'proven' && item.by === 'test');
  const tests = ran ? "Your project's tests ran on the delivered version. " : '';
  if (!record.review) return tests + 'The agent that built the change named the criteria.';
  if (!record.review.request) return tests.trim();
  const approval = only(events, 'review_outcome')
    .flatMap((event) => {
      if (event.schemaVersion !== 2) return [];
      const { profile, binding, verdict, operation } = event.payload;
      return operation === 'review' &&
        verdict === 'approve' &&
        profile &&
        binding?.head === record.subject.head &&
        binding.base === record.subject.base &&
        (pullRequest === null || binding.pullRequest === pullRequest)
        ? [profile]
        : [];
    })
    .at(-1);
  const same =
    approval &&
    usages.some(
      ({ role, event }) => role === 'implementer' && event.payload.provider === approval.provider,
    );
  const reviewer = approval
    ? approval.model + (same ? ', another model of the same vendor,' : '')
    : 'A second model';
  return tests + reviewer + ' compared the criteria with your request.';
}
function proofDisplay(
  proof: LocalProof,
  events: readonly ObserverEvent[],
  usages: readonly Usage[],
  pullRequest: number | null,
) {
  if (proof.state === 'earlier') return undefined;
  const { record } = proof;
  const criteria =
    record?.criteria.map((item) => [
      item.id,
      item.text ?? '—',
      item.expected ?? '—',
      criterionAnswer(item, record),
    ]) ?? [];
  const named = record !== null && record.criteria.some((item) => item.state !== 'dropped');
  const who = named ? checkedBy(record, events, usages, pullRequest) : '';
  if (proof.state === 'open') {
    const reason = proof.reason;
    const reasons =
      reason in landingReasons
        ? [landingReasons[reason as keyof typeof landingReasons]]
        : record
          ? proofReasons(record)
          : [];
    const none = record?.none;
    if (none) reasons.push('No result was named (' + none + ').');
    const count = named ? proofParts(record).count + ' proven' : record ? 'No result named' : null;
    return {
      summary: ['Checks passed, proof open', ...(count ? [count] : [])].join(' · '),
      who,
      criteria,
      reasons,
    };
  }
  const { count, checked, notes } = proofParts(proof.record);
  const checker = checked.charAt(0).toUpperCase() + checked.slice(1);
  const label = !proof.record.review
    ? checker
    : mixedProof(proof.record)
      ? 'Reviewed by a second model · ' + checked
      : checker + ' and a second model';
  const summary = ['Verified · ' + count + ' · ' + label, ...notes].join('; ');
  return { summary, who, criteria, reasons: [] };
}

const UNKNOWN_REVIEW: Work = {
  ...{ role: 'review', name: null, caller: null, model: null, effort: null, client: null },
  ...{
    ...UNPAID,
    runs: null,
    tokens: null,
    cost: null,
    from: null,
    to: null,
    seconds: null,
    timed: 0,
  },
};

const VERIFY_FAILURE = new Set([
  'verification_missing',
  'verification_order_unknown',
  'verification_not_green',
]);

interface LandingMerge {
  readonly pullRequest: number | null;
  readonly commit: string;
  readonly tree: string;
  readonly mergedAt: string;
}

/**
 * Positive evidence that the last matching verification run before a landing had failed tests
 * (`status === 'failed'`). Passing runs in observing mode, blocked runs, runs on another tree,
 * older superseded runs and post-merge runs all return `false`.
 */
export function failedBeforeMergeOf(
  outcome: Pick<Outcome, 'id' | 'pullRequest' | 'reasons' | 'landedAt' | 'evidence'>,
  merges?: readonly LandingMerge[],
): boolean {
  if (outcome.landedAt === null || !outcome.reasons.includes('verification_not_green'))
    return false;
  const mergedAt = Date.parse(outcome.landedAt);
  if (!Number.isFinite(mergedAt)) return false;
  const landed: readonly LandingMerge[] =
    merges ??
    outcome.evidence.merges.map((merge) => ({
      pullRequest: outcome.pullRequest,
      commit: merge.commit,
      tree: merge.tree,
      mergedAt: merge.at,
    }));
  let matching = outcome.evidence.verification;
  if (landed.some((merge) => String(merge.pullRequest) === outcome.id)) {
    if (landed.length !== 1) return false;
    const merge = landed[0]!;
    matching = matching.filter((run) =>
      run.tree === null ? run.commit === merge.commit : run.tree === merge.tree,
    );
  }
  const beforeMerge = matching.filter((run) => {
    if (run.at === null) return false;
    const at = Date.parse(run.at);
    return Number.isFinite(at) && at <= mergedAt;
  });
  if (beforeMerge.length === 0) return false;
  const latestAt = Math.max(...beforeMerge.map((run) => Date.parse(run.at!)));
  const last = beforeMerge.filter((run) => Date.parse(run.at!) === latestAt);
  return last.every((run) => run.status === 'failed');
}

function landedTestsPassed(item: Outcome): boolean {
  if (item.landedAt === null || item.level === 'no test') return false;
  if (item.reasons.some((reason) => VERIFY_FAILURE.has(reason))) return false;
  return (
    item.state === 'verified' ||
    item.state === 'proof_open' ||
    item.state === 'earlier' ||
    item.queued ||
    item.evidence.verification.some(
      (run) => run.status === 'passed' && run.complete && run.gateValid === true,
    )
  );
}

/**
 * Single source for unresolved post-setup landings whose last matching pre-merge test run failed.
 * Pre-setup landings stay in history without raising a current alert; a strictly later landed
 * change with passing tests clears earlier failures. Newest first.
 */
export function unresolvedFailedLandings(
  items: readonly Outcome[],
  setUpAt: string | null = null,
  mergesByDelivery?: ReadonlyMap<string, readonly LandingMerge[]>,
): readonly FailedLandedOutcome[] {
  const parsedSetup = setUpAt === null ? -Infinity : Date.parse(setUpAt);
  const setupMs = Number.isFinite(parsedSetup) ? parsedSetup : -Infinity;
  let latestGreen = -Infinity;
  for (const item of items) {
    if (!landedTestsPassed(item)) continue;
    const at = Date.parse(item.landedAt!);
    if (Number.isFinite(at) && at > latestGreen) latestGreen = at;
  }
  return items
    .filter((item) => {
      if (!failedBeforeMergeOf(item, mergesByDelivery?.get(item.id))) return false;
      const at = Date.parse(item.landedAt!);
      if (Number.isFinite(at) && at < setupMs) return false;
      return !Number.isFinite(at) || at >= latestGreen;
    })
    .sort((a, b) => {
      const ta = Date.parse(a.landedAt!);
      const tb = Date.parse(b.landedAt!);
      if (Number.isFinite(ta) && Number.isFinite(tb) && tb !== ta) return tb - ta;
      return b.id.localeCompare(a.id);
    })
    .map(({ id, pullRequest }) => ({ id, pullRequest }));
}

/**
 * `history` holds the configuration at the base of each landing, where it is known, `plans` the
 * deliveries that hold only files of the plan, and `titles` the titles by landing commit.
 */
export function costModel(
  view: JournalView,
  history: ConfigHistory = new Map(),
  plans: ReadonlySet<string> = new Set(),
  titles: PageTitles = new Map(),
): CostModel {
  const { events } = analysisEvents(view.lines, undefined, undefined, view.readEntry);
  const cutoff = view.leftOut ? view.setup : undefined;
  const bound = new Map<string, Usage[]>();
  const unbound: Usage[] = [];
  const stored = view.runs?.events ?? [];
  const jobs = jobsOf([...events, ...stored]);
  // A review can start on one model and end on another. The last call gave the verdict.
  const reviewers = new Map<string, Setup>();
  for (const event of only(events, 'usage')) {
    const measured = view.measurements.get(event.eventId);
    if (measured === undefined) continue;
    const result = measured.result ?? null;
    const { model } = event.payload;
    // An older result names no effort. The stored record of the same job does.
    const named = jobs.get(result ?? '')?.setup;
    const effort =
      (event.schemaVersion === 2 ? event.payload.effort : null) ??
      (named?.model === model ? named.effort : null);
    const setup = { model, effort };
    if (result) reviewers.set(result, setup);
    if (measured.valuation === 'superseded') continue;
    const name = jobs.get(result ?? '')?.name ?? measured.role ?? event.context.role ?? null;
    const usage: Usage = {
      ...{ event, setup, result, valuation: measured.valuation },
      ...whoOf(measured.part, name),
    };
    if (measured.delivery === undefined) unbound.push(usage);
    else {
      let own = bound.get(measured.delivery);
      if (own === undefined) bound.set(measured.delivery, (own = []));
      own.push(usage);
    }
  }
  const unpaid = new Set(
    [...view.measurements.values()].flatMap(({ unknownPayment }) => unknownPayment ?? []),
  );
  const paid = new Set(reviewers.keys());
  const evidence = Map.groupBy(events, (event) => event.context.delivery);
  const records = Map.groupBy(stored, (event) => event.context.delivery);
  const timed = jobTimes(events);
  const switched = new Set(
    only(events, 'router_step').flatMap(({ payload }) =>
      payload.step === 'billing_switch' && payload.result !== null ? [payload.result] : [],
    ),
  );
  const duties = dutiesOf(view.config, jobs);
  const read = fullyRead(events);
  const merges = new Map(view.deliveries.map((item) => [item.delivery, item.merges]));
  const queued = new Set(
    withQueueDecisions(view.deliveries, events)
      .filter(
        ({ merges: own }) =>
          own.length > 0 && own.every(({ decision }) => decision?.verify === null),
      )
      .map((item) => item.delivery),
  );
  const landings = new Map(
    view.deliveries.flatMap(({ delivery, merges: own }) =>
      own.length === 0
        ? []
        : [[delivery, Math.max(...own.map((merge) => Date.parse(merge.mergedAt)))] as const],
    ),
  );
  const routed = [...bound].flatMap(([delivery, usages]) =>
    usages.some((usage) => usage.role === 'implementer' && usage.event.context.client === 'router')
      ? (landings.get(delivery) ?? [])
      : [],
  );
  const hasWorkers = routed.length > 0 || duties.keys.some((key) => key.role === 'implementer');
  const recordsAt = absenceOf(view.runs, landings, routed, duties);
  const decisionTimes = new Map(view.decisions.map((item) => [item.digest, item.decidedAt]));
  const decisionsByHeadVerify = new Map<string, JournalView['decisions'][number]>();
  const decisionsByPull = Map.groupBy(view.decisions, ({ pullRequest }) => pullRequest);
  for (const item of view.decisions) {
    if (item.merge === null) continue;
    const key = `${item.head}\0${item.merge.verify}`;
    if (!decisionsByHeadVerify.has(key)) decisionsByHeadVerify.set(key, item);
  }
  const views = new Map(view.report.deliveries.map((item) => [item.delivery, item]));
  const refusals = new Map(view.refused.map((item) => [String(item.pullRequest), item]));
  // Unattributed attribution gaps mean a session's work could not be tied to any delivery; a plan
  // landing at or after such work cannot claim a complete cost.
  const untiedAttributionGaps = only(events, 'gap').filter(
    (event) =>
      event.context.delivery === undefined &&
      event.payload.dimension === 'attribution' &&
      event.payload.reason === 'missing_source' &&
      event.payload.records > 0,
  );
  const proofs = deliveryProofs(view);
  const outcomes = view.analysis.deliveries.map((item): Outcome => {
    const id = item.delivery;
    const own = evidence.get(id) ?? [];
    const usages = bound.get(id) ?? [];
    const landed = merges.get(id) ?? [];
    const { checked, reasons } = item.judgement;
    const proof = proofs.get(id);
    // Unchecked landings have no outcome proof. Keep the explanation without upgrading the result.
    const moved =
      !checked &&
      landed.some(({ commit }) => {
        const landing = view.landingProofs.get(commit);
        return landing?.state === 'open' && landing.reason === 'other_base';
      });
    const level = proof?.state === 'verified' ? proof.check : item.judgement.level;
    const known = [...own, ...(records.get(id) ?? [])];
    const reviews = reviewsOf(known, reviewers, timed);
    const recorded = workOf(usages, jobsOf(known), paid, switched, timed);
    // The gate counted a review that left no record here.
    const work =
      level === 'tests + review' && !recorded.some((entry) => entry.role === 'review')
        ? [...recorded, UNKNOWN_REVIEW]
        : recorded;
    const refusal = landed.length === 0 ? refusals.get(id) : undefined;
    const pullRequest = landed.at(-1)?.pullRequest ?? refusal?.pullRequest ?? null;
    const cost = amountOfAll(usages);
    const out = ruledOut(landed, history, duties);
    const { absence, reviewsKept } = recordsAt(landings.get(id) ?? null);
    const missing = missingOf(item, unpaid);
    const landedAt = latest(landed.map((merge) => merge.mergedAt));
    if (plans.has(id) && untiedAttributionGaps.length > 0) {
      const landedMs = landedAt === null ? Number.POSITIVE_INFINITY : Date.parse(landedAt);
      const untied = untiedAttributionGaps
        .filter((gap) => gap.occurredAt === null || Date.parse(gap.occurredAt) <= landedMs)
        .reduce((sum, gap) => sum + gap.payload.records, 0);
      if (untied > 0) {
        missing.set(
          'attribution/missing_source',
          (missing.get('attribution/missing_source') ?? 0) + untied,
        );
      }
    }
    // Work that was left out may have been the implementer's, whatever the files say.
    const leftOut = missing.has('attribution/missing_source');
    const implementer = implementerOf(usages, plans.has(id) && !leftOut);
    const judged = decisionsOf(own, checked, decisionTimes);
    const commit = landed.at(-1)?.commit ?? '';
    const title = titles.get(commit);
    const subject = titles.subjects?.get(commit);
    return {
      id,
      pullRequest,
      ...(title === undefined ? {} : { title }),
      ...(subject === undefined || subject === title ? {} : { subject }),
      ...(proof ? { proof: proofDisplay(proof, known, usages, pullRequest) } : {}),
      ...(moved
        ? {
            proof: {
              summary: 'Not verified',
              who: '',
              criteria: [],
              reasons: [cures.changedLandingBase],
            },
          }
        : {}),
      state: proof
        ? proof.state === 'open'
          ? 'proof_open'
          : proof.state
        : landed.length > 0
          ? 'not_verified'
          : refusal
            ? 'refused'
            : 'open',
      level: level ?? null,
      queued: checked && queued.has(id),
      direct:
        landed.length > 0 && landed.every(({ commit, decision }) => decision?.head === commit),
      reasons: [...(refusal?.reasons ?? reasons)],
      landedAt,
      ...(landed.some((merge) => merge.estimated) ? { estimatedLanding: true as const } : {}),
      refusedAt: refusal?.at ?? null,
      lastUsageAt: latest(usages.map((usage) => usage.event.occurredAt)),
      cost,
      work,
      absence: {
        ...absence,
        ...ruledOutBySessions(usages, read),
        ...(implementer === 'unused' && { implementer: 'unused' as const }),
        ...Object.fromEntries(
          (out?.kinds ?? [])
            .filter((role) => role !== 'worker' || hasWorkers)
            .map((role) => [role, 'unused']),
        ),
      },
      reviewsKept,
      notYet: out?.keys ?? [],
      demanded: demandedOf(own, judged.at(-1)?.event, work, duties),
      implementer,
      ...processOf(views.get(id)?.process),
      sessionSeconds: sessionSecondsOf(item),
      findings: findingsOf(reviews),
      spans: spansOf(own),
      // Someone wrote every change. Without a usage of the implementer its cost is partly unknown.
      complete:
        (item.coverage.complete ||
          (Object.values(item.coverage.sources).every(Boolean) &&
            missing.size + Object.keys(cost.gaps).length === 0)) &&
        implementer !== null &&
        work.every((entry) => entry.cost !== null),
      begunBefore:
        cutoff !== undefined &&
        firstMoment(usages.map((usage) => Date.parse(usage.event.occurredAt ?? ''))) <
          Date.parse(cutoff.setUpAt) - DAY_MS &&
        !(
          Date.parse(latest(landed.map((merge) => merge.mergedAt)) ?? '') <
          Date.parse(cutoff.setUpAt)
        ),
      headless: landed.some(
        (merge) => merge.pullRequest !== null && view.headless.has(merge.pullRequest),
      ),
      missing: Object.fromEntries(missing),
      evidence: {
        verification: verificationOf(own),
        reviews,
        gate: allDecisions(
          gateOf(own, judged, landed, decisionsByHeadVerify),
          refusal ? [refusal] : landed,
          decisionsByPull,
        ),
        merges: landed.map((merge) => ({
          commit: merge.commit,
          base: merge.base ?? null,
          tree: merge.tree,
          at: merge.mergedAt,
        })),
      },
    };
  });
  // A project had a history before Temrax. Those changes say nothing about its work with Temrax.
  const recorded = outcomes.filter(
    ({ state, cost, evidence: { verification, reviews, gate } }) =>
      state !== 'not_verified' ||
      cost.valued + Object.keys(cost.gaps).length > 0 ||
      verification.length + reviews.length + gate.length > 0,
  );
  const recordedSet = new Set(recorded);
  const first = view.setup
    ? Date.parse(view.setup.setUpAt)
    : firstMoment(recorded.map((item) => Date.parse(item.landedAt ?? '')));
  const counted = outcomes.filter(
    (item) => recordedSet.has(item) || Date.parse(item.landedAt ?? '') >= first,
  );
  const begun = firstMoment(unbound.map(({ event }) => Date.parse(event.occurredAt ?? '')));
  const undecidable = view.analysis.undecidableSharedUsage ?? 0;
  return {
    outcomes: counted,
    failedLanded: unresolvedFailedLandings(counted, view.setup?.setUpAt ?? null, merges),
    proofsStarted: view.proofsSince !== null,
    earlier: outcomes.length - counted.length,
    startKnown: Number.isFinite(first),
    unfetched: view.unfetched,
    ...(view.directCommits ? { directCommits: view.directCommits } : {}),
    ...(view.unrecordedResults ? { unrecorded: unrecordedSentence } : {}),
    ...(view.timedOut?.length ? { timedOut: view.timedOut } : {}),
    ...(undecidable > 0 ? { undecidableSharedUsage: undecidable } : {}),
    unbound: unboundCosts(unbound),
    setup: cutoff ?? null,
    unnamed: view.unnamed.some((at) => Date.parse(at) >= begun),
    current: currentOf(view, duties),
    matrix: [...CLIENT_ROLES.map((role) => ({ role, name: null })), ...duties.keys],
    changes: view.report.processComparisons.windows
      .map(({ boundary }) => ({
        at: boundary.at,
        ...(boundary.kind === 'mark'
          ? { mark: boundary.name, groups: [] }
          : { mark: null, groups: boundary.groups }),
      }))
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at)),
  };
}
