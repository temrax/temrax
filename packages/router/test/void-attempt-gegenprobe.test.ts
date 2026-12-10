// Counter-test for "A reviewer that read nothing" (docs/design/review-command.md). The oracle below
// is written from that section's text alone. Every case is a pair, a fault and a minimally
// different twin, and each side runs through the Codex CLI adapter and through `runJob`. Every
// folder here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isAbsolute } from 'node:path';
import { ProviderRegistry, runJob } from '../src/index.ts';
import { sessionEvidence } from '../src/launchers/evidence.ts';
import type { AttemptReport, CommandRun } from '../src/types.ts';
import {
  EXECUTABLE,
  THREAD,
  codexStream,
  fixtureCodexProvider,
  launcher,
  openaiFallback,
  openaiPrimary,
  ran,
} from './support/fixtures.ts';
import { answer, context, ended, job, scripted } from './support/jobs.ts';
import { checkoutRoot, releaseFor } from './support/view.ts';

type Cause = 'sandbox_unavailable' | 'view_unread';
type Form = 'windows' | 'posix';

// The oracle.

const LAUNCHER_PREFIX = 'MXC launcher:';
const FAILED_CALL = 'CreateProcessSecurityEnvironment failed';

interface Folder {
  readonly path: string;
  readonly drive: boolean;
}

// "Folders are compared as the client names them: a `file:` URL is read as its path, slashes
// count as one form, and a Windows drive path ignores case."
function readFolder(name: string): Folder {
  let path = name;
  if (/^file:/i.test(path)) {
    path = decodeURIComponent(new URL(path).pathname);
    if (/^\/[A-Za-z]:/.test(path)) path = path.slice(1);
  }
  path = path.replaceAll('\\', '/');
  while (path.endsWith('/') && !/^([A-Za-z]:)?\/$/.test(path)) path = path.slice(0, -1);
  const drive = /^[A-Za-z]:(\/|$)/.test(path);
  return { path: drive ? path.toLowerCase() : path, drive };
}

// "in the attempt's checkout or a folder below it"
function atOrBelow(cwd: string, checkout: string): boolean {
  const folder = readFolder(cwd);
  const root = readFolder(checkout);
  if (folder.drive !== root.drive) return false;
  const prefix = root.path.endsWith('/') ? root.path : `${root.path}/`;
  return folder.path === root.path || folder.path.startsWith(prefix);
}

// The void cause of a completed attempt from its command runs and the checkout as the client names
// it, or null when the attempt is no void one.
function oracle(commands: readonly CommandRun[], checkout: string): Cause | null {
  const launcherFailed = commands.some(
    (command) =>
      command.exitCode !== 0 &&
      (command.output.trimStart().startsWith(LAUNCHER_PREFIX) ||
        command.output.includes(FAILED_CALL)),
  );
  if (launcherFailed) return 'sandbox_unavailable';
  const read = commands.some(
    (command) => command.exitCode === 0 && command.cwd !== null && atOrBelow(command.cwd, checkout),
  );
  return read ? null : 'view_unread';
}

// The answer of `codexStream('success')`.
const ANSWER = 'VERDICT: APPROVE';

interface Expected {
  readonly adapterOutcome: 'completed' | Cause;
  readonly status: 'finished' | 'blocked';
  readonly cause: Cause | undefined;
  readonly attemptOutcomes: readonly string[];
  readonly verdictLine: string | undefined;
  readonly text: string | null;
}

// A void attempt: a blocked result with the cause, its attempt recorded as `invalid_response`, no
// verdict line and no answer kept. Otherwise the job finishes on the answer.
function expected(cause: Cause | null): Expected {
  if (cause === null)
    return {
      adapterOutcome: 'completed',
      status: 'finished',
      cause: undefined,
      attemptOutcomes: ['completed'],
      verdictLine: ANSWER,
      text: ANSWER,
    };
  return {
    adapterOutcome: cause,
    status: 'blocked',
    cause,
    attemptOutcomes: ['invalid_response'],
    verdictLine: undefined,
    text: null,
  };
}

// Session records in the real form.

interface Item {
  readonly event: 'item_started' | 'item_completed';
  readonly kind: string;
  readonly exitCode: number | null;
  readonly cwd: string;
  readonly output: string;
}

const MODEL = openaiPrimary.model;
const EFFORT = openaiPrimary.effort;

