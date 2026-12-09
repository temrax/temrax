// Counter-test of the queue gate wrapper, version 2: an oracle a separate author wrote from the
// appendix of the M7.4 design note alone (support/queue-gate-v2-oracle.ts) is compared with the
// wrapper's decision, its role, the switch rule of its would-run check and its reading of the
// shadow's runs. Commits are invented file maps; no Git, no network, no process, no file.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  decide,
  decidedBy,
  gateReasonOf,
  roleOf,
  shadowRunGreenOf,
} from '../queue-gate/v2/main.ts';
import { CONFIG_PATH, PIN_PATH, wouldRun } from '../queue-gate/v2/would-run.ts';
import { REQUIRED_PATH, SHADOW_PATH } from '../queue-gate/v2/workflow.ts';
import {
  expectedGate,
  expectedOutcome,
  expectedRole,
  expectedShadowRunGreen,
  expectedSwitch,
  REQUIRED_WORKFLOW,
  SHADOW_WORKFLOW,
  type DecisionCase,
  type Gate,
  type Mode,
  type PinReason,
  type Role,
  type ShadowReading,
  type Stage,
  type SwitchFacts,
} from './support/queue-gate-v2-oracle.ts';
import { textModuleReader } from './support/queue-gate-text-module.ts';

const NOTE_PIN_PATH = 'temrax.pin.json';
const NOTE_CONFIG_PATH = 'temrax.config.json';

test('the wrapper reads the paths the note names', () => {
  assert.equal(REQUIRED_PATH, REQUIRED_WORKFLOW);
  assert.equal(SHADOW_PATH, SHADOW_WORKFLOW);
  assert.equal(PIN_PATH, NOTE_PIN_PATH);
  assert.equal(CONFIG_PATH, NOTE_CONFIG_PATH);
});

// Part 1: exit mapping and decision (Appendix A).

const MODES: readonly Mode[] = ['queue', 'pull_request'];
const ROLES: readonly Role[] = ['required', 'shadow'];
const STAGES: readonly Stage[] = ['observing', 'required'];
const EXITS: readonly (number | null)[] = [0, 1, 2, 3, 4, 5, -1, null];
const GATES: readonly Gate[] = [
  { kind: 'not_started' },
  { kind: 'tool_unavailable' },
  ...EXITS.flatMap((exit) =>
    [true, false].map((decided) => ({ kind: 'ran' as const, exit, decided })),
  ),
];
const SUBJECT_REASON_SETS: readonly (readonly string[])[] = [[], ['source_unbound']];
const PIN_REASON_SETS: readonly (readonly PinReason[])[] = [
  [],
  ['pin_unknown'],
  ['pin_unsupported'],
];
const WOULD_RUN_REASON_SETS: readonly (readonly string[])[] = [[], ['wrapper_changed']];
const DECISION_CASE_COUNT = 2 * 2 * 2 * 18 * 2 * 3 * 2;

function decisionCases(): DecisionCase[] {
  const cases: DecisionCase[] = [];
  for (const mode of MODES)
    for (const role of ROLES)
      for (const stage of STAGES)
        for (const gate of GATES)
          for (const subjectReasons of SUBJECT_REASON_SETS)
            for (const pinReasons of PIN_REASON_SETS)
              for (const wouldRunReasons of WOULD_RUN_REASON_SETS)
                cases.push({
                  mode,
                  role,
                  stage,
                  gate,
                  subjectReasons,
                  pinReasons,
                  wouldRunReasons,
                });
  return cases;
}

function gateLabel(gate: Gate): string {
  return gate.kind === 'ran' ? `ran(exit ${gate.exit}, decided ${gate.decided})` : gate.kind;
}

function decisionLabel(input: DecisionCase): string {
  const sets = [input.subjectReasons, input.pinReasons, input.wouldRunReasons];
  const [subject, pin, wouldRunSet] = sets.map((set) => `[${set.join(',')}]`);
  return (
    `${input.mode} ${input.role} ${input.stage} ${gateLabel(input.gate)} ` +
    `subject=${subject} pin=${pin} wouldRun=${wouldRunSet}`
  );
}

function mismatch(label: string, field: string, expected: unknown, actual: unknown): string[] {
  const [wanted, found] = [JSON.stringify(expected), JSON.stringify(actual)];
  return wanted === found ? [] : [`${label}: ${field} expected ${wanted}, got ${found}`];
}

// The wrapper types its reason codes as unions; the sets above hold only real codes.
type WrapperInput = Parameters<typeof decide>[0];

function decisionDisagreements(input: DecisionCase): string[] {
  const label = decisionLabel(input);
  const expected = expectedOutcome(input);
  const gate = expectedGate(input.gate);
  try {
    const outcome = decide(input as WrapperInput);
    return [
      ...mismatch(label, 'gateReasons', expected.gateReasons, [...outcome.gateReasons]),
      ...mismatch(label, 'decided', expected.decided, outcome.decided),
      ...mismatch(label, 'decision', expected.decision, outcome.decision),
      ...mismatch(label, 'red', expected.red, outcome.red),
      ...mismatch(label, 'gateReasonOf', gate.reason, gateReasonOf(input.gate)),
      ...mismatch(label, 'decidedBy', gate.decisionReported, decidedBy(input.gate)),
    ];
  } catch (error) {
    return [`${label}: threw ${String(error)}`];
  }
}

