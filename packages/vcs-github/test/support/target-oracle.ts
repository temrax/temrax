/**
 * An independent oracle for the target branch of a delivery without a merge queue.
 *
 * Every answer here is derived from the section "The target branch" of `docs/design/vcs-github.md`
 * and from nothing else. This file must not import from the implementation it is compared with.
 */

export interface TargetScenario {
  /** For messages. */
  readonly label: string;
  /** The default branch before the event. */
  readonly name: string;
  /** The branch the pull request targets before the event. */
  readonly pullBase: string;
  /**
   * Whether `temrax deliver` bound `name` and handed it over. Never true for a name the rule does
   * not accept.
   */
  readonly given: boolean;
  /**
   * What happens once on GitHub. Each kind may happen at each moment: before the FIRST read,
   * between the FIRST and the LAST read, or between the LAST read and the WRITE.
   */
  readonly event: {
    readonly kind: 'renamed' | 'switched' | 'retargeted';
    readonly at: 'before-first' | 'before-last' | 'before-write';
    readonly to: string;
  } | null;
}

export interface TargetExpectation {
  /** `merged`, or the reason of the refusal. */
  readonly answer: 'merged' | 'wrong_target' | 'invalid_record' | 'update_unconfirmed';
  /** Which call answers it: the FIRST read, or the landing (LAST read, WRITE, read AFTER). */
  readonly at: 'read' | 'landing';
  /** The refs named by the writes that were sent, in order. */
  readonly writes: readonly string[];
}

type TargetEvent = NonNullable<TargetScenario['event']>;

/** What GitHub reports at one moment. */
interface Reported {
  readonly defaultBranch: string;
  readonly pullBase: string;
}

const ALLOWED = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-/';

/** Point 6: 1 to 255 allowed characters, no `/` at either end, no `//` and no `..`. */
export function acceptedName(name: string): boolean {
  if (name.length < 1 || name.length > 255) return false;
  let previous = '/';
  for (const character of name) {
    if (!ALLOWED.includes(character)) return false;
    // `previous` starts as a slash, so this also refuses a leading one.
    if (character === '/' && previous === '/') return false;
    if (character === '.' && previous === '.') return false;
    previous = character;
  }
  return previous !== '/';
}

function reportedBefore(scenario: TargetScenario): Reported {
  return { defaultBranch: scenario.name, pullBase: scenario.pullBase };
}

function reportedAfter(scenario: TargetScenario): Reported {
  const { event, name, pullBase } = scenario;
  if (event === null) return reportedBefore(scenario);
  switch (event.kind) {
    case 'renamed':
      // Only a pull request on the renamed branch follows it.
      return { defaultBranch: event.to, pullBase: pullBase === name ? event.to : pullBase };
    case 'switched':
      return { defaultBranch: event.to, pullBase };
    case 'retargeted':
      return { defaultBranch: name, pullBase: event.to };
  }
}

export function expectedTarget(scenario: TargetScenario): TargetExpectation {
  const before = reportedBefore(scenario);
  const after = reportedAfter(scenario);
  const first = scenario.event?.at === 'before-first' ? after : before;
  const last = scenario.event?.at === 'before-write' ? before : after;

  // Point 6: the FIRST read takes only accepted names, for the default branch and for the branch of
  // the pull request. This reason comes first, also when another name was bound before.
  if (!acceptedName(first.defaultBranch) || !acceptedName(first.pullBase)) {
    return { answer: 'invalid_record', at: 'read', writes: [] };
  }
  // Point 2: the name handed over is bound, or else the one the first read returns.
  const bound = scenario.given ? scenario.name : first.defaultBranch;
  // Point 3: every answer after the binding is compared with the bound name. The FIRST read does
  // not compare the branch of the pull request yet.
  if (first.defaultBranch !== bound) {
    return { answer: 'wrong_target', at: 'read', writes: [] };
  }
  // Point 6: until the write is sent this reason comes first. At the LAST read it is only about the
  // default branch.
  if (!acceptedName(last.defaultBranch)) {
    return { answer: 'invalid_record', at: 'landing', writes: [] };
  }
  // Point 3: the last read requires the bound name twice. Anything else is `wrong_target`.
  if (last.defaultBranch !== bound || last.pullBase !== bound) {
    return { answer: 'wrong_target', at: 'landing', writes: [] };
  }
  const writes = [`refs/heads/${bound}`];
  // Point 5: the read after the write reports another default branch, or a pull request that was
  // moved to another branch. The write is not repeated.
  if (after.defaultBranch !== bound || after.pullBase !== bound) {
    return { answer: 'update_unconfirmed', at: 'landing', writes };
  }
  return { answer: 'merged', at: 'landing', writes };
}

