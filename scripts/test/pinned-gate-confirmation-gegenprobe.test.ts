// Counter-test of the gate launcher's confirmation check (stage 1b, REQ-VERIFY-024). The oracle was
// written from the contract text alone: `docs/delivery/self-hosting.md`, "The launcher's
// confirmation check (stage 1b)", and `packages/cli/README.md`, "The confirmation (stage 1b,
// REQ-VERIFY-024)" with what `temrax verify confirmation` answers. It does not read the launcher's
// confirmation code. The stand-in answers take the line forms the pinned query writes: one JSON
// line; exit 0 `confirmed` with the approvals' digests; exit 1 `unconfirmed` with a reason; exit 3 a
// refusal that names its code; exit 4 an unexpected failure. An answer counts only as the answer to
// the question asked (its command and operation, its reported exit, the base and head it names), so
// each stand-in names the question it answers unless it probes that rule. Each runs against the
// real launcher with real Git repositories below a temporary folder of the test's own (a bare
// repository stands in for `origin`), recorded GitHub answers, a gate seam and the query seam
// `runConfirmation`. No network, no port, no helper process.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { realGitBehind } from '../../packages/supervisor/test/support/real-git.ts';
import { ENQUEUE_MUTATION } from '../checked-gh.ts';
import {
  CONFIRMATION_COMMAND_PATH,
  launch,
  LAUNCHER_FILES,
  type ConfirmationCheck,
  type GateRun,
  type LauncherInput,
  type LauncherSeams,
} from '../pinned-gate.ts';
import { CONFIG_PATH, KEEPER_RUNTIME_PATH, PIN_PATH } from '../pinned-review.ts';
import { testSearchList } from './support/search-list.ts';

const GIT =
  process.platform === 'win32'
    ? realGitBehind('C:\\Program Files\\Git\\cmd\\git.exe')
    : '/usr/bin/git';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const OWN = new Map(LAUNCHER_FILES.map((path) => [path, readFileSync(join(ROOT, path))]));
const EXPECTED_HEAD = 'a'.repeat(40);
const MERGE_TREE = 'e'.repeat(40);

// The oracle, from the contract text.

/** "the approvals' digests": SHA-256 digests in their usual form, 64 lowercase hex digits. */
const SHA256 = /^[0-9a-f]{64}$/u;
/** A reason or refusal "code": lowercase letters, digits and underscores, starting with a letter. */
const CODE = /^[a-z][a-z0-9_]*$/u;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDigestList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === 'string' && SHA256.test(item))
  );
}

function isCode(value: unknown): value is string {
  return typeof value === 'string' && CODE.test(value);
}

/** What the query answered, or that the query function threw. */
type Answer = GateRun | 'throws';

/** The question the launcher asked: the base tip and the expected head. */
interface Question {
  readonly base: string;
  readonly head: string;
}

/**
 * self-hosting.md: "An answer counts only as the answer to the question asked: the query's own
 * command and operation, the exit it reports equal to the process's". The query is
 * `temrax verify confirmation`.
 */
function isOwnLine(exit: number | null, line: Record<string, unknown>): boolean {
  return line.command === 'verify' && line.operation === 'confirmation' && line.exit === exit;
}

/** "... and the base and head it names the ones asked"; the query names them in `subject`. */
function namesQuestion(line: Record<string, unknown>, asked: Question): boolean {
  const subject = line.subject;
  return isObject(subject) && subject.base === asked.base && subject.head === asked.head;
}

/**
 * The field `confirmation` of the launcher's line for a supported pin. self-hosting.md: "`confirmed`
 * with the approvals' digests, `missing` with the query's reason, `pin_unsupported`, or `failed`
 * with the query's refusal code or none"; "a query that cannot start, answers outside its form or
 * breaks is recorded as `failed`"; an answer counts only as the answer to the question asked.
 * README: "exit 0, `confirmed`, with the approvals' digests; exit 1, `unconfirmed`, with
 * `confirmation_missing` or `merge_conflict`"; "A refusal names its code and never repeats an input
 * value", so a refusal names no base and head and is bound by its command, operation and exit only.
 */