test('every gate, reason set, mode, role and stage decides as Appendix A says', () => {
  const cases = decisionCases();
  assert.equal(cases.length, DECISION_CASE_COUNT);
  assert.deepEqual(cases.flatMap(decisionDisagreements), []);
});

// Part 2: the role from the workflow reference (Appendix A, role line).

const REPOSITORY = 'temrax/temrax';
const ROLE_REFERENCES: readonly { readonly form: string; readonly workflowRef: string }[] = [
  {
    form: 'the shadow in a merge group',
    workflowRef: `${REPOSITORY}/${SHADOW_WORKFLOW}@refs/heads/gh-readonly-queue/main/pr-7-${'a'.repeat(40)}`,
  },
  {
    form: 'the shadow in a pull request',
    workflowRef: `${REPOSITORY}/${SHADOW_WORKFLOW}@refs/pull/7/merge`,
  },
  { form: 'the required file', workflowRef: `${REPOSITORY}/${REQUIRED_WORKFLOW}@refs/heads/main` },
  {
    form: 'another workflow',
    workflowRef: `${REPOSITORY}/.github/workflows/ci.yml@refs/heads/main`,
  },
  { form: 'another owner', workflowRef: `other/temrax/${SHADOW_WORKFLOW}@refs/heads/main` },
  {
    form: 'a repository name that only starts the same',
    workflowRef: `${REPOSITORY}-fork/${SHADOW_WORKFLOW}@refs/heads/main`,
  },
  {
    form: 'the repository twice',
    workflowRef: `${REPOSITORY}/${REPOSITORY}/${SHADOW_WORKFLOW}@refs/heads/main`,
  },
  { form: 'no repository prefix', workflowRef: `${SHADOW_WORKFLOW}@refs/heads/main` },
  { form: 'no @', workflowRef: `${REPOSITORY}/${SHADOW_WORKFLOW}` },
  {
    form: 'a path that only starts with the shadow path',
    workflowRef: `${REPOSITORY}/${SHADOW_WORKFLOW}.orig@refs/heads/main`,
  },
  {
    form: 'the shadow path as a folder',
    workflowRef: `${REPOSITORY}/${SHADOW_WORKFLOW}/x.yml@refs/heads/main`,
  },
  {
    form: 'the shadow path in a sub folder',
    workflowRef: `${REPOSITORY}/sub/${SHADOW_WORKFLOW}@refs/heads/main`,
  },
  {
    form: 'a leading slash in the path',
    workflowRef: `${REPOSITORY}//${SHADOW_WORKFLOW}@refs/heads/main`,
  },
  {
    form: 'a space before the @',
    workflowRef: `${REPOSITORY}/${SHADOW_WORKFLOW} @refs/heads/main`,
  },
  { form: 'a leading space', workflowRef: ` ${REPOSITORY}/${SHADOW_WORKFLOW}@refs/heads/main` },
  {
    form: 'backslashes in the path',
    workflowRef: `${REPOSITORY}/.github\\workflows\\queue-gate-shadow.yml@refs/heads/main`,
  },
  {
    form: 'an @ inside the path',
    workflowRef: `${REPOSITORY}/.github/workflows/queue-gate-shadow@x.yml@refs/heads/main`,
  },
  { form: 'a second @ in the ref', workflowRef: `${REPOSITORY}/${SHADOW_WORKFLOW}@refs/heads/a@b` },
  { form: 'an empty ref', workflowRef: `${REPOSITORY}/${SHADOW_WORKFLOW}@` },
  {
    form: 'the shadow path only in the ref',
    workflowRef: `${REPOSITORY}/${REQUIRED_WORKFLOW}@${SHADOW_WORKFLOW}`,
  },
  { form: 'the empty string', workflowRef: '' },
];

test('the role follows the path part of the workflow reference', () => {
  const disagreements = ROLE_REFERENCES.flatMap(({ form, workflowRef }) => {
    try {
      return mismatch(
        form,
        'role',
        expectedRole(workflowRef, REPOSITORY),
        roleOf(workflowRef, REPOSITORY),
      );
    } catch (error) {
      return [`${form}: threw ${String(error)}`];
    }
  });
  assert.deepEqual(disagreements, []);
});

// Part 3: the switch rule, would-run part 2 with part 1 beside it (Appendix B).

const SOURCE = '1'.repeat(40);
const SUBJECT = '2'.repeat(40);
const PIN_COMMIT = '3'.repeat(40);
const PIN_TAG = 'pin-9';
const PINNED_CHECKOUT = `actions/checkout@${'4'.repeat(40)}`;
const SYNTAX_MARKER = '<<unparsable>>';
const REQUIRED_TIMEOUT_MINUTES = 10;
const SHADOW_TIMEOUT_MINUTES = 20;

