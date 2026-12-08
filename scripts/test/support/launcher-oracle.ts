// The oracle of the launcher of the own gate for the counter-test, written from
// docs/design/vcs-github.md alone: "The launcher of the own gate", steps 1 to 6 and "Exit codes".
// It does not read the launcher.

export interface LaunchScenario {
  /** The tip of the base branch the platform names at the first read: a commit the records repository holds, one it does not hold, or none. */
  readonly tip: 'present' | 'not-in-records' | 'none';
  /** The launcher's own files against their copies at the base. */
  readonly ownFiles: 'equal' | 'launcher-differs' | 'shared-differs';
  /** The pin record at the base: a known pin, a pin whose tag this host and origin do not know, or a record without the pin form. */
  readonly pin: 'known' | 'unknown-tag' | 'malformed-record';
  /** The stage of the last `gate` record of the stage plan at the base; 'none': no gate record. */
  readonly stage: 'observing' | 'required' | 'none' | 'accepted';
  /** `mergeGovernance.gate.effectLevel` at the base. */
  readonly effect: 'observing' | 'required' | 'absent';
  /** The pull request at the read of step 4 (the first read is the same except for the tip when `tipMoves`). */
  readonly state: 'OPEN' | 'MERGED' | 'CLOSED';
  readonly baseBranch: 'main' | 'other';
  /** Whether the tip of the base branch at the read of step 4 differs from the base of step 1. */
  readonly tipMoves: boolean;
  readonly head: 'expected' | 'other';
  /** Whether the pull request has a merge queue entry at the read of step 4. */
  readonly queued: 'none' | 'queued';
  readonly account: 'clean' | 'hits-list';
  readonly draft: boolean;
  /** The admission `ci-gate` of the expected head; marking ready never fails here. */
  readonly admission: 'green' | 'red';
  /** What the pinned gate answers when it runs. */
  readonly gate: 'would-merge' | 'would-block' | 'fails' | 'cannot-start';
}
export interface LaunchExpectation {
  readonly exit: number;
  /** The refusal code of steps 1 to 3 (e.g. `pin_unknown`), else null. */
  readonly code: string | null;
  readonly gateRuns: boolean;
  readonly readyWritten: boolean;
  readonly enqueued: boolean;
}

// "Exit codes: 3 for a refusal of steps 1 to 3 ...; otherwise the submit's: 0 enqueued, or nothing
// to change ...; 1 the merging account's name hits the search list; 2 any other refusal of step 4"
const EXIT_SUBMITTED_OR_UNCHANGED = 0;
const EXIT_ACCOUNT_LISTED = 1;
const EXIT_SUBMIT_REFUSED = 2;
const EXIT_REFUSED_BEFORE_SUBMIT = 3;

/** "nothing to change (merged, or queued at the expected head; no gate runs)" */
const unchanged: LaunchExpectation = {
  exit: EXIT_SUBMITTED_OR_UNCHANGED,
  code: null,
  gateRuns: false,
  readyWritten: false,
  enqueued: false,
};

export function expectedLaunch(scenario: LaunchScenario): LaunchExpectation {
  const code = baseRefusal(scenario) ?? pinRefusal(scenario) ?? stageRefusal(scenario);
  // "3 for a refusal of steps 1 to 3, with nothing written and no gate run"
  if (code !== null) {
    return {
      exit: EXIT_REFUSED_BEFORE_SUBMIT,
      code,
      gateRuns: false,
      readyWritten: false,
      enqueued: false,
    };
  }
  return endBeforeReady(scenario) ?? expectedAfterReady(scenario);
}

/** Step 1; null: the base is known and the launcher's files are those of the base. */
function baseRefusal(scenario: LaunchScenario): string | null {
  // "the tip of the pull request's base branch as the platform names it (none: `base_unknown`)"
  if (scenario.tip === 'none') return 'base_unknown';
  // "and must be a commit of the records repository (`base_missing`)"
  if (scenario.tip === 'not-in-records') return 'base_missing';
  // "The launcher, `pinned-review.ts` and `checked-gh.ts` must equal their copies at the base"
  if (scenario.ownFiles !== 'equal') return 'launcher_not_from_base';
  return null;
}

/** Step 2: "Any failure exits 3 with `pin_unknown` and the check's code", the record's form included. */
function pinRefusal(scenario: LaunchScenario): string | null {
  return scenario.pin === 'known' ? null : 'pin_unknown';
}

/** Step 3: "The stage record is checked first ... Only then the effect level". */
function stageRefusal(scenario: LaunchScenario): string | null {
  return stagePlanRefusal(scenario.stage) ?? effectLevelRefusal(scenario.effect);
}

function stagePlanRefusal(stage: LaunchScenario['stage']): string | null {
  if (stage === 'observing') return null;
  // "a last `gate` record in `required` exits 3 with `gate_required_unsupported`"
  if (stage === 'required') return 'gate_required_unsupported';
  // "no record or another stage exits 3 with `gate_not_in_use`"
  return 'gate_not_in_use';
}

function effectLevelRefusal(effect: LaunchScenario['effect']): string | null {
  // "with an `observing` record, an effect level other than `observing`, `required` included, or
  // none exits 3 with `gate_not_observing`"
  return effect === 'observing' ? null : 'gate_not_observing';
}