function expectedConfirmation(answer: Answer, asked: Question): ConfirmationCheck {
  if (answer === 'throws') return { status: 'failed', refusal: null };
  const { exit, line } = answer;
  if (!isObject(line)) return { status: 'failed', refusal: null };
  const own = isOwnLine(exit, line);
  if (own && namesQuestion(line, asked)) {
    if (exit === 0 && line.outcome === 'confirmed' && isDigestList(line.approvals))
      return { status: 'confirmed', approvals: [...line.approvals] };
    if (exit === 1 && line.outcome === 'unconfirmed' && isCode(line.reason))
      return { status: 'missing', reason: line.reason };
  }
  return { status: 'failed', refusal: own && isCode(line.refusal) ? line.refusal : null };
}

// The query's answers.

function digestOf(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
const FIRST = digestOf('first stored approval');
const SECOND = digestOf('second stored approval');

interface AnswerCase {
  readonly name: string;
  /** The status the case is meant to probe; the oracle must agree before the launcher runs. */
  readonly intended: 'confirmed' | 'missing' | 'failed';
  readonly answer: Answer;
  /**
   * The contract leaves open whether the refusal code of this answer is kept: `failed` is checked,
   * with the code or with none.
   */
  readonly refusalOpen?: string;
}

/** A head and a base other than any the launcher asks for in this test. */
const FOREIGN_HEAD = 'd'.repeat(40);
const FOREIGN_BASE = 'f'.repeat(40);

function answerCases(asked: Question): AnswerCase[] {
  const subject = { base: asked.base, head: asked.head, tree: MERGE_TREE };
  const query = { command: 'verify', operation: 'confirmation' };
  const confirmedLine = { ...query, exit: 0, outcome: 'confirmed', subject, approvals: [FIRST] };
  const missingLine = {
    ...query,
    exit: 1,
    outcome: 'unconfirmed',
    reason: 'confirmation_missing',
    subject,
    approvals: [],
  };
  const confirmed = (exit: number | null, approvals: unknown): GateRun => ({
    exit,
    line: { ...query, exit, outcome: 'confirmed', subject, approvals },
  });
  const unconfirmed = (exit: number | null, reason: unknown): GateRun => ({
    exit,
    line: { ...query, exit, outcome: 'unconfirmed', reason, subject, approvals: [] },
  });
  const refused = (refusal: unknown): GateRun => ({
    exit: 3,
    line: { ...query, exit: 3, refusal, message: 'the confirmation was not read' },
  });
  return [
    // "exit 0, `confirmed`, with the approvals' digests"
    { name: 'exit 0, confirmed, one digest', intended: 'confirmed', answer: confirmed(0, [FIRST]) },
    {
      name: 'exit 0, confirmed, two digests',
      intended: 'confirmed',
      answer: confirmed(0, [FIRST, SECOND]),
    },
    // "exit 1, `unconfirmed`, with `confirmation_missing` or `merge_conflict`"
    {
      name: 'exit 1, unconfirmed, confirmation_missing',
      intended: 'missing',
      answer: unconfirmed(1, 'confirmation_missing'),
    },
    {
      name: 'exit 1, unconfirmed, merge_conflict',
      intended: 'missing',
      answer: {
        exit: 1,
        line: {
          ...query,
          exit: 1,
          outcome: 'unconfirmed',
          reason: 'merge_conflict',
          subject: { base: asked.base, head: asked.head, tree: null },
        },
      },
    },
    // Confirmed only with a non-empty list of SHA-256 digests.
    { name: 'exit 0, confirmed, empty approvals', intended: 'failed', answer: confirmed(0, []) },
    {
      name: 'exit 0, confirmed, no approvals field',
      intended: 'failed',
      answer: { exit: 0, line: { ...query, exit: 0, outcome: 'confirmed', subject } },
    },
    {
      name: 'exit 0, confirmed, approvals a single string',
      intended: 'failed',
      answer: confirmed(0, FIRST),
    },
    {
      name: 'exit 0, confirmed, a digest one digit short',
      intended: 'failed',
      answer: confirmed(0, [FIRST.slice(1)]),
    },
    {
      name: 'exit 0, confirmed, a digest one digit long',
      intended: 'failed',
      answer: confirmed(0, [`${FIRST}0`]),
    },
    {
      name: 'exit 0, confirmed, a commit-length digest',
      intended: 'failed',
      answer: confirmed(0, [FIRST.slice(0, 40)]),
    },
    {
      name: 'exit 0, confirmed, upper-case hex',
      intended: 'failed',
      answer: confirmed(0, [FIRST.toUpperCase()]),
    },
    {
      name: 'exit 0, confirmed, one good digest and one not hex',
      intended: 'failed',
      answer: confirmed(0, [FIRST, 'g'.repeat(64)]),
    },
    {
      name: 'exit 0, confirmed, a digest that is no string',
      intended: 'failed',
      answer: confirmed(0, [FIRST, 7]),
    },
    // Confirmed only for exit 0, missing only for exit 1, each with its own outcome.
    {
      name: 'exit 0 with unconfirmed',
      intended: 'failed',
      answer: unconfirmed(0, 'confirmation_missing'),
    },
    { name: 'exit 1 with confirmed', intended: 'failed', answer: confirmed(1, [FIRST]) },
    {
      name: 'exit 2 with unconfirmed',
      intended: 'failed',
      answer: unconfirmed(2, 'confirmation_missing'),
    },
    {
      name: 'no exit with a confirmed line',
      intended: 'failed',
      answer: confirmed(null, [FIRST]),
    },
    {
      name: 'exit 1 with another outcome word',
      intended: 'failed',
      answer: {
        exit: 1,
        line: { ...query, exit: 1, outcome: 'missing', reason: 'confirmation_missing', subject },
      },
    },
    // A missing confirmation names its reason as a lowercase code.
    {
      name: 'exit 1, unconfirmed, a reason in words with capitals',
      intended: 'failed',
      answer: unconfirmed(1, 'Confirmation Missing'),
    },
    {
      name: 'exit 1, unconfirmed, a lowercase reason with a space',
      intended: 'failed',
      answer: unconfirmed(1, 'confirmation missing'),
    },
    {
      name: 'exit 1, unconfirmed, an empty reason',
      intended: 'failed',
      answer: unconfirmed(1, ''),
    },
    {
      name: 'exit 1, unconfirmed, a reason that is no string',
      intended: 'failed',
      answer: unconfirmed(1, 42),
    },
    {
      name: 'exit 1, unconfirmed, no reason',
      intended: 'failed',
      answer: { exit: 1, line: { ...query, exit: 1, outcome: 'unconfirmed', subject } },
    },
    // A refusal names its code; failed keeps it when it has the code form, else none.
    {
      name: 'exit 3, refusal verify_refused',
      intended: 'failed',
      answer: refused('verify_refused'),
    },
    {
      name: 'exit 3, refusal invalid_option',
      intended: 'failed',
      answer: refused('invalid_option'),
    },
    {
      name: 'exit 3, a refusal in words with capitals',
      intended: 'failed',
      answer: refused('Verify Refused'),
    },
    { name: 'exit 3, a refusal that is no string', intended: 'failed', answer: refused(7) },
    {
      name: 'exit 4, an unexpected failure',
      intended: 'failed',
      answer: { exit: 4, line: { command: 'verify', exit: 4, failure: 'TypeError' } },
    },
    // An answer outside the form: no line, an unreadable line, a line that is no object.
    { name: 'exit 0 and no line at all', intended: 'failed', answer: { exit: 0, line: null } },
    { name: 'exit 1 and no line at all', intended: 'failed', answer: { exit: 1, line: null } },
    {
      name: 'exit 0 and an unreadable line',
      intended: 'failed',
      answer: { exit: 0, line: { unreadable: true } },
    },
    {
      name: 'exit 0 and a line that is a word',
      intended: 'failed',
      answer: { exit: 0, line: 'confirmed' },
    },
    {
      name: 'exit 0 and a line that is a list',
      intended: 'failed',
      answer: { exit: 0, line: [FIRST] },
    },
    // "An answer counts only as the answer to the question asked: the query's own command and
    // operation, the exit it reports equal to the process's, and the base and head it names the
    // ones asked."
    {
      name: 'exit 0, confirmed, naming another head',
      intended: 'failed',
      answer: {
        exit: 0,
        line: { ...confirmedLine, subject: { ...subject, head: FOREIGN_HEAD } },
      },
    },
    {
      name: 'exit 0, confirmed, naming another base',
      intended: 'failed',
      answer: {
        exit: 0,
        line: { ...confirmedLine, subject: { ...subject, base: FOREIGN_BASE } },
      },
    },
    {
      name: 'exit 0, confirmed, naming the head as the base and the base as the head',
      intended: 'failed',
      answer: {
        exit: 0,
        line: {
          ...confirmedLine,
          subject: { base: asked.head, head: asked.base, tree: MERGE_TREE },
        },
      },
    },
    {
      name: 'exit 0, confirmed, naming no base and head',
      intended: 'failed',
      answer: {
        exit: 0,
        line: { ...query, exit: 0, outcome: 'confirmed', approvals: [FIRST] },
      },
    },
    {
      name: 'exit 0, confirmed, from another command',
      intended: 'failed',
      answer: { exit: 0, line: { ...confirmedLine, command: 'gate' } },
    },
    {
      name: 'exit 0, confirmed, from the operation confirm',
      intended: 'failed',
      answer: { exit: 0, line: { ...confirmedLine, operation: 'confirm' } },
    },
    {
      name: 'exit 0, confirmed, without an operation',
      intended: 'failed',
      answer: {
        exit: 0,
        line: { command: 'verify', exit: 0, outcome: 'confirmed', subject, approvals: [FIRST] },
      },
    },
    {
      name: 'exit 0, confirmed, the line reports exit 1',
      intended: 'failed',
      answer: { exit: 0, line: { ...confirmedLine, exit: 1 } },
    },
    {
      name: 'exit 0, confirmed, the line reports no exit',
      intended: 'failed',
      answer: {
        exit: 0,
        line: { ...query, outcome: 'confirmed', subject, approvals: [FIRST] },
      },
    },
    {
      name: 'exit 1, unconfirmed, naming another head',
      intended: 'failed',
      answer: { exit: 1, line: { ...missingLine, subject: { ...subject, head: FOREIGN_HEAD } } },
    },
    {
      name: 'exit 1, merge_conflict, naming another base',
      intended: 'failed',
      answer: {
        exit: 1,
        line: {
          ...query,
          exit: 1,
          outcome: 'unconfirmed',
          reason: 'merge_conflict',
          subject: { base: FOREIGN_BASE, head: asked.head, tree: null },
        },
      },
    },
    {
      name: 'exit 1, unconfirmed, from another command',
      intended: 'failed',
      answer: { exit: 1, line: { ...missingLine, command: 'gate' } },
    },
    {
      name: 'exit 1, unconfirmed, the line reports exit 0',
      intended: 'failed',
      answer: { exit: 1, line: { ...missingLine, exit: 0 } },
    },
    {
      name: 'exit 3, a refusal from another command',
      intended: 'failed',
      answer: {
        exit: 3,
        line: { command: 'gate', operation: 'records', exit: 3, refusal: 'verify_refused' },
      },
    },
    {
      name: 'exit 3, a refusal whose line reports exit 1',
      intended: 'failed',
      answer: { exit: 3, line: { ...query, exit: 1, refusal: 'verify_refused' } },
    },
    // The CLI's own refusal line names the command but no operation ("A refusal names its code
    // and never repeats an input value"); whether its code still counts is left open.
    {
      name: 'exit 3, a refusal line without an operation',
      intended: 'failed',
      refusalOpen: 'verify_refused',
      answer: {
        exit: 3,
        line: { command: 'verify', exit: 3, refusal: 'verify_refused', message: 'not read' },
      },
    },
    // A query that cannot start or breaks.
    {
      name: 'a query that cannot start',
      intended: 'failed',
      answer: { exit: null, line: { error: 'the query could not be started' } },
    },
    { name: 'a query function that throws', intended: 'failed', answer: 'throws' },
  ];
}

// The test world.

function git(directory: string, ...args: string[]): string {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env))
    if (!/^GIT_/iu.test(name)) env[name] = value;
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture Author',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture Author',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  });
  const result = spawnSync(
    GIT,
    ['-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', '-C', directory, ...args],
    { env, encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(root: string, path: string, content: string | Buffer): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

/** The base's configuration: the router in use, the gate observing at effect level `observing`. */
function configText(): string {
  const record = { date: '2026-01-01', evidence: 'x', decision: 'x' };
  return `${JSON.stringify({
    schemaVersion: 5,
    delivery: {
      stages: [
        { component: 'router', stage: 'required', ...record },
        { component: 'gate', stage: 'observing', ...record },
      ],
    },
    mergeGovernance: { gate: { effectLevel: 'observing' } },
  })}\n`;
}

/** A base whose pin record names one pin, and that pin's tool checkout. */
interface PinPlace {
  readonly base: string;
  readonly tool: string;
}

interface World {
  readonly root: string;
  readonly records: string;
  readonly contract: string;
  readonly working: string;
  readonly list: ReturnType<typeof testSearchList>;
  /** `pin-1`: its commit lacks the query's file, which the base already carries. */
  readonly withoutQuery: PinPlace;
  /** `pin-2`: its commit carries the query's file. */
  readonly withQuery: PinPlace;
  /** `pin-2` again, at a later base tip. */
  readonly withQueryLater: PinPlace;
}

function buildWorld(): World {
  const root = mkdtempSync(join(tmpdir(), 'pinned-gate-confirmation-gegenprobe-'));
  const remote = join(root, 'remote.git');
  const source = join(root, 'source');
  mkdirSync(source);
  git(root, 'init', '-q', '--bare', remote);
  git(source, 'init', '-q');
  write(source, 'notes.txt', 'pinned state\n');
  write(source, '.gitignore', 'packages/keeper-win32-x64/runtime/\n');
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-m', 'pin without the query');
  const pinWithout = git(source, 'rev-parse', 'HEAD');
  git(source, 'tag', '-a', 'pin-1', '-m', 'first pin', pinWithout);
  write(source, CONFIRMATION_COMMAND_PATH, '// the confirmation query of the pinned tool\n');
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-m', 'pin with the query');
  const pinWith = git(source, 'rev-parse', 'HEAD');
  git(source, 'tag', '-a', 'pin-2', '-m', 'second pin', pinWith);
  // Both bases grow from the commit with the query's file: only the pin's commit decides.
  const bases = new Map<string, string>();
  for (const [tag, commit] of [
    ['pin-1', pinWithout],
    ['pin-2', pinWith],
  ] as const) {
    git(source, 'checkout', '-q', '-B', `base-${tag}`, pinWith);
    for (const [path, bytes] of OWN) write(source, path, bytes);
    write(source, PIN_PATH, `${JSON.stringify({ schemaVersion: 1, tag, commit })}\n`);
    write(source, CONFIG_PATH, configText());
    git(source, 'add', '.');
    git(source, 'commit', '-q', '-m', `base of ${tag}`);
    bases.set(tag, git(source, 'rev-parse', 'HEAD'));
  }
  git(source, 'checkout', '-q', '-B', 'base-pin-2-later', bases.get('pin-2')!);
  write(source, 'notes.txt', 'another delivery\n');
  git(source, 'commit', '-q', '-am', 'a later delivery on the base of pin-2');
  const later = git(source, 'rev-parse', 'HEAD');
  git(source, 'remote', 'add', 'origin', remote);
  git(source, 'push', '-q', 'origin', '--all');
  git(source, 'push', '-q', 'origin', '--tags');
  const records = join(root, 'records');
  git(root, 'clone', '-q', '--mirror', remote, records);
  const toolAt = (name: string, commit: string): string => {
    const tool = join(root, name);
    git(root, 'clone', '-q', remote, tool);
    git(tool, '-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', commit);
    write(tool, KEEPER_RUNTIME_PATH, 'invented runtime\n');
    return tool;
  };
  const contract = join(root, 'contract.json');
  write(root, 'contract.json', '{"kind":"contract head stand-in"}\n');
  const working = join(root, 'working');
  mkdirSync(working);
  const toolWith = toolAt('tool-2', pinWith);
  return {
    root,
    records,
    contract,
    working,
    list: testSearchList(join(root, 'private')),
    withoutQuery: { base: bases.get('pin-1')!, tool: toolAt('tool-1', pinWithout) },
    withQuery: { base: bases.get('pin-2')!, tool: toolWith },
    withQueryLater: { base: later, tool: toolWith },
  };
}

// One launch.

const WOULD_MERGE: GateRun = {
  exit: 0,
  line: { outcome: 'observed', decision: { decision: 'would-merge' } },
};

interface Launched {
  /** The expected head of this launch. */
  readonly head: string;
  readonly exit: number;
  readonly lines: readonly Record<string, unknown>[];
  readonly asked: readonly { readonly argv: readonly string[]; readonly tool: string }[];
  /** `gate`, `confirmation` and `enqueue` in the order they happened. */
  readonly events: readonly string[];
  /** The head each enqueue named. */
  readonly enqueued: readonly string[];
}

interface LaunchOptions {
  /** What the pinned gate answers; `would-merge` by default. */
  readonly gate?: GateRun;
  /** The expected head, which the pull request also names; `EXPECTED_HEAD` by default. */
  readonly head?: string;
}

function launchWith(
  world: World,
  place: PinPlace,
  answer: Answer,
  { gate = WOULD_MERGE, head = EXPECTED_HEAD }: LaunchOptions = {},
): Launched {
  const events: string[] = [];
  const enqueued: string[] = [];
  const asked: { argv: readonly string[]; tool: string }[] = [];
  const lines: Record<string, unknown>[] = [];
  const configuration = configText();
  const submitState = () =>
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id: 'PR_kwDOExample0007',
            state: 'OPEN',
            isDraft: false,
            headRefOid: head,
            baseRefName: 'main',
            headRefName: 'claude/topic',
            headRepository: { nameWithOwner: 'o/r' },
            mergeQueueEntry: null,
            baseRef: {
              target: {
                oid: place.base,
                file: { object: { text: configuration, isTruncated: false } },
              },
            },
          },
        },
      },
    });
  const noteWrite = (args: readonly string[]): void => {
    if (!args.includes(`query=${ENQUEUE_MUTATION}`)) return;
    events.push('enqueue');
    enqueued.push(args.find((argument) => argument.startsWith('head='))?.slice(5) ?? '');
  };
  const seams: LauncherSeams = {
    runGh: (args) => {
      noteWrite(args);
      return 0;
    },
    runGhForAnswer: (args) => {
      noteWrite(args);
      const named = args.find((argument) => argument.startsWith('head='))?.slice(5) ?? '';
      return {
        status: 0,
        stdout: JSON.stringify({
          data: { enqueuePullRequest: { mergeQueueEntry: { id: `MQE_${named.slice(0, 8)}` } } },
        }),
      };
    },
    readTarget: () => ({ host: 'github.com', repository: 'o/r' }),
    renderMarkdown: () => {
      throw new Error('nothing is rendered');
    },
    readSubmitState: submitState,
    readAdmissionRuns: () =>
      JSON.stringify({
        total_count: 1,
        workflow_runs: [
          {
            id: 100,
            run_number: 100,
            event: 'pull_request',
            path: '.github/workflows/ci.yml',
            status: 'completed',
            head_sha: head,
            head_branch: 'claude/topic',
            head_repository: { full_name: 'o/r' },
            pull_requests: [{ number: 7 }],
            html_url: 'https://github.com/o/r/actions/runs/100',
          },
        ],
      }),
    readRunJobs: () =>
      JSON.stringify({
        total_count: 1,
        jobs: [{ name: 'ci-gate', status: 'completed', conclusion: 'success' }],
      }),
    // No required workflow in the active rules: the wait for it reads nothing more.
    readActiveRules: () => '[]',
    readRepository: () => {
      throw new Error('no required workflow, no repository read');
    },
    readPullRequestRuns: () => {
      throw new Error('no required workflow, no run read');
    },
    sleep: () => undefined,
    now: () => 0,
    readMergingAccount: () => ({ name: 'Ada Example', login: 'ada-example' }),
    say: () => undefined,
    workingFolder: world.working,
    temporaryRoot: join(world.working, 'launcher-tmp'),
    runGate: () => {
      events.push('gate');
      return gate;
    },
    runConfirmation: (argv, tool) => {
      events.push('confirmation');
      asked.push({ argv: [...argv], tool });
      if (answer === 'throws') throw new Error('the query broke');
      return answer;
    },
    line: (value) => void lines.push(value),
  };
  const input: LauncherInput = {
    number: '7',
    expectedHead: head,
    repository: world.records,
    contract: world.contract,
    green: 'c'.repeat(64),
    tool: place.tool,
    precedingTool: null,
    git: GIT,
    gh: join(world.root, 'gh-stand-in'),
  };
  let exit: number;
  try {
    exit = launch(input, world.list, seams, new Map(OWN));
  } catch (error) {
    exit = -1;
    lines.push({ thrown: error instanceof Error ? `${error.name}: ${error.message}` : 'unknown' });
  }
  return { head, exit, lines, asked, events, enqueued };
}