const RUNNING_LAUNCHER = 'scripts/queue-gate/v1/main.ts';
const RUNNING_HELPER = 'scripts/queue-gate/v1/steps.ts';
const SHADOW_LAUNCHER = 'scripts/queue-gate/v2/main.ts';
const SHADOW_HELPER = 'scripts/queue-gate/v2/tool.ts';
const RUNNING_GRAPH: readonly string[] = [RUNNING_LAUNCHER, RUNNING_HELPER];
const SHADOW_GRAPH: readonly string[] = [SHADOW_LAUNCHER, SHADOW_HELPER];

const MODULE_TEXTS: ReadonlyMap<string, string> = new Map([
  [
    RUNNING_LAUNCHER,
    "import { argv } from 'node:process';\nimport { runSteps } from './steps.ts';\n\nrunSteps(argv);\n",
  ],
  [
    RUNNING_HELPER,
    'export function runSteps(args: readonly string[]): number {\n  return args.length;\n}\n',
  ],
  [
    SHADOW_LAUNCHER,
    "import { env } from 'node:process';\nimport { startTool } from './tool.ts';\n\nstartTool(env);\n",
  ],
  [
    SHADOW_HELPER,
    'export function startTool(environment: object): boolean {\n  return Object.keys(environment).length > 0;\n}\n',
  ],
]);

const TRIGGER_TYPES: Readonly<Record<string, readonly string[]>> = {
  pull_request: ['opened', 'synchronize', 'reopened', 'ready_for_review'],
  merge_group: ['checks_requested'],
};

interface WorkflowShape {
  readonly runs: readonly string[];
  readonly timeoutMinutes: number;
  readonly checkout?: string;
  readonly triggers?: readonly string[];
  /** The job's runner; null leaves `runs-on` out. */
  readonly runner?: string | null;
}

/** A workflow file in the form the wrapper reads: the prettier-ignore line, then exact JSON. */
function workflowText(shape: WorkflowShape): string {
  const triggers = shape.triggers ?? ['pull_request', 'merge_group'];
  const workflow = {
    name: 'queue-gate',
    on: Object.fromEntries(triggers.map((trigger) => [trigger, { types: TRIGGER_TYPES[trigger] }])),
    permissions: {},
    jobs: {
      'queue-gate': {
        name: 'queue-gate',
        'runs-on': shape.runner === null ? undefined : (shape.runner ?? 'ubuntu-latest'),
        'timeout-minutes': shape.timeoutMinutes,
        permissions: { contents: 'read', actions: 'read' },
        steps: [
          {
            uses: shape.checkout ?? PINNED_CHECKOUT,
            with: { 'fetch-depth': 0, 'persist-credentials': false },
          },
          ...shape.runs.map((run) => ({ name: 'Run the queue gate wrapper', shell: 'bash', run })),
        ],
      },
    },
  };
  return `# prettier-ignore\n${JSON.stringify(workflow, null, 2)}\n`;
}

const REQUIRED_AT_SOURCE = workflowText({
  runs: [`node ${RUNNING_LAUNCHER}`],
  timeoutMinutes: REQUIRED_TIMEOUT_MINUTES,
});
const SHADOW_IN_FORM = workflowText({
  runs: [`node ${SHADOW_LAUNCHER}`],
  timeoutMinutes: SHADOW_TIMEOUT_MINUTES,
});
const PIN_TEXT = `${JSON.stringify({ schemaVersion: 1, tag: PIN_TAG, commit: PIN_COMMIT }, null, 2)}\n`;
const CONFIG_TEXT = readFileSync(new URL('../../temrax.config.json', import.meta.url), 'utf8');

const SHADOW_FORMS = [
  'missing',
  'one_launcher',
  'two_launchers',
  'broken_json',
  'no_header',
] as const;
type ShadowForm = (typeof SHADOW_FORMS)[number];

function shadowText(form: Exclude<ShadowForm, 'missing'>): string {
  switch (form) {
    case 'one_launcher':
      return SHADOW_IN_FORM;
    case 'two_launchers':
      return workflowText({
        runs: [`node ${SHADOW_LAUNCHER}`, `node ${SHADOW_LAUNCHER}`],
        timeoutMinutes: SHADOW_TIMEOUT_MINUTES,
      });
    case 'broken_json':
      return SHADOW_IN_FORM.slice(0, SHADOW_IN_FORM.lastIndexOf('}'));
    case 'no_header':
      return SHADOW_IN_FORM.slice(SHADOW_IN_FORM.indexOf('\n') + 1);
  }
}

const IN_THE_ONE_FORM: ShadowReading = {
  headerLine: true,
  exactJsonObject: true,
  launcherSteps: 1,
};
const NO_SHADOW: ShadowReading = { headerLine: false, exactJsonObject: false, launcherSteps: 0 };

/** How each shadow form of the grid reads, as shadowText builds it. */
const SHADOW_READINGS: Readonly<Record<ShadowForm, ShadowReading>> = {
  missing: NO_SHADOW,
  one_launcher: IN_THE_ONE_FORM,
  two_launchers: { ...IN_THE_ONE_FORM, launcherSteps: 2 },
  broken_json: { ...IN_THE_ONE_FORM, exactJsonObject: false },
  no_header: { ...IN_THE_ONE_FORM, headerLine: false },
};

