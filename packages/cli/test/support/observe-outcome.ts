// Projects with sessions, marks and landings for the tests of `temrax observe` and its outcomes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import type { ObservationReport } from '@temrax/observer';
import { canonicalGovernanceText, parseGovernanceRecord } from '@temrax/schema/governance';
import { fixtureObject } from '../../../telemetry/test/support.ts';
import { run } from '../../src/cli.ts';
import { EXIT } from '../../src/outcome.ts';
import { placesOf } from '../../src/places.ts';
import { markCaller } from '../../src/session-mark.ts';
import { git, SESSION_CANARY } from './observed.ts';
import { dataOf } from './page.ts';
import { store } from './timing-pull.ts';
import { makeWorld, MODEL, type World } from './world.ts';

export const PULL = 3;

export const digest = (digit: string) => digit.repeat(64);

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export type Gate = 'tests' | 'tests + review' | 'red';

export function put(file: string, text: string): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

export function commit(folder: string, at: string, file: string, message: string): string {
  put(join(folder, file), `${message}\n`);
  git(folder, at, 'add', '--', file);
  git(folder, at, 'commit', '--quiet', '--no-gpg-sign', '-m', message);
  return git(folder, null, 'rev-parse', 'HEAD');
}

export function decisionText(gate: Gate, subject: object): string {
  const record = fixtureObject('decision-212.json');
  const open = gate !== 'red';
  Object.assign(record, {
    decision: open ? 'merge' : 'block',
    effectLevel: 'required',
    disclosures: [],
    subject,
    reasons: open ? [] : [{ code: 'verify_missing', role: null, surface: null, record: null }],
  });
  if (gate !== 'tests + review') record.required.assignments = [];
  record.inputs.verify = open ? digest('d') : null;
  record.inputs.verdicts = gate === 'tests + review' ? [digest('e')] : [];
  return canonicalGovernanceText(parseGovernanceRecord(JSON.stringify(record), 'gate-decision'));
}

/**
 * One change on the main line as a fast-forward, with the stored records of its delivery. The
 * session that made it in its own worktree is recorded unless `session` is false.
 */
export function project(t: TestContext, gate: Gate, session = true) {
  const world = makeWorld(t);
  const repository = join(world.root, 'project');
  mkdirSync(repository);
  git(repository, null, 'init', '--quiet', '--initial-branch=main');
  put(join(repository, 'temrax.config.json'), '{"schemaVersion":2}\n');
  git(repository, null, 'add', '--', 'temrax.config.json');
  const base = commit(repository, '2030-01-01T00:00:00Z', 'README.md', 'Start');
  const worktree = join(world.root, 'change');
  git(
    repository,
    '2030-01-02T02:59:00Z',
    ...['worktree', 'add', '--quiet', '-b', 'fix/total', worktree],
  );
  commit(worktree, '2030-01-02T03:00:05Z', 'test.txt', 'Show the wrong total (#8)');
  const head = commit(worktree, '2030-01-02T03:00:10Z', 'total.txt', 'Fix the total');
  const tree = git(worktree, null, 'rev-parse', 'HEAD^{tree}');
  const subject = { repository: 'toy-org/toy-repo', pullRequest: PULL, base, head, tree };
  store(repository, 'decisions', [decisionText(gate, subject)], '2030-01-02T03:00:15Z');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);

  const result = Object.assign(fixtureObject('verify-result-v1.json'), { candidate: head });
  if (!session) return { world, repository, worktree, result };
  const folder = realpathSync.native(worktree);
  const transcript = readFileSync(
    new URL('../../../telemetry/test/fixtures/claude-transcript-2.1.334.jsonl', import.meta.url),
    'utf8',
  );
  put(
    join(
      world.home,
      ...['.claude', 'projects', folder.replace(/[^A-Za-z0-9]/gu, '-'), `${SESSION_CANARY}.jsonl`],
    ),
    transcript
      .replaceAll('example-session-1', SESSION_CANARY)
      .replaceAll('example-model-a', MODEL)
      .replaceAll('"output_tokens":40,', '"output_tokens":400000,')
      .replaceAll('"/work/example-project"', JSON.stringify(folder)),
  );
  return { world, repository, worktree, result };
}