const LONGEST = 'b'.repeat(255);

/** The default branch, the second branch and a free name for a renaming. */
type Names = readonly [name: string, second: string, free: string];

const ACCEPTED_NAMES: readonly Names[] = [
  ['main', 'develop', 'trunk'],
  ['master', 'main', 'develop'],
  ['develop', 'master', 'main'],
  ['trunk', 'main', 'master'],
  ['release/2027', 'main', 'release/2028'],
  ['main', 'release/2027', 'release-2027'],
  // Only the case differs.
  ['main', 'Main', 'MAIN'],
  ['Main', 'main', 'mAIN'],
  ['release/2027', 'Release/2027', 'RELEASE/2027'],
  // One name is a prefix or a suffix of the other.
  ['main', 'main-2', 'mai'],
  ['main-2', 'main', 'main-20'],
  ['release/2027', 'release/20', 'release/2027/1'],
  ['release', 'main', 'release/2027'],
  ['release/2027', '2027', 'release'],
  // A name that looks like a full ref is still only a name.
  ['refs/heads/main', 'main', 'heads/main'],
  ['main', 'refs/heads/main', 'heads/main'],
  // The limits of point 6.
  [LONGEST, 'main', 'b'.repeat(254)],
  ['main', LONGEST, `${'b'.repeat(254)}c`],
  ['a', 'b', 'A'],
  ['v1.38_rc-1', 'v1.38_rc-2', 'v1.38_rc_1'],
];

const REFUSED_NAMES: readonly string[] = [
  '',
  'b'.repeat(256),
  'my branch',
  ' main',
  'main ',
  'main\n',
  'gr\u00f6\u00dfe',
  // A Cyrillic letter that looks like `a`, and the Kelvin sign that folds to `k`.
  'm\u0430in',
  'trun\u212a',
  'release//2027',
  'release..2027',
  '/main',
  'main/',
  '/',
  '..',
  'main@2',
  'feature#1',
  'release%2F2027',
  'release\\2027',
];

type Draft = Omit<TargetScenario, 'label'>;

function shown(name: string): string {
  if (name.length <= 60) return JSON.stringify(name);
  return `${JSON.stringify(`${name.slice(0, 4)}...${name.slice(-4)}`)} (${name.length} long)`;
}

function labelled(draft: Draft): TargetScenario {
  const { event, given, name, pullBase } = draft;
  const binding = given ? 'given' : 'not given';
  const happens = event === null ? 'no event' : `${event.kind} ${event.at} to ${shown(event.to)}`;
  const label = `default ${shown(name)} ${binding}, pull request on ${shown(pullBase)}, ${happens}`;
  return { label, name, pullBase, given, event };
}

/** Every kind of event at every moment, and no event. */
function eventsFor([name, second, free]: Names, pullBase: string): readonly Draft['event'][] {
  // With a pull request on the default branch, the second branch is not part of the scenario.
  const renamedTo = pullBase === name ? [second, free] : [free];
  const retargetedTo = pullBase === name ? second : name;
  const events: Draft['event'][] = [null];
  for (const at of ['before-first', 'before-last', 'before-write'] as const) {
    for (const to of renamedTo) events.push({ kind: 'renamed', at, to });
    events.push({ kind: 'switched', at, to: second });
    events.push({ kind: 'retargeted', at, to: retargetedTo });
  }
  return events;
}