/** The same text with exactly one byte changed: the shadow's time limit 20 becomes 21. */
function oneByteOff(text: string): string {
  const from = `"timeout-minutes": ${SHADOW_TIMEOUT_MINUTES}`;
  assert.ok(text.includes(from), 'the shadow text names its time limit');
  return text.replace(from, `"timeout-minutes": ${SHADOW_TIMEOUT_MINUTES + 1}`);
}

function moduleText(path: string): string {
  const text = MODULE_TEXTS.get(path);
  assert.ok(text !== undefined, `a module text for ${path}`);
  return text;
}

function revised(text: string): string {
  return `${text}// revised at the commit under test\n`;
}

type Tree = ReadonlyMap<string, string>;

interface ShadowLauncher {
  /** The files of the import graph of the launcher the shadow at S names. */
  readonly graph: readonly string[];
  /** The graph at S is whole: every file present, parsing, importing only its own folder. */
  readonly whole: boolean;
}

interface SwitchCase {
  readonly name: string;
  readonly source: Tree;
  readonly subject: Tree;
  readonly shadowRunGreen: boolean;
  /** How the shadow at S reads, as it was built. */
  readonly shadowReading: ShadowReading;
  /** The launcher the shadow at S names in its launcher step, or null when it names none. */
  readonly shadowLauncher: ShadowLauncher | null;
}

interface SwitchShape {
  readonly name: string;
  readonly shadowAtSource: string | null;
  readonly shadowReading: ShadowReading;
  readonly shadowLauncher: ShadowLauncher | null;
  readonly requiredAtSubject: string | null;
  /** Files set (text) or removed (null) at S, before X is copied from S. */
  readonly atSource?: ReadonlyMap<string, string | null>;
  /** Files set (text) or removed (null) at X. */
  readonly atSubject?: ReadonlyMap<string, string | null>;
  readonly shadowRunGreen: boolean;
}

function applied(tree: Tree, changes: ReadonlyMap<string, string | null>): Map<string, string> {
  const result = new Map(tree);
  for (const [path, text] of changes)
    if (text === null) result.delete(path);
    else result.set(path, text);
  return result;
}

/** S holds the required file, the shadow, both launchers, the pin record and the configuration;
 * X is S without the shadow and with the given required file and file changes. */
function switchCase(shape: SwitchShape): SwitchCase {
  const base = new Map<string, string>([
    [REQUIRED_WORKFLOW, REQUIRED_AT_SOURCE],
    ...MODULE_TEXTS,
    [NOTE_PIN_PATH, PIN_TEXT],
    [NOTE_CONFIG_PATH, CONFIG_TEXT],
  ]);
  if (shape.shadowAtSource !== null) base.set(SHADOW_WORKFLOW, shape.shadowAtSource);
  const source = applied(base, shape.atSource ?? new Map());
  const subject = applied(
    applied(
      source,
      new Map([
        [SHADOW_WORKFLOW, null],
        [REQUIRED_WORKFLOW, shape.requiredAtSubject],
      ]),
    ),
    shape.atSubject ?? new Map(),
  );
  return {
    name: shape.name,
    source,
    subject,
    shadowRunGreen: shape.shadowRunGreen,
    shadowReading: shape.shadowReading,
    shadowLauncher: shape.shadowLauncher,
  };
}

const REQUIRED_CHOICES = ['same', 'shadow', 'one_byte_off', 'missing'] as const;
type RequiredChoice = (typeof REQUIRED_CHOICES)[number];
const SHADOW_FILE_STATES = ['same', 'changed'] as const;
const RUNNING_FILE_STATES = ['same', 'changed', 'removed'] as const;
type FileState = (typeof RUNNING_FILE_STATES)[number];

interface GridPoint {
  readonly shadow: ShadowForm;
  readonly required: RequiredChoice;
  readonly shadowLauncherFile: FileState;
  readonly shadowHelperFile: FileState;
  readonly runningLauncherFile: FileState;
  readonly runningHelperFile: FileState;
  readonly shadowRunGreen: boolean;
}

function requiredAtSubject(choice: RequiredChoice, shadow: string): string | null {
  switch (choice) {
    case 'same':
      return REQUIRED_AT_SOURCE;
    case 'shadow':
      return shadow;
    case 'one_byte_off':
      return oneByteOff(shadow);
    case 'missing':
      return null;
  }
}

function fileAtSubject(path: string, state: FileState): [string, string | null][] {
  if (state === 'same') return [];
  return [[path, state === 'changed' ? revised(moduleText(path)) : null]];
}