/** Step 4 up to the draft, "in this order"; null: the submit goes on to the draft. */
function endBeforeReady(scenario: LaunchScenario): LaunchExpectation | null {
  // "a merged pull request ends with nothing changed"
  if (scenario.state === 'MERGED') return unchanged;
  // "one that is not open is refused"
  if (scenario.state !== 'OPEN') return submitRefused(false);
  // "a base branch other than `main` is refused"
  if (scenario.baseBranch !== 'main') return submitRefused(false);
  // "a tip of the base branch other than the base of step 1 is refused"
  if (scenario.tipMoves) return submitRefused(false);
  // "a head other than the expected head is refused"
  if (scenario.head !== 'expected') return submitRefused(false);
  // "a pull request in the queue (an entry, whose pull request is at the expected head as just
  // checked) ends with nothing changed, and one not in the queue goes on"
  if (scenario.queued === 'queued') return unchanged;
  // "a merging account whose name hits the search list is refused"
  if (scenario.account === 'hits-list') {
    return {
      exit: EXIT_ACCOUNT_LISTED,
      code: null,
      gateRuns: false,
      readyWritten: false,
      enqueued: false,
    };
  }
  return null;
}

/** Step 4 from the draft on, then steps 5 and 6. */
function expectedAfterReady(scenario: LaunchScenario): LaunchExpectation {
  // "a draft is marked ready"; marking ready never fails in these scenarios.
  const readyWritten = scenario.draft;
  // "the admission `ci-gate` of the expected head must be green within the wait, or the submit is refused"
  if (scenario.admission !== 'green') return submitRefused(readyWritten);
  // "an observing gate never blocks, so the enqueue follows whatever it answered, a gate that could
  // not start included": the gate's answer changes neither the enqueue nor the exit. Step 6: "an
  // answer that names a queue entry (its ID) confirms it"; here the enqueue always names one.
  return {
    exit: EXIT_SUBMITTED_OR_UNCHANGED,
    code: null,
    gateRuns: true,
    readyWritten,
    enqueued: true,
  };
}

/** "2 any other refusal of step 4, nothing enqueued and no gate run" */
function submitRefused(readyWritten: boolean): LaunchExpectation {
  return { exit: EXIT_SUBMIT_REFUSED, code: null, gateRuns: false, readyWritten, enqueued: false };
}

// Scenarios.

type Domains<T> = { readonly [K in keyof T]?: readonly T[K][] };
type Change<T> = (record: T) => T;

/** Every step passes: the gate runs and the expected head is enqueued. */
const passingLaunch: LaunchScenario = {
  tip: 'present',
  ownFiles: 'equal',
  pin: 'known',
  stage: 'observing',
  effect: 'observing',
  state: 'OPEN',
  baseBranch: 'main',
  tipMoves: false,
  head: 'expected',
  queued: 'none',
  account: 'clean',
  draft: false,
  admission: 'green',
  gate: 'would-merge',
};

/** The fields of steps 1 to 3. */
const beforeSubmitDomains: Domains<LaunchScenario> = {
  tip: ['present', 'not-in-records', 'none'],
  ownFiles: ['equal', 'launcher-differs', 'shared-differs'],
  pin: ['known', 'unknown-tag', 'malformed-record'],
  stage: ['observing', 'required', 'none', 'accepted'],
  effect: ['observing', 'required', 'absent'],
};

/** The step-4 fields that can end with nothing changed, with exit 1 or with the ready write. */
const submitEndDomains: Domains<LaunchScenario> = {
  state: ['OPEN', 'MERGED', 'CLOSED'],
  queued: ['none', 'queued'],
  account: ['clean', 'hits-list'],
  draft: [false, true],
};

/** The fields of step 4 and the gate's answer. */
const submitDomains: Domains<LaunchScenario> = {
  ...submitEndDomains,
  baseBranch: ['main', 'other'],
  tipMoves: [false, true],
  head: ['expected', 'other'],
  admission: ['green', 'red'],
  gate: ['would-merge', 'would-block', 'fails', 'cannot-start'],
};

export function launchScenarios(): readonly LaunchScenario[] {
  return distinct([
    ...pairsFrom(passingLaunch, beforeSubmitDomains),
    ...pairsFrom(passingLaunch, submitDomains),
    // "with nothing written and no gate run": each refusal of steps 1 to 3 against each later end.
    ...crossPairsFrom(passingLaunch, beforeSubmitDomains, submitEndDomains),
  ]);
}

/** The baseline with every pair of values of every two fields of `domains` set. */
function pairsFrom<T extends object>(baseline: T, domains: Domains<T>): readonly T[] {
  const changes = changesByField(domains);
  return changes.flatMap((fieldChanges, index) =>
    changes
      .slice(index + 1)
      .flatMap((otherChanges) =>
        fieldChanges.flatMap((change) => otherChanges.map((other) => other(change(baseline)))),
      ),
  );
}

/** The baseline with one value of a field of `left` and one of a field of `right` set. */
function crossPairsFrom<T extends object>(
  baseline: T,
  left: Domains<T>,
  right: Domains<T>,
): readonly T[] {
  const rightChanges = changesByField(right).flat();
  return changesByField(left)
    .flat()
    .flatMap((change) => rightChanges.map((other) => other(change(baseline))));
}

function changesByField<T extends object>(domains: Domains<T>): readonly (readonly Change<T>[])[] {
  return (Object.keys(domains) as (keyof T)[]).map((field) =>
    (domains[field] ?? []).map((value) => (record: T): T => ({ ...record, [field]: value })),
  );
}

function distinct(scenarios: readonly LaunchScenario[]): readonly LaunchScenario[] {
  const byKey = new Map<string, LaunchScenario>();
  for (const scenario of scenarios) {
    const key = JSON.stringify(scenario);
    if (!byKey.has(key)) byKey.set(key, scenario);
  }
  return [...byKey.values()];
}
