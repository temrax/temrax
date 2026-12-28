// How the controller would have kept pace with a real queue. Every handover from one package to the
// next is played to the real policy with its recorded times. The answer is the earliest moment at
// which it would have submitted the successor, and the rules that held it until then. It reads a
// file and changes nothing.
import {
  hasExactly,
  isNumber,
  LINE,
  matches,
  readForm,
  type Checks,
  type Fields,
} from './handoff.ts';
import { decide } from './policy.ts';
import { observe } from './controller.ts';
import { handoffOf } from './pilot.ts';
import { settle, stage, type Stage } from './scenarios.ts';
import type { SimulatedPull } from './simulated.ts';

/** One package on its way through the real queue. Times are UTC, to the second. */
export interface Passage {
  readonly pullRequest: number;
  readonly head: string;
  readonly branch: string;
  /** Whether the controller had been given this package before it entered the queue. */
  readonly handedOver: boolean;
  /** When both admission checks had ended green at this head. The review is not visible here. */
  readonly readyAt: string;
  readonly queuedAt: string;
  /** The beginning of its merge group; null while it waits for one. */
  readonly startedAt: string | null;
  readonly commit: string | null;
  readonly endedAt: string | null;
  readonly end: 'landed' | 'dropped' | null;
  readonly auditedAt: string | null;
  readonly audit: 'green' | 'red' | null;
}

export interface Held {
  readonly reasons: readonly string[];
  readonly from: string;
  /** Null while nothing in the record ends it. */
  readonly to: string | null;
}

export interface Transition {
  readonly from: number;
  readonly to: number;
  readonly readyAt: string;
  readonly queuedAt: string;
  readonly startedAt: string | null;
  /** The earliest submission by the controller; null when the record holds none. */
  readonly earliestAt: string | null;
  /** Seconds between the real start and that submission; negative when it would have been earlier. */
  readonly laterBy: number | null;
  /** The rules in force after the real start. */
  readonly lateFor: readonly string[];
  /** Every rule that held the successor once it was ready. */
  readonly held: readonly Held[];
  /** Seconds that the successor was really tested while the audit of the one before still ran. */
  readonly overlap: number | null;
}

/** An entry that nobody handed over, and the reason with which it stops the controller. */
export interface ForeignEntry {
  readonly pullRequest: number;
  readonly branch: string;
  readonly queuedAt: string;
  readonly endedAt: string | null;
  readonly stops: string;
}

const COMMIT = matches(/^[0-9a-f]{40}$/u);
const TIME = matches(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/u);
const MOST_PASSAGES = 500;
const orNull = (check: (value: unknown) => boolean) => (value: unknown) =>
  value === null || check(value);
const oneOf =
  (...names: readonly (string | null)[]) =>
  (value: unknown) =>
    names.includes(value as string | null);

const PASSAGE: Checks = {
  pullRequest: isNumber,
  head: COMMIT,
  branch: matches(LINE),
  handedOver: (value) => typeof value === 'boolean',
  readyAt: TIME,
  queuedAt: TIME,
  startedAt: orNull(TIME),
  commit: orNull(COMMIT),
  endedAt: orNull(TIME),
  end: oneOf('landed', 'dropped', null),
  auditedAt: orNull(TIME),
  audit: oneOf('green', 'red', null),
};

function isPassage(value: unknown): value is Passage {
  if (!hasExactly(value, PASSAGE)) return false;
  const passage = value as Passage;
  const { readyAt, queuedAt, startedAt, commit, endedAt, end, auditedAt, audit } = passage;
  const times = [readyAt, queuedAt, startedAt, endedAt, auditedAt];
  const known = times.filter((time) => time !== null);
  return (
    times.lastIndexOf(known.at(-1)!) === known.length - 1 &&
    known.every((time, index) => index === 0 || known[index - 1]! <= time) &&
    (startedAt === null) === (commit === null) &&
    (endedAt === null) === (end === null) &&
    (auditedAt === null) === (audit === null) &&
    (audit === null || end === 'landed')
  );
}

/** Reads the record of a queue: the packages in the order in which their merge groups began. */
export function readTimeline(text: string): readonly Passage[] {
  const checks = {
    version: (value: unknown) => value === 1,
    passages: (value: unknown) =>
      Array.isArray(value) && value.length <= MOST_PASSAGES && value.every(isPassage),
  };
  return (readForm('timeline', text, () => checks) as Fields).passages as readonly Passage[];
}

const secondsBetween = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 1000;

function pullOf({ pullRequest, head, commit, end, audit }: Passage): SimulatedPull {
  return {
    pullRequest,
    head,
    group: commit ?? head,
    ...(end === 'dropped' ? { dropped: 'merge group red' } : {}),
    ...(audit ? { audit } : {}),
  };
}