function gridCase(point: GridPoint): SwitchCase {
  const shadowAtSource = point.shadow === 'missing' ? null : shadowText(point.shadow);
  return switchCase({
    name: `grid ${JSON.stringify(point)}`,
    shadowAtSource,
    shadowReading: SHADOW_READINGS[point.shadow],
    shadowLauncher: point.shadow === 'missing' ? null : { graph: SHADOW_GRAPH, whole: true },
    requiredAtSubject: requiredAtSubject(point.required, shadowAtSource ?? SHADOW_IN_FORM),
    atSubject: new Map([
      ...fileAtSubject(SHADOW_LAUNCHER, point.shadowLauncherFile),
      ...fileAtSubject(SHADOW_HELPER, point.shadowHelperFile),
      ...fileAtSubject(RUNNING_LAUNCHER, point.runningLauncherFile),
      ...fileAtSubject(RUNNING_HELPER, point.runningHelperFile),
    ]),
    shadowRunGreen: point.shadowRunGreen,
  });
}

const GRID_CASE_COUNT = 5 * 4 * 2 * 2 * 3 * 3 * 2;

function gridCases(): SwitchCase[] {
  const cases: SwitchCase[] = [];
  for (const shadow of SHADOW_FORMS)
    for (const required of REQUIRED_CHOICES)
      for (const shadowLauncherFile of SHADOW_FILE_STATES)
        for (const shadowHelperFile of SHADOW_FILE_STATES)
          for (const runningLauncherFile of RUNNING_FILE_STATES)
            for (const runningHelperFile of RUNNING_FILE_STATES)
              for (const shadowRunGreen of [true, false])
                cases.push(
                  gridCase({
                    shadow,
                    required,
                    shadowLauncherFile,
                    shadowHelperFile,
                    runningLauncherFile,
                    runningHelperFile,
                    shadowRunGreen,
                  }),
                );
  return cases;
}

const SHADOW_NAMING_RUNNING = workflowText({
  runs: [`node ${RUNNING_LAUNCHER}`],
  timeoutMinutes: SHADOW_TIMEOUT_MINUTES,
});

/** The switch with everything else in order, for the edge cases to vary one point of. */
function switchingShape(name: string): SwitchShape {
  return {
    name,
    shadowAtSource: SHADOW_IN_FORM,
    shadowReading: IN_THE_ONE_FORM,
    shadowLauncher: { graph: SHADOW_GRAPH, whole: true },
    requiredAtSubject: SHADOW_IN_FORM,
    shadowRunGreen: true,
  };
}

/** A shadow in the one form whose workflow breaks a rule part 3 checks; R@X is the same text. */
function shadowWithWorkflowDefect(name: string, text: string): SwitchCase {
  return switchCase({ ...switchingShape(name), shadowAtSource: text, requiredAtSubject: text });
}

/** A shadow whose steps start no launcher; R@X is the same text. */
function shadowWithoutLauncher(name: string, text: string): SwitchCase {
  return switchCase({
    ...switchingShape(name),
    shadowAtSource: text,
    shadowReading: { ...IN_THE_ONE_FORM, launcherSteps: 0 },
    shadowLauncher: null,
    requiredAtSubject: text,
  });
}

const EDGE_CASES: readonly SwitchCase[] = [
  switchCase({
    ...switchingShape('the shadow helper is missing at S and X'),
    shadowLauncher: { graph: SHADOW_GRAPH, whole: false },
    atSource: new Map([[SHADOW_HELPER, null]]),
  }),
  switchCase({
    ...switchingShape('the shadow helper is missing at S and added at X'),
    shadowLauncher: { graph: SHADOW_GRAPH, whole: false },
    atSource: new Map([[SHADOW_HELPER, null]]),
    atSubject: new Map([[SHADOW_HELPER, moduleText(SHADOW_HELPER)]]),
  }),
  switchCase({
    ...switchingShape('the shadow helper does not parse at S and X'),
    shadowLauncher: { graph: SHADOW_GRAPH, whole: false },
    atSource: new Map([[SHADOW_HELPER, `${moduleText(SHADOW_HELPER)}// ${SYNTAX_MARKER}\n`]]),
  }),
  switchCase({
    ...switchingShape('the shadow launcher imports from another folder at S and X'),
    shadowLauncher: { graph: [...SHADOW_GRAPH, RUNNING_HELPER], whole: false },
    atSource: new Map([
      [
        SHADOW_LAUNCHER,
        `import { runSteps } from '../v1/steps.ts';\n${moduleText(SHADOW_LAUNCHER)}`,
      ],
    ]),
  }),
  switchCase({
    ...switchingShape('the shadow launcher imports dynamically at S and X'),
    shadowLauncher: { graph: SHADOW_GRAPH, whole: false },
    atSource: new Map([
      [SHADOW_LAUNCHER, `${moduleText(SHADOW_LAUNCHER)}await import('./tool.ts');\n`],
    ]),
  }),
  switchCase({
    ...switchingShape('the shadow launcher is removed at X'),
    atSubject: new Map([[SHADOW_LAUNCHER, null]]),
  }),
  switchCase({
    ...switchingShape('the shadow helper is removed at X'),
    atSubject: new Map([[SHADOW_HELPER, null]]),
  }),
  shadowWithWorkflowDefect(
    'the shadow pins an action by a tag',
    workflowText({
      runs: [`node ${SHADOW_LAUNCHER}`],
      timeoutMinutes: SHADOW_TIMEOUT_MINUTES,
      checkout: 'actions/checkout@v4',
    }),
  ),
  shadowWithWorkflowDefect(
    'the shadow has no merge_group trigger',
    workflowText({
      runs: [`node ${SHADOW_LAUNCHER}`],
      timeoutMinutes: SHADOW_TIMEOUT_MINUTES,
      triggers: ['pull_request'],
    }),
  ),
  shadowWithWorkflowDefect(
    'the shadow has no pull_request trigger',
    workflowText({
      runs: [`node ${SHADOW_LAUNCHER}`],
      timeoutMinutes: SHADOW_TIMEOUT_MINUTES,
      triggers: ['merge_group'],
    }),
  ),
  shadowWithWorkflowDefect(
    'the shadow has a job without runs-on',
    workflowText({
      runs: [`node ${SHADOW_LAUNCHER}`],
      timeoutMinutes: SHADOW_TIMEOUT_MINUTES,
      runner: null,
    }),
  ),
  shadowWithoutLauncher(
    'the shadow starts no main.ts',
    workflowText({
      runs: ['node scripts/queue-gate/v2/tool.ts'],
      timeoutMinutes: SHADOW_TIMEOUT_MINUTES,
    }),
  ),
  shadowWithoutLauncher(
    'the shadow has no step that starts a launcher',
    workflowText({ runs: [], timeoutMinutes: SHADOW_TIMEOUT_MINUTES }),
  ),
  switchCase({
    ...switchingShape('the shadow names the running launcher, all kept, green'),
    shadowAtSource: SHADOW_NAMING_RUNNING,
    shadowLauncher: { graph: RUNNING_GRAPH, whole: true },
    requiredAtSubject: SHADOW_NAMING_RUNNING,
  }),
  switchCase({
    ...switchingShape('the shadow names the running launcher, its helper changed'),
    shadowAtSource: SHADOW_NAMING_RUNNING,
    shadowLauncher: { graph: RUNNING_GRAPH, whole: true },
    requiredAtSubject: SHADOW_NAMING_RUNNING,
    atSubject: new Map([[RUNNING_HELPER, revised(moduleText(RUNNING_HELPER))]]),
  }),
  switchCase({
    ...switchingShape('the shadow names the running launcher, its run not green'),
    shadowAtSource: SHADOW_NAMING_RUNNING,
    shadowLauncher: { graph: RUNNING_GRAPH, whole: true },
    requiredAtSubject: SHADOW_NAMING_RUNNING,
    shadowRunGreen: false,
  }),
];