/**
 * Claim 4: whatever the query answered, the launcher submitted exactly once and says so; its line's
 * `confirmation` is the expected value, or one of the alternatives where the contract is open.
 */
function assertSubmitted(
  launched: Launched,
  confirmation: ConfirmationCheck,
  ...alternatives: ConfirmationCheck[]
): void {
  const detail = JSON.stringify(launched.lines);
  assert.equal(launched.exit, 0, detail);
  assert.deepEqual(launched.enqueued, [launched.head], detail);
  assert.equal(launched.lines.length, 1, detail);
  const line = launched.lines[0]!;
  assert.equal(line.launcher, 'submitted', detail);
  assert.ok(Object.hasOwn(line, 'confirmation'), `the line has no confirmation field: ${detail}`);
  if (alternatives.length === 0) assert.deepEqual(line.confirmation, confirmation, detail);
  else
    assert.ok(
      [confirmation, ...alternatives].some((one) => isDeepStrictEqual(line.confirmation, one)),
      detail,
    );
}

/** Whether two paths name the same file or folder. */
function samePlace(left: string, right: string): boolean {
  const a = realpathSync.native(left);
  const b = realpathSync.native(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * README: `temrax verify confirmation --repository <dir> --base <commit> --head <commit> --contract
 * <file> [--git <file>]`; "Options are an allow-list: `--name value` [...] repeated options [...] are
 * refused".
 */
const QUERY_OPTIONS: readonly string[] = [
  '--repository',
  '--base',
  '--head',
  '--contract',
  '--git',
];

/** The options of one query: `verify confirmation`, then pairs of documented options, none twice. */
function queryOptions(argv: readonly string[]): Map<string, string> {
  const shown = JSON.stringify(argv);
  const at = argv.indexOf('verify');
  assert.ok(at >= 0 && argv[at + 1] === 'confirmation', `not verify confirmation: ${shown}`);
  const rest = argv.slice(at + 2);
  assert.equal(rest.length % 2, 0, `not name and value pairs: ${shown}`);
  const options = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const name = rest[index]!;
    assert.ok(QUERY_OPTIONS.includes(name), `an undocumented option ${name}: ${shown}`);
    assert.ok(!options.has(name), `a repeated option ${name}: ${shown}`);
    options.set(name, rest[index + 1]!);
  }
  return options;
}

/**
 * Claim 2: self-hosting.md, "the launcher asks the pinned `temrax verify confirmation` whether the
 * head's predicted merge is confirmed under the contract: the base tip, the expected head, [...] and
 * the contract"; README, "Git and the tools are fully qualified paths". The repository is the
 * records repository, as the README says of `confirm`: it "holds both commits".
 */
function assertAskedFor(world: World, place: PinPlace, launched: Launched): void {
  assert.equal(launched.asked.length, 1, 'the query was not asked exactly once');
  const { argv, tool } = launched.asked[0]!;
  const options = queryOptions(argv);
  assert.equal(options.get('--base'), place.base, 'the base tip');
  assert.equal(options.get('--head'), launched.head, 'the expected head');
  const contract = options.get('--contract');
  assert.ok(contract !== undefined && samePlace(contract, world.contract), 'the contract');
  const git = options.get('--git');
  assert.ok(git !== undefined && samePlace(git, GIT), 'Git');
  const repository = options.get('--repository');
  assert.ok(
    repository !== undefined && samePlace(repository, world.records),
    'the records repository',
  );
  assert.ok(samePlace(tool, place.tool), `not asked in the pinned tool's checkout: ${tool}`);
}

const OTHER_HEAD = 'b'.repeat(40);

test('the launcher records the pinned confirmation query and enqueues whatever it answers', async (t) => {
  const world = buildWorld();
  t.after(() => rmSync(world.root, { recursive: true, force: true }));
  const query = { command: 'verify', operation: 'confirmation' };
  // Stand-in answers name the question asked, as the query does in `subject`.
  const confirmedFor = (asked: Question): GateRun => ({
    exit: 0,
    line: {
      ...query,
      exit: 0,
      outcome: 'confirmed',
      subject: { ...asked, tree: MERGE_TREE },
      approvals: [FIRST],
    },
  });
  const first: Question = { base: world.withQuery.base, head: EXPECTED_HEAD };
  const later: Question = { base: world.withQueryLater.base, head: OTHER_HEAD };
  const confirmedAnswer = confirmedFor(first);
  const missingAnswer: GateRun = {
    exit: 1,
    line: {
      ...query,
      exit: 1,
      outcome: 'unconfirmed',
      reason: 'confirmation_missing',
      subject: { ...first, tree: MERGE_TREE },
      approvals: [],
    },
  };

  // Claim 1: "A pin without the query's file `packages/cli/src/verify-confirm.ts` is not asked; the
  // line says `pin_unsupported`." The base carries the file; the pin's commit does not.
  await t.test('a pin without the query file is not asked and says pin_unsupported', () => {
    const launched = launchWith(world, world.withoutQuery, confirmedAnswer);
    assert.equal(launched.asked.length, 0, 'the query was asked for a pin without its file');
    assertSubmitted(launched, { status: 'pin_unsupported' });
  });
  await t.test('the twin pin with the query file is asked', () => {
    const launched = launchWith(world, world.withQuery, confirmedAnswer);
    assert.equal(launched.asked.length, 1, 'the query was not asked exactly once');
    assertSubmitted(launched, { status: 'confirmed', approvals: [FIRST] });
  });

  // Claim 2, with a twin at another base tip and another expected head.
  await t.test(
    'the query is asked with the base tip, the expected head, the contract and Git',
    () => {
      const launched = launchWith(world, world.withQuery, confirmedAnswer);
      assertAskedFor(world, world.withQuery, launched);
      assertSubmitted(launched, { status: 'confirmed', approvals: [FIRST] });
    },
  );
  await t.test('the twin at a later base tip and another head is asked for those', () => {
    const launched = launchWith(world, world.withQueryLater, confirmedFor(later), {
      head: OTHER_HEAD,
    });
    assertAskedFor(world, world.withQueryLater, launched);
    assertSubmitted(launched, { status: 'confirmed', approvals: [FIRST] });
  });
  // "An answer counts only as the answer to the question asked": the first question's answer,
  // given to the later question, is no answer to it.
  await t.test('the answer to the first question, given to the later one, is failed', () => {
    const launched = launchWith(world, world.withQueryLater, confirmedAnswer, {
      head: OTHER_HEAD,
    });
    assertAskedFor(world, world.withQueryLater, launched);
    assertSubmitted(launched, { status: 'failed', refusal: null });
  });

  // "Before the enqueue, after the gate's judgement, the launcher asks".
  await t.test('the query is asked after the gate ran and before the enqueue', () => {
    const launched = launchWith(world, world.withQuery, confirmedAnswer);
    assert.deepEqual(launched.events, ['gate', 'confirmation', 'enqueue']);
  });

  // Claims 3 and 4: each answer maps to its recorded status, and none stops the enqueue.
  for (const { name, intended, answer, refusalOpen } of answerCases(first)) {
    await t.test(`answer: ${name}`, (st) => {
      const expected = expectedConfirmation(answer, first);
      assert.equal(expected.status, intended, 'the oracle disagrees with the case it probes');
      const launched = launchWith(world, world.withQuery, answer);
      assert.equal(launched.asked.length, 1, 'the query was not asked exactly once');
      if (refusalOpen === undefined) assertSubmitted(launched, expected);
      else {
        assertSubmitted(
          launched,
          { status: 'failed', refusal: refusalOpen },
          { status: 'failed', refusal: null },
        );
        st.diagnostic(`left open, recorded: ${JSON.stringify(launched.lines[0]?.confirmation)}`);
      }
    });
  }

  // "While the gate observes, no answer stops the enqueue", the gate's own answer included.
  const gates: readonly [string, GateRun][] = [
    [
      'would-block',
      { exit: 0, line: { outcome: 'observed', decision: { decision: 'would-block' } } },
    ],
    ['cannot start', { exit: null, line: { error: 'the gate could not be started' } }],
  ];
  for (const [gateName, gate] of gates) {
    await t.test(`a gate that answers ${gateName}: a missing confirmation is recorded`, () => {
      const launched = launchWith(world, world.withQuery, missingAnswer, { gate });
      assert.equal(launched.asked.length, 1, 'the query was not asked exactly once');
      assertSubmitted(launched, { status: 'missing', reason: 'confirmation_missing' });
    });
  }
});