// Only a completed command item is a command run.
const runsOf = (items: readonly Item[]): CommandRun[] =>
  items
    .filter((item) => item.event === 'item_completed' && item.kind === 'CommandExecution')
    .map(({ exitCode, cwd, output }) => ({ exitCode, cwd, output }));

function recordText(items: readonly Item[]): string {
  const events = [
    { type: 'session_meta', payload: { id: THREAD } },
    { type: 'turn_context', payload: { model: MODEL, effort: EFFORT } },
    ...items.map(({ event, kind, exitCode, cwd, output }) => ({
      type: 'event_msg',
      payload: {
        type: event,
        item: {
          type: kind,
          ...(exitCode === null ? {} : { exit_code: exitCode }),
          cwd,
          aggregated_output: output,
        },
      },
    })),
  ];
  return events.map((event) => JSON.stringify(event)).join('\n') + '\n';
}

// Folders.

const isDrivePath = (path: string) => /^[A-Za-z]:[\\/]/.test(path);
const formOf = (path: string): Form => (isDrivePath(path) ? 'windows' : 'posix');
const below = (path: string, ...names: string[]) =>
  [path, ...names].join(isDrivePath(path) ? '\\' : '/');
const parentOf = (path: string) =>
  path.slice(0, Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/')));
const swapCase = (text: string) =>
  [...text]
    .map((char) => (char === char.toUpperCase() ? char.toLowerCase() : char.toUpperCase()))
    .join('');
const encodeEvery = (segment: string) =>
  Array.from(
    new TextEncoder().encode(segment),
    (byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`,
  ).join('');

// `C:\a\b` as `/c/a/b`, the name another tool might give the same folder.
const posixForm = (path: string) =>
  `/${path.charAt(0).toLowerCase()}${path.slice(2).replaceAll('\\', '/')}`;

function fileUrl(path: string, encode: (segment: string) => string = encodeURIComponent): string {
  const [first = '', ...rest] = path.replaceAll('\\', '/').split('/');
  const head = isDrivePath(path) ? `/${first}` : encode(first);
  return `file://${[head, ...rest.map(encode)].join('/')}`;
}

// Cases.

type Side =
  | { readonly kind: 'commands'; readonly build: (checkout: string) => CommandRun[] }
  | { readonly kind: 'record'; readonly build: (checkout: string) => Item[] };

interface Pair {
  readonly name: string;
  readonly forms: readonly Form[];
  readonly fault: Side;
  readonly twin: Side;
}

const commands = (build: (checkout: string) => CommandRun[]): Side => ({ kind: 'commands', build });
const record = (build: (checkout: string) => Item[]): Side => ({ kind: 'record', build });

const LISTING = 'src/example.ts\n';
const LAUNCH_FAILURE = 'MXC launcher: could not start the command\n';
const FAILED_CALL_LINE = 'error: CreateProcessSecurityEnvironment failed: 5\n';
const ESC = String.fromCharCode(27);

const run = (exitCode: number | null, cwd: string | null, output = LISTING): CommandRun => ({
  exitCode,
  cwd,
  output,
});
const item = (
  event: Item['event'],
  kind: string,
  exitCode: number | null,
  folder: string,
  output = LISTING,
): Item => ({ event, kind, exitCode, cwd: fileUrl(folder), output });

const BOTH: readonly Form[] = ['windows', 'posix'];

const PAIRS: readonly Pair[] = [
  {
    name: 'no commands',
    forms: BOTH,
    fault: commands(() => []),
    twin: commands((c) => [run(0, c)]),
  },
  {
    name: 'only failed commands',
    forms: BOTH,
    fault: commands((c) => [run(1, c, 'Access is denied.\n'), run(2, c, 'no such file\n')]),
    twin: commands((c) => [run(1, c, 'Access is denied.\n'), run(0, c, 'no such file\n')]),
  },
  {
    name: 'exit 0 outside the checkout',
    forms: BOTH,
    fault: commands((c) => [run(0, parentOf(c)), run(0, below(parentOf(c), 'other'))]),
    twin: commands((c) => [run(0, parentOf(c)), run(0, c)]),
  },
  {
    name: 'exit 0 in a sub-folder of the checkout',
    forms: BOTH,
    fault: commands((c) => [run(0, below(parentOf(c), 'src', 'deep'))]),
    twin: commands((c) => [run(0, below(c, 'src', 'deep'))]),
  },
  {
    name: 'a sibling folder that shares the checkout name as a prefix',
    forms: BOTH,
    fault: commands((c) => [run(0, `${c}-2`), run(0, `${c}2`)]),
    twin: commands((c) => [run(0, below(c, '2'))]),
  },
  {
    name: 'the launcher prefix at the start of a failed output',
    forms: BOTH,
    fault: commands((c) => [run(1, c, LAUNCH_FAILURE)]),
    twin: commands((c) => [run(1, c, 'MXC launcher could not start the command\n')]),
  },
  {
    name: 'the launcher prefix after leading white space',
    forms: BOTH,
    fault: commands((c) => [run(0, c), run(1, c, ` \t\r\n  ${LAUNCH_FAILURE}`)]),
    twin: commands((c) => [run(0, c), run(1, c, `warning: ${LAUNCH_FAILURE}`)]),
  },
  {
    name: 'a control sequence before the launcher prefix is no white space',
    forms: BOTH,
    fault: commands((c) => [run(0, c), run(1, c, ` ${LAUNCH_FAILURE}`)]),
    twin: commands((c) => [run(0, c), run(1, c, `${ESC}[2K${LAUNCH_FAILURE}`)]),
  },
  {
    name: 'the failed-call phrase inside a failed output',
    forms: BOTH,
    fault: commands((c) => [run(0, c), run(1, c, `spawning git\n${FAILED_CALL_LINE}retrying\n`)]),
    twin: commands((c) => [
      run(0, c),
      run(1, c, 'spawning git\nerror: CreateProcessSecurityEnvironment ok\nretrying\n'),
    ]),
  },
  {
    name: 'the failed-call phrase inside terminal control sequences',
    forms: BOTH,
    fault: commands((c) => [
      run(0, c),
      run(1, c, `${ESC}[31m${ESC}[1m${FAILED_CALL_LINE.trimEnd()}${ESC}[0m\n`),
    ]),
    twin: commands((c) => [
      run(0, c),
      run(1, c, `${ESC}[31m${ESC}[1merror: access denied${ESC}[0m\n`),
    ]),
  },
  {
    name: 'the signal text in the output of a command that exited 0',
    forms: BOTH,
    fault: commands((c) => [run(1, c, `${LAUNCH_FAILURE}${FAILED_CALL_LINE}`)]),
    twin: commands((c) => [run(0, c, `${LAUNCH_FAILURE}${FAILED_CALL_LINE}`)]),
  },
  {
    name: 'a launcher failure beside a successful read',
    forms: BOTH,
    fault: commands((c) => [run(1, c, LAUNCH_FAILURE), run(0, below(c, 'src'))]),
    twin: commands((c) => [run(1, c, 'fatal: not a git repository\n'), run(0, below(c, 'src'))]),
  },
  {
    name: 'a negative exit code is another exit code',
    forms: BOTH,
    fault: commands((c) => [run(0, c), run(-1073741502, c, LAUNCH_FAILURE)]),
    twin: commands((c) => [run(0, c), run(-1073741502, c, 'fatal: cannot start\n')]),
  },
  {
    name: 'exit code null with a signal',
    forms: BOTH,
    fault: commands((c) => [run(0, c), run(null, c, FAILED_CALL_LINE)]),
    twin: commands((c) => [run(0, c), run(null, c, 'terminated by signal 9\n')]),
  },
  {
    name: 'exit code null is no read',
    forms: BOTH,
    fault: commands((c) => [run(null, c)]),
    twin: commands((c) => [run(0, c)]),
  },
  {
    name: 'exit 0 without a working folder',
    forms: BOTH,
    fault: commands(() => [run(0, null)]),
    twin: commands((c) => [run(0, c)]),
  },
  {
    name: 'a Windows checkout against a file: URL in other letter case with a trailing slash',
    forms: ['windows'],
    fault: commands((c) => [run(0, `${fileUrl(swapCase(parentOf(c)))}/`)]),
    twin: commands((c) => [run(0, `${fileUrl(swapCase(c))}/`)]),
  },
  {
    name: 'a Windows checkout named with forward slashes',
    forms: ['windows'],
    fault: commands((c) => [run(0, `${c}-2\\src`.replaceAll('\\', '/'))]),
    twin: commands((c) => [run(0, `${c}\\src`.replaceAll('\\', '/'))]),
  },
  {
    name: 'a Windows checkout against a POSIX-form name of the same folder',
    forms: ['windows'],
    fault: commands((c) => [run(0, posixForm(c)), run(0, `/mnt${posixForm(c)}`)]),
    twin: commands((c) => [run(0, c.replaceAll('\\', '/'))]),
  },
  {
    name: 'a POSIX checkout whose case differs',
    forms: ['posix'],
    fault: commands((c) => [run(0, swapCase(c)), run(0, fileUrl(swapCase(c)))]),
    twin: commands((c) => [run(0, `${fileUrl(c)}/`)]),
  },
  {
    name: 'percent-encoded characters in a file: URL',
    forms: BOTH,
    fault: commands((c) => [run(0, fileUrl(`${c}-2`, encodeEvery))]),
    twin: commands((c) => [run(0, fileUrl(c, encodeEvery))]),
  },
  {
    name: 'a record: a started command item is no command run',
    forms: BOTH,
    fault: record((c) => [
      item('item_started', 'CommandExecution', 0, c),
      item('item_completed', 'CommandExecution', 1, c, 'Access is denied.\n'),
    ]),
    twin: record((c) => [
      item('item_completed', 'CommandExecution', 0, c),
      item('item_completed', 'CommandExecution', 1, c, 'Access is denied.\n'),
    ]),
  },
  {
    name: 'a record: another item kind is no command run',
    forms: BOTH,
    fault: record((c) => [item('item_completed', 'McpToolCall', 0, c)]),
    twin: record((c) => [item('item_completed', 'CommandExecution', 0, c)]),
  },
  {
    name: 'a record: a later command exited 0 outside the checkout, after one that failed in it',
    forms: BOTH,
    fault: record((c) => [
      item('item_completed', 'CommandExecution', 1, c, 'Access is denied.\n'),
      item('item_completed', 'CommandExecution', 0, `${c}-2`),
    ]),
    twin: record((c) => [
      item('item_completed', 'CommandExecution', 1, c, 'Access is denied.\n'),
      item('item_completed', 'CommandExecution', 0, below(c, 'src')),
    ]),
  },
  {
    name: 'a record: a launcher failure without an exit code beside a read',
    forms: BOTH,
    fault: record((c) => [
      item('item_completed', 'CommandExecution', 0, below(c, 'src')),
      item('item_completed', 'CommandExecution', null, c, LAUNCH_FAILURE),
    ]),
    twin: record((c) => [
      item('item_completed', 'CommandExecution', 0, below(c, 'src')),
      item('item_completed', 'CommandExecution', 0, c, LAUNCH_FAILURE),
    ]),
  },
];

const runsFor = (side: Side, checkout: string): CommandRun[] =>
  side.kind === 'commands' ? side.build(checkout) : runsOf(side.build(checkout));

const oracleFor = (side: Side, checkout: string) => oracle(runsFor(side, checkout), checkout);

// Runs.

function evidence(side: Side, checkout: string) {
  if (side.kind === 'commands')
    return { model: MODEL, effort: EFFORT, commands: side.build(checkout) };
  const read = sessionEvidence(THREAD, [recordText(side.build(checkout))], formOf(checkout));
  if (read === null) throw new Error('the session record was not read');
  return read;
}

// A Codex CLI adapter whose fixture launcher answers `rounds` attempts and whose session record is
// built from the folder the first inference call ran in.
function codex(side: Side, rounds = 1) {
  const h = launcher(
    Array.from({ length: rounds }, () => [
      ran('Logged in using ChatGPT'),
      ran(codexStream('success')),
    ]).flat(),
  );
  let ranIn: string | undefined;
  const adapter = fixtureCodexProvider({
    executable: EXECUTABLE,
    environment: {},
    launch: h.launch,
    modelEvidence: async () => {
      ranIn ??= h.commands.at(-1)?.cwd;
      return evidence(side, ranIn ?? '');
    },
  });
  return { adapter, ranIn: () => ranIn };
}

async function throughAdapter(side: Side, checkout: string) {
  const { adapter, ranIn } = codex(side);
  const report = await adapter.attempt({
    operation: 'review',
    model: MODEL,
    effort: EFFORT,
    prompt: 'Review the change.',
    credential: null,
    release: releaseFor(checkout),
  });
  return { report, ranIn: ranIn() };
}

const runReview = (registry: ProviderRegistry, profiles = [openaiPrimary]) =>
  runJob(
    job({ operation: 'review', profiles, configuredRoute: 'subscription-only' }),
    context(registry, { cli: { checkoutRoot: checkoutRoot(), probe: async () => true } }),
  );

async function throughJob(side: Side, profiles = [openaiPrimary]) {
  const { adapter, ranIn } = codex(side, profiles.length);
  const outcome = await runReview(new ProviderRegistry([adapter]), profiles);
  return { outcome, ranIn: ranIn() };
}

function assertAdapter(report: AttemptReport, want: Expected) {
  assert.equal(report.outcome, want.adapterOutcome, report.detail ?? '');
  if (want.adapterOutcome === 'completed') assert.equal(report.text, ANSWER);
}

function assertJob(outcome: Awaited<ReturnType<typeof runJob>>, want: Expected) {
  const { result } = outcome;
  assert.equal(result.status, want.status);
  assert.equal(('cause' in result ? result.cause : undefined) ?? undefined, want.cause);
  assert.equal(
    ('verdictLine' in result ? result.verdictLine : undefined) ?? undefined,
    want.verdictLine,
  );
  assert.deepEqual(
    result.attempts.map((attempt) => attempt.outcome),
    want.attemptOutcomes,
  );
  assert.equal(outcome.text ?? null, want.text);
}

const HOST: Form = process.platform === 'win32' ? 'windows' : 'posix';
const CHECKOUT: Record<Form, string> = {
  windows: 'C:\\work\\view checkout',
  posix: '/work/view-checkout',
};

for (const pair of PAIRS) {
  for (const form of pair.forms) {
    const fixed = CHECKOUT[form];
    test(`${pair.name} [${form}]: fault and twin differ under the oracle`, () => {
      assert.notEqual(oracleFor(pair.fault, fixed), oracleFor(pair.twin, fixed));
    });
    for (const [label, side] of [
      ['fault', pair.fault],
      ['twin', pair.twin],
    ] as const) {
      if (side.kind === 'record')
        test(`${pair.name} [${form}] ${label}: the reader lists the completed command items`, () => {
          const read = sessionEvidence(THREAD, [recordText(side.build(fixed))], form);
          assert.ok(read);
          // The whole triple of each run, its own working folder included.
          assert.deepEqual(read.commands ?? [], runsOf(side.build(fixed)));
        });
      // The adapter takes only a checkout the host reads as absolute: a drive path is none on POSIX.
      if (isAbsolute(fixed))
        test(`${pair.name} [${form}] ${label}: adapter`, async () => {
          const { report, ranIn } = await throughAdapter(side, fixed);
          assert.equal(ranIn, fixed);
          assertAdapter(report, expected(oracleFor(side, fixed)));
        });
      if (form === HOST)
        test(`${pair.name} [${form}] ${label}: runJob`, async () => {
          const { outcome, ranIn } = await throughJob(side);
          assert.ok(ranIn);
          const cause = oracleFor(side, ranIn);
          assert.equal(cause, oracleFor(side, fixed), 'the case means the same in the checkout');
          assertJob(outcome, expected(cause));
        });
    }
  }
}

// "No billing switch or model fallback follows." Two profiles, so a fallback could happen; the
// control shows that the same two profiles do fall back after an unavailable attempt.
const FALLBACK = [openaiPrimary, openaiFallback];
const VOID_SIDES: Record<Cause, Side> = {
  view_unread: commands(() => []),
  sandbox_unavailable: commands((c) => [run(0, c), run(1, c, LAUNCH_FAILURE)]),
};

for (const cause of ['view_unread', 'sandbox_unavailable'] as const) {
  test(`a void attempt (${cause}) through the adapter is followed by no model fallback`, async () => {
    const { outcome } = await throughJob(VOID_SIDES[cause], FALLBACK);
    assertJob(outcome, expected(cause));
  });

  test(`a scripted ${cause} report is followed by no model fallback`, async () => {
    const { registry, calls } = scripted({
      openaiSubscription: [answer(ANSWER, cause), answer(ANSWER)],
    });
    assertJob(await runReview(registry, FALLBACK), expected(cause));
    assert.equal(calls.length, 1);
  });
}

test('a completed read through the adapter needs no model fallback', async () => {
  const { outcome } = await throughJob(
    commands((c) => [run(0, c)]),
    FALLBACK,
  );
  assertJob(outcome, expected(null));
});

test('control: an unavailable attempt with the same profiles falls back', async () => {
  const { registry, calls } = scripted({
    openaiSubscription: [ended('unavailable'), answer(ANSWER)],
  });
  const outcome = await runReview(registry, FALLBACK);
  assert.deepEqual(
    outcome.result.attempts.map((attempt) => attempt.outcome),
    ['unavailable', 'completed'],
  );
  assert.equal(calls.length, 2);
});