function switchFacts(scenario: SwitchCase): SwitchFacts {
  const { source, subject, shadowLauncher } = scenario;
  const kept = (path: string): boolean => source.get(path) === subject.get(path);
  const shadowAtSource = source.get(SHADOW_WORKFLOW);
  return {
    requiredDiffers: !kept(REQUIRED_WORKFLOW),
    shadowMatchesRequired:
      shadowAtSource !== undefined && shadowAtSource === subject.get(REQUIRED_WORKFLOW),
    shadowReading: scenario.shadowReading,
    shadowGraphWhole: shadowLauncher?.whole === true,
    shadowGraphKept: shadowLauncher?.graph.every(kept) === true,
    shadowRunGreen: scenario.shadowRunGreen,
    runningGraphKept: RUNNING_GRAPH.every(kept),
  };
}

const encoder = new TextEncoder();

function wouldRunReasons(scenario: SwitchCase): readonly string[] {
  const trees = new Map([
    [SOURCE, scenario.source],
    [SUBJECT, scenario.subject],
  ]);
  return wouldRun(
    { source: SOURCE, subject: SUBJECT, launcher: RUNNING_LAUNCHER },
    {
      blob: (commit, path) => {
        const text = trees.get(commit)?.get(path);
        return text === undefined ? null : encoder.encode(text);
      },
      readModule: textModuleReader(SYNTAX_MARKER),
      tagCommit: (tag) => (tag === PIN_TAG ? PIN_COMMIT : null),
      shadowRunGreen: (commit) => scenario.shadowRunGreen && commit === SOURCE,
    },
  );
}

function switchDisagreements(scenario: SwitchCase): string[] {
  const expected = expectedSwitch(switchFacts(scenario));
  try {
    const reasons = wouldRunReasons(scenario);
    const label = `${scenario.name} -> [${reasons.join(', ')}]`;
    return [
      ...mismatch(
        label,
        'required_file_changed',
        expected.requiredFileChanged,
        reasons.includes('required_file_changed'),
      ),
      ...mismatch(
        label,
        'wrapper_changed',
        expected.wrapperChanged,
        reasons.includes('wrapper_changed'),
      ),
    ];
  } catch (error) {
    return [`${scenario.name}: threw ${String(error)}`];
  }
}

test('the switch grid gives the two reasons as Appendix B says', () => {
  const cases = gridCases();
  assert.equal(cases.length, GRID_CASE_COUNT);
  assert.deepEqual(cases.flatMap(switchDisagreements), []);
});

test('the edge forms of the shadow and its graph give the two reasons as Appendix B says', () => {
  assert.deepEqual(EDGE_CASES.flatMap(switchDisagreements), []);
});