/** What holds this package now, or null once it was submitted. */
function reasonsFor({ journal, world }: Stage, pullRequest: number): string[] | null {
  if (world.log.some((line) => line.startsWith(`enqueue ${pullRequest}-1 `))) return null;
  const reasons = decide(journal.state).flatMap((decision) => {
    const isAbout = decision.kind === 'hold' || decision.kind === 'wait';
    if (!isAbout || (decision.kind === 'wait' && decision.pullRequest !== pullRequest)) return [];
    return decision.missing.map(({ reason }) => reason);
  });
  return [...new Set(reasons)];
}

/** Plays one handover: the first package is in the queue, the second becomes ready at its time. */
function compareTwo(first: Passage, second: Passage): Transition {
  const next: SimulatedPull = { ...pullOf(second), ci: 'pending' };
  const pulls = [pullOf(first), next];
  const on = stage(
    pulls,
    pulls.map((pull) => handoffOf(pull, 'worker')),
  );
  settle(on);
  const moments: { readonly at: string; readonly happen: () => unknown }[] = [
    { at: second.readyAt, happen: () => delete next.ci },
    ...[first.endedAt, first.auditedAt]
      .filter((time) => time !== null)
      .map((time) => ({ at: time, happen: () => on.world.advance() })),
  ].toSorted((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));

  let earliestAt: string | null = null;
  const held: Held[] = [];
  for (const [index, { at, happen }] of moments.entries()) {
    happen();
    settle(on);
    const reasons = reasonsFor(on, second.pullRequest);
    if (reasons === null) {
      earliestAt = at;
      break;
    }
    const to = moments[index + 1]?.at ?? null;
    if (at >= second.readyAt && at !== to) held.push({ reasons, from: at, to });
  }

  const { startedAt } = second;
  const late = held.filter(({ to }) => startedAt === null || to === null || to > startedAt);
  return {
    from: first.pullRequest,
    to: second.pullRequest,
    readyAt: second.readyAt,
    queuedAt: second.queuedAt,
    startedAt,
    earliestAt,
    laterBy: startedAt && earliestAt ? secondsBetween(startedAt, earliestAt) : null,
    lateFor: [...new Set(late.flatMap(({ reasons }) => reasons))],
    held,
    overlap:
      startedAt && first.auditedAt ? Math.max(0, secondsBetween(startedAt, first.auditedAt)) : null,
  };
}

/** Lets the real policy meet the entry, so that the reason is its own. */
function foreignEntry(passage: Passage): ForeignEntry {
  const { pullRequest, branch, queuedAt, endedAt } = passage;
  const on = stage([pullOf(passage)], []);
  on.world.enterForeign(pullRequest);
  observe(on.journal, on.world.observer, on.world.now);
  const { stop } = on.journal.state.targets[0]!;
  return { pullRequest, branch, queuedAt, endedAt, stops: stop?.reason ?? 'nothing' };
}

export function compare(passages: readonly Passage[]) {
  const pairs = passages.slice(1).map((second, index) => [passages[index]!, second] as const);
  return {
    transitions: pairs
      .filter((pair) => pair.every(({ handedOver }) => handedOver))
      .map(([first, second]) => compareTwo(first, second)),
    foreign: passages.filter(({ handedOver }) => !handedOver).map(foreignEntry),
  };
}

const clock = (time: string | null) => time?.slice(11, 19) ?? 'open';

/** The comparison as Markdown, one line for each handover and one for each foreign entry. */
export function describeThroughput(passages: readonly Passage[]): string[] {
  const { transitions, foreign } = compare(passages);
  const known = transitions.filter(({ laterBy }) => laterBy !== null);
  const sum = known.reduce((total, { laterBy }) => total + laterBy!, 0);
  const against = ({ laterBy, lateFor }: Transition) =>
    [laterBy === null ? '' : `${laterBy < 0 ? '' : '+'}${laterBy} s`, lateFor.join(', ')]
      .filter(Boolean)
      .join(': ') || 'open';
  return [
    '| Handover | Ready | Entered | Started | Controller, earliest | Against the start | Tested beside the audit |',
    '| --- | --- | --- | --- | --- | --- | ---: |',
    ...transitions.map((one) => {
      const times = [one.readyAt, one.queuedAt, one.startedAt, one.earliestAt].map(clock);
      const beside = one.overlap === null ? 'open' : `${one.overlap} s`;
      const cells = [`#${one.from} → #${one.to}`, ...times, against(one), beside];
      return `| ${cells.join(' | ')} |`;
    }),
    '',
    `${transitions.length} transitions, ${known.length} with a known earliest time: ${sum} s later in sum`,
    '',
    `Foreign entries: ${foreign.length || 'none'}`,
    ...foreign.map(
      ({ pullRequest, branch, queuedAt, endedAt, stops }) =>
        `- #${pullRequest} from ${branch}, ${clock(queuedAt)} to ${clock(endedAt)}: the controller stops with ${stops}`,
    ),
  ];
}