export function delivered(t: TestContext, gate: Gate) {
  const { world, repository, result } = project(t, gate);
  const results = dirname(
    put(join(world.root, 'results', 'verify-result.json'), JSON.stringify(result)),
  );
  const root = join(world.root, 'observations');
  mkdirSync(root);
  return async () => {
    const args = ['--repository', repository, '--root', root, '--verify-results', results];
    assert.equal(await run(['observe', ...args], world.host), EXIT.passed);
    const line = JSON.parse(world.lines.at(-1)!);
    const report: ObservationReport = JSON.parse(
      readFileSync(resolve(root, line.reportJson), 'utf8'),
    );
    return { line, report, markdown: readFileSync(line.report, 'utf8') };
  };
}

/** Types `temrax observe` in a folder; the answer is the line for programs and the last sentence. */
export async function typed(
  t: TestContext,
  world: World,
  folder: string,
  variables = {},
  options: readonly string[] = [],
) {
  const before = process.cwd();
  t.after(() => process.chdir(before));
  process.chdir(folder);
  const environment = { ...world.host.environment, ...variables };
  const exit = await run(['observe', ...options], { ...world.host, environment });
  process.chdir(before);
  return {
    exit,
    line: JSON.parse(world.lines.at(-1)!),
    sentence: world.output.stderr.trimEnd().split('\n').at(-1),
  };
}

/**
 * A session that began in a folder and answered at these minutes with this much output. The
 * user asked for each answer 20 seconds before.
 */
export function sessionElsewhere(
  world: World,
  answers: Readonly<Record<string, number>>,
  session = SESSION_CANARY,
  folder = join(world.root, 'elsewhere'),
) {
  const lines = readFileSync(
    new URL('../../../telemetry/test/fixtures/claude-transcript-2.1.334.jsonl', import.meta.url),
    'utf8',
  ).split('\n');
  const [question, line] = lines;
  const entries = Object.entries(answers).flatMap(([minute, tokens]) => {
    const asked = new Date(Date.parse(`2030-01-02T${minute}:00Z`) - 20_000).toISOString();
    const from = { sessionId: session, cwd: folder, timestamp: asked };
    const prompt = { ...JSON.parse(question!), ...from };
    const entry = JSON.parse(line!);
    Object.assign(entry, {
      sessionId: session,
      cwd: folder,
      timestamp: `2030-01-02T${minute}:00.000Z`,
      requestId: `request-${minute}`,
    });
    Object.assign(entry.message, {
      id: `message-${minute}`,
      model: MODEL,
      stop_reason: 'end_turn',
    });
    // Only the output costs something.
    const answer = JSON.stringify(entry, (key, value) =>
      typeof value === 'number' ? (key === 'output_tokens' ? tokens : 0) : value,
    );
    return [JSON.stringify(prompt), answer];
  });
  return put(
    join(
      ...[world.home, '.claude', 'projects', folder.replace(/[^A-Za-z0-9]/gu, '-')],
      `${session}.jsonl`,
    ),
    entries.join('\n') + '\n',
  );
}

/** Changes that land on the main line, and sessions that leave marks while they work on them. */
export function changes(world: World, repository: string) {
  const main = () => git(repository, null, 'rev-parse', 'refs/remotes/origin/main');
  const land = (worktree: string, at: string, title: string, ...parents: string[]) => {
    const tree = git(worktree, null, 'rev-parse', 'HEAD^{tree}');
    const before = [main(), ...parents].flatMap((parent) => ['-p', parent]);
    const landed = git(repository, at, 'commit-tree', tree, ...before, '-m', title);
    git(repository, null, 'update-ref', 'refs/remotes/origin/main', landed);
  };
  return {
    main,
    mark(folder: string, minute: string, session = SESSION_CANARY) {
      const environment = { ...world.host.environment, CLAUDE_CODE_SESSION_ID: session };
      const now = () => new Date(`2030-01-02T${minute}:30Z`);
      return markCaller({ ...world.host, environment, now }, [
        ...['verify', 'run', '--repository', folder],
      ]);
    },
    change(name: string, at: string, from = 'main') {
      const worktree = join(world.root, name);
      git(repository, at, ...['worktree', 'add', '--quiet', '-b', name, worktree], from);
      commit(worktree, at, `${name}.txt`, `Change ${name}`);
      return worktree;
    },
    squash: (worktree: string, at: string, pull: number) =>
      land(worktree, at, `Land it (#${pull})`),
    /** The preset button on GitHub: the branch lands as it is, below a merge commit. */
    merge: (worktree: string, at: string, pull: number) =>
      land(
        ...[worktree, at, `Merge pull request #${pull} from toy-org/branch`],
        git(worktree, null, 'rev-parse', 'HEAD'),
      ),
  };
}