// The note's own cases for M7.4c (v1 runs from B, X = Q), with the reasons the note writes out.
const NOTE_CASES: readonly {
  readonly scenario: SwitchCase;
  readonly reasons: readonly string[];
}[] = [
  { scenario: switchCase(switchingShape('M7.4c: the switch')), reasons: [] },
  {
    scenario: switchCase({
      ...switchingShape('M7.4c twin: the shadow run on B is not green'),
      shadowRunGreen: false,
    }),
    reasons: ['required_file_changed'],
  },
  {
    scenario: switchCase({
      ...switchingShape('M7.4c twin: one byte off'),
      requiredAtSubject: oneByteOff(SHADOW_IN_FORM),
    }),
    reasons: ['required_file_changed'],
  },
  {
    scenario: switchCase({
      ...switchingShape('M7.4c twin: a v2 file changed'),
      atSubject: new Map([[SHADOW_HELPER, revised(moduleText(SHADOW_HELPER))]]),
    }),
    reasons: ['required_file_changed'],
  },
  {
    scenario: switchCase({
      ...switchingShape('M7.4c twin: a v1 file changed'),
      atSubject: new Map([[RUNNING_HELPER, revised(moduleText(RUNNING_HELPER))]]),
    }),
    reasons: ['wrapper_changed'],
  },
  {
    scenario: switchCase({
      ...switchingShape('M7.4c twin: W@B missing, M7.4b not landed'),
      shadowAtSource: null,
      shadowReading: NO_SHADOW,
      shadowLauncher: null,
      atSource: new Map([
        [SHADOW_LAUNCHER, null],
        [SHADOW_HELPER, null],
      ]),
      atSubject: new Map([
        [SHADOW_LAUNCHER, moduleText(SHADOW_LAUNCHER)],
        [SHADOW_HELPER, moduleText(SHADOW_HELPER)],
      ]),
    }),
    reasons: ['required_file_changed'],
  },
  {
    scenario: switchCase({
      ...switchingShape('nothing changed'),
      requiredAtSubject: REQUIRED_AT_SOURCE,
    }),
    reasons: [],
  },
];

test("the note's M7.4c cases give exactly the reasons the note names", () => {
  const disagreements = NOTE_CASES.flatMap(({ scenario, reasons }) => {
    try {
      return mismatch(
        scenario.name,
        'reasons',
        [...reasons].sort(),
        [...wouldRunReasons(scenario)].sort(),
      );
    } catch (error) {
      return [`${scenario.name}: threw ${String(error)}`];
    }
  });
  assert.deepEqual(disagreements, []);
});

// Part 4: the shadow's run on S (Appendix B, condition 5).

const WORKFLOWS_URL = `https://api.github.com/repos/${REPOSITORY}/actions/workflows`;
const SHADOW_WORKFLOW_ID = 7001;
const OTHER_WORKFLOW_ID = 7002;

interface RunAnswer {
  readonly id: number;
  readonly name: string;
  readonly path: string;
  readonly event: string;
  readonly head_sha: string;
  readonly head_branch: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly workflow_id: number;
  readonly workflow_url: string;
  readonly run_attempt: number;
}

function shadowRun(id: number, changes: Partial<RunAnswer> = {}): RunAnswer {
  return {
    id,
    name: 'queue-gate',
    path: SHADOW_WORKFLOW,
    event: 'merge_group',
    head_sha: SOURCE,
    head_branch: `gh-readonly-queue/main/pr-7-${SOURCE}`,
    status: 'completed',
    conclusion: 'success',
    workflow_id: SHADOW_WORKFLOW_ID,
    workflow_url: `${WORKFLOWS_URL}/${SHADOW_WORKFLOW_ID}`,
    run_attempt: 1,
    ...changes,
  };
}

function runsPage(runs: readonly unknown[], totalCount: number = runs.length): unknown {
  return { total_count: totalCount, workflow_runs: runs };
}

function greenRuns(count: number): RunAnswer[] {
  return Array.from({ length: count }, (_, index) => shadowRun(index + 1));
}

const FAILED = { conclusion: 'failure' } as const;
const OTHER_REPOSITORY_URL = `https://api.github.com/repos/other/temrax/actions/workflows/${SHADOW_WORKFLOW_ID}`;