function systematicDrafts(): readonly Draft[] {
  const all: Names[] = [...ACCEPTED_NAMES];
  for (const refused of REFUSED_NAMES) {
    all.push([refused, 'main', 'develop'], ['main', refused, 'develop']);
    all.push(['main', 'develop', refused]);
  }
  // From one name that is not accepted to another one.
  all.push(['main/', '/main', 'main//2'], ['my branch', 'main@2', '']);
  const drafts: Draft[] = [];
  for (const names of all) {
    const [name, second] = names;
    for (const pullBase of [name, second]) {
      for (const event of eventsFor(names, pullBase)) {
        drafts.push({ name, pullBase, given: false, event });
        if (acceptedName(name)) drafts.push({ name, pullBase, given: true, event });
      }
    }
  }
  return drafts;
}

/** Returns a whole number from 0 up to, but not including, the limit. */
type Draw = (limit: number) => number;

/** A linear congruential generator modulo 2^32. The high bits decide. */
function drawFrom(seed: number): Draw {
  let state = seed >>> 0;
  return (limit) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 0x1_0000_0000) * limit);
  };
}

function oneOf<T>(draw: Draw, values: readonly [T, ...T[]]): T {
  return values[draw(values.length)] ?? values[0];
}

/** A name of random characters. Most are allowed, so both kinds of names appear. */
function randomName(draw: Draw): string {
  const characters = draw(6) === 0 ? `${ALLOWED} @~\u00e9` : ALLOWED;
  let name = '';
  for (let left = 1 + draw(12); left > 0; left -= 1) {
    name += characters.charAt(draw(characters.length));
  }
  return name;
}

/** A name that a careless comparison takes for the given one. */
function nearName(draw: Draw, name: string): string {
  const cut = draw(name.length + 1);
  const flipped = name.charAt(cut);
  const other = flipped === flipped.toLowerCase() ? flipped.toUpperCase() : flipped.toLowerCase();
  return oneOf(draw, [
    `${name.slice(0, cut)}${other}${name.slice(cut + 1)}`,
    name.toUpperCase(),
    `${name}2`,
    `${name}/2`,
    `x/${name}`,
    `${name} `,
    name.slice(0, -1),
    name.slice(1),
  ]);
}

function drawnName(draw: Draw, near: string): string {
  const kind = draw(10);
  if (kind < 4) return oneOf(draw, ['main', 'master', 'develop', 'trunk', 'release/2027']);
  if (kind < 7) return nearName(draw, near);
  if (kind < 9) return randomName(draw);
  return REFUSED_NAMES[draw(REFUSED_NAMES.length)] ?? '';
}

function drawnEvent(draw: Draw, name: string, second: string, pullBase: string): Draft['event'] {
  if (draw(6) === 0) return null;
  const kind = oneOf<TargetEvent['kind']>(draw, [
    'renamed',
    'renamed',
    'switched',
    'switched',
    'retargeted',
  ]);
  const at = oneOf<TargetEvent['at']>(draw, ['before-first', 'before-last', 'before-write']);
  if (kind === 'retargeted') return { kind, at, to: pullBase === name ? second : name };
  return { kind, at, to: kind === 'switched' ? second : drawnName(draw, name) };
}

/** Null when the draw is no world of this oracle. */
function drawnDraft(draw: Draw): Draft | null {
  const name = drawnName(draw, 'main');
  const second = drawnName(draw, name);
  if (second === name) return null;
  const pullBase = draw(3) === 0 ? second : name;
  const event = drawnEvent(draw, name, second, pullBase);
  // A branch is renamed to a free name.
  if (event?.kind === 'renamed' && (event.to === name || event.to === second)) return null;
  return { name, pullBase, given: draw(2) === 0 && acceptedName(name), event };
}

const RANDOM_SCENARIOS = 400;

/** The same list on every call. No scenario appears twice. */
export function targetScenarios(): readonly TargetScenario[] {
  const scenarios = new Map<string, TargetScenario>();
  const add = (draft: Draft): void => {
    const scenario = labelled(draft);
    const { name, pullBase, given, event } = scenario;
    const key = JSON.stringify([name, pullBase, given, event?.kind, event?.at, event?.to]);
    if (!scenarios.has(key)) scenarios.set(key, scenario);
  };
  for (const draft of systematicDrafts()) add(draft);
  const wanted = scenarios.size + RANDOM_SCENARIOS;
  const draw = drawFrom(20270138);
  while (scenarios.size < wanted) {
    const draft = drawnDraft(draw);
    if (draft !== null) add(draft);
  }
  return [...scenarios.values()];
}