export async function reported(t: TestContext, world: World, repository: string) {
  const { exit, line } = await typed(t, world, repository);
  assert.equal(exit, EXIT.passed);
  const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
  const store = join(placesOf(world.home).state, 'observation', place!);
  const file = resolve(store, line.reportJson);
  const report: ObservationReport = JSON.parse(readFileSync(file, 'utf8'));
  return { line, report };
}

/** The author's cost and the architect's by change, and the cost that no change holds. */
export const costsOf = ({ deliveries, figures }: ObservationReport) => ({
  ...Object.fromEntries(
    deliveries.flatMap(({ delivery, cost, costByPart: { worker, architect } }) =>
      cost.valued ? [[delivery, [Number(worker?.maxUsd), Number(architect?.maxUsd)]]] : [],
    ),
  ),
  none: Number(figures.unattributed.maxUsd),
});

export const OUTPUT = 100_000;

/** The price of so many answers of that size, at 0.50 USD per million. */
export const priceOf = (answers: number) => (answers * OUTPUT * 0.5) / 1e6;

/** Sessions, branches and landings on GitHub by hand, before and after somebody fetched the heads. */
export function byHand(t: TestContext) {
  const { world, repository } = project(t, 'tests', false);
  const own = changes(world, repository);
  const at = (minute: string) => `2030-01-02T${minute}:00Z`;
  git(repository, null, 'reset', '--quiet', '--hard', 'refs/remotes/origin/main');
  const records: string[] = [];
  let stored: string | undefined;
  return {
    ...own,
    at,
    world,
    repository,
    session: (digit: number) => `1f2e3d4c-0000-4000-8000-00000000030${digit}`,
    says: (session: string, answers: Readonly<Record<string, number>>) =>
      sessionElsewhere(
        world,
        Object.fromEntries(Object.entries(answers).map(([when, count]) => [when, count * OUTPUT])),
        session,
      ),
    /** A branch from the main line whose one commit writes this file. */
    writes(name: string, minute: string, file: string, text: string) {
      const worktree = join(world.root, name);
      const add = ['worktree', 'add', '--quiet', '-b', name, worktree, own.main()];
      git(repository, at(minute), ...add);
      commit(worktree, at(minute), file, text);
      return worktree;
    },
    fetched(pull: number, folder: string, revision = 'HEAD') {
      const head = git(folder, null, 'rev-parse', revision);
      git(repository, null, 'update-ref', `refs/pull/${pull}/head`, head);
    },
    /** The gate decides about the head of a folder, on the main line of this moment. */
    decided(pullRequest: number, folder: string, minute: string, gate: Gate = 'tests') {
      const [head, tree] = git(folder, null, 'rev-parse', 'HEAD', 'HEAD^{tree}').split('\n');
      const subject = { repository: 'toy-org/toy-repo', pullRequest, base: own.main(), head, tree };
      records.push(decisionText(gate, subject));
      stored = store(repository, 'decisions', records, at(minute), stored);
    },
    /** One commit on the main line, as GitHub writes it for a branch that main moved away from. */
    landed(message: string, minute: string, branch: string, ...parents: string[]) {
      const [tree] = git(repository, null, 'merge-tree', '--write-tree', own.main(), branch).split(
        '\n',
      );
      const over = [own.main(), ...parents].flatMap((parent) => ['-p', parent]);
      const commit = git(repository, at(minute), 'commit-tree', tree!, ...over, '-m', message);
      git(repository, null, 'update-ref', 'refs/remotes/origin/main', commit);
    },
    remove(folder: string) {
      const branch = git(folder, null, 'rev-parse', '--abbrev-ref', 'HEAD');
      git(repository, null, 'worktree', 'remove', '-f', folder);
      git(repository, null, 'branch', '--quiet', '-D', branch);
    },
    report: async () => (await reported(t, world, repository)).report,
    /** Whether the page says that a change may be missing. */
    missing: async () => {
      assert.equal(await run(['ui', '--no-open', '--repository', repository], world.host), 0);
      return dataOf(readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8')).cost!.unnamed;
    },
    costs: async () => costsOf((await reported(t, world, repository)).report),
  };
}

/** The changes that say that a part of their work may be missing. */
export const doubted = ({ deliveries }: ObservationReport) =>
  deliveries
    .filter(({ coverage }) => coverage.gapEvents['attribution/missing_source'])
    .map(({ delivery }) => delivery);