const SHADOW_RUN_CASES: readonly {
  readonly name: string;
  readonly answer: unknown;
  readonly commit?: string;
}[] = [
  { name: 'one green run', answer: runsPage([shadowRun(10)]) },
  { name: 'one failed run', answer: runsPage([shadowRun(10, FAILED)]) },
  { name: 'one cancelled run', answer: runsPage([shadowRun(10, { conclusion: 'cancelled' })]) },
  { name: 'one skipped run', answer: runsPage([shadowRun(10, { conclusion: 'skipped' })]) },
  { name: 'one neutral run', answer: runsPage([shadowRun(10, { conclusion: 'neutral' })]) },
  {
    name: 'one run in progress',
    answer: runsPage([shadowRun(10, { status: 'in_progress', conclusion: null })]),
  },
  {
    name: 'one queued run',
    answer: runsPage([shadowRun(10, { status: 'queued', conclusion: null })]),
  },
  { name: 'no run', answer: runsPage([]) },
  { name: 'the later of two failed', answer: runsPage([shadowRun(10), shadowRun(11, FAILED)]) },
  { name: 'the later of two green', answer: runsPage([shadowRun(10, FAILED), shadowRun(11)]) },
  {
    name: 'the later green listed first',
    answer: runsPage([shadowRun(11), shadowRun(10, FAILED)]),
  },
  {
    name: 'the later failed listed first',
    answer: runsPage([shadowRun(11, FAILED), shadowRun(10)]),
  },
  {
    name: 'later failed runs of other paths, events, heads and workflow URLs',
    answer: runsPage([
      shadowRun(10),
      shadowRun(20, { ...FAILED, path: REQUIRED_WORKFLOW }),
      shadowRun(21, { ...FAILED, event: 'pull_request' }),
      shadowRun(22, { ...FAILED, head_sha: SUBJECT }),
      shadowRun(23, { ...FAILED, workflow_url: OTHER_REPOSITORY_URL }),
      shadowRun(24, {
        ...FAILED,
        workflow_id: OTHER_WORKFLOW_ID,
        workflow_url: `${WORKFLOWS_URL}/${OTHER_WORKFLOW_ID}`,
        path: REQUIRED_WORKFLOW,
      }),
    ]),
  },
  {
    name: 'a green run of another path only',
    answer: runsPage([shadowRun(10, { path: REQUIRED_WORKFLOW })]),
  },
  {
    name: 'a green run of another event only',
    answer: runsPage([shadowRun(10, { event: 'push' })]),
  },
  {
    name: 'a green run at another head only',
    answer: runsPage([shadowRun(10, { head_sha: SUBJECT })]),
  },
  {
    name: 'a green run of another repository only',
    answer: runsPage([shadowRun(10, { workflow_url: OTHER_REPOSITORY_URL })]),
  },
  {
    name: 'a green run asked for another commit',
    answer: runsPage([shadowRun(10)]),
    commit: SUBJECT,
  },
  { name: 'total_count above the list', answer: runsPage([shadowRun(10)], 2) },
  { name: 'total_count below the list', answer: runsPage([shadowRun(10), shadowRun(11)], 1) },
  { name: 'total_count as text', answer: { total_count: '1', workflow_runs: [shadowRun(10)] } },
  { name: 'ninety-nine green runs', answer: runsPage(greenRuns(99)) },
  { name: 'one hundred green runs', answer: runsPage(greenRuns(100)) },
  { name: 'an unreadable run beside a green one', answer: runsPage([shadowRun(10), null]) },
  {
    name: 'a run whose id is text',
    answer: runsPage([shadowRun(10), { ...shadowRun(11), id: '11' }]),
  },
  { name: 'no runs list', answer: { total_count: 0 } },
  { name: 'an answer that is null', answer: null },
  { name: 'an answer that is a list', answer: [shadowRun(10)] },
  { name: 'an answer that is text', answer: 'workflow_runs' },
];

test('the shadow run on S is green as condition 5 of Appendix B says', () => {
  const disagreements = SHADOW_RUN_CASES.flatMap(({ name, answer, commit = SOURCE }) => {
    try {
      return mismatch(
        name,
        'green',
        expectedShadowRunGreen(answer, commit, WORKFLOWS_URL),
        shadowRunGreenOf(answer, commit, WORKFLOWS_URL),
      );
    } catch (error) {
      return [`${name}: threw ${String(error)}`];
    }
  });
  assert.deepEqual(disagreements, []);
});

// The note's readability of head_sha, with the answer it names: a run that does not match but has
// no full lowercase commit ID makes the whole list "no"; its twins differ only in that run.
const HEAD_SHA_CASES: readonly {
  readonly name: string;
  readonly answer: unknown;
  readonly green: boolean;
}[] = [
  {
    name: 'a green run beside a run whose head_sha is short',
    answer: runsPage([shadowRun(10), shadowRun(11, { head_sha: 'short' })]),
    green: false,
  },
  {
    name: 'a green run beside a run whose head_sha is uppercase hex',
    answer: runsPage([shadowRun(10), shadowRun(11, { head_sha: 'ABCDEF0123'.repeat(4) })]),
    green: false,
  },
  {
    name: 'twin: a green run beside a run at another full head',
    answer: runsPage([shadowRun(10), shadowRun(11, { head_sha: SUBJECT })]),
    green: true,
  },
  { name: 'twin: the plain green run', answer: runsPage([shadowRun(10)]), green: true },
];

test('a run without a full lowercase head_sha makes the whole list no, its twins stay green', () => {
  const disagreements = HEAD_SHA_CASES.flatMap(({ name, answer, green }) => {
    try {
      return [
        ...mismatch(name, 'oracle', green, expectedShadowRunGreen(answer, SOURCE, WORKFLOWS_URL)),
        ...mismatch(name, 'wrapper', green, shadowRunGreenOf(answer, SOURCE, WORKFLOWS_URL)),
      ];
    } catch (error) {
      return [`${name}: threw ${String(error)}`];
    }
  });
  assert.deepEqual(disagreements, []);
});
