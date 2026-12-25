import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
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
import {
  git as gitIn,
  NAME as REVIEWED_IN,
  onPlatform,
  PULL as REVIEWED,
} from './review-platform.ts';
import { store } from './timing-pull.ts';
import { makeWorld, MODEL, type World } from './world.ts';

export const PULL = 3;
export const GITHUB = 'https://github.com/';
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
    const report: ObservationReport = JSON.parse(readFileSync(join(root, line.reportJson), 'utf8'));
    return { line, report, markdown: readFileSync(join(root, line.report), 'utf8') };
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

/** One reviewed pull request whose own commit is on the main line, with its stored decision. */
export async function reviewed(
  t: TestContext,
  origin: string | null = `${GITHUB}${REVIEWED_IN}.git`,
) {
  const p = onPlatform(t);
  const { repository, base, candidate: head } = p.world;
  assert.equal(await run(p.args('run'), p.host), EXIT.passed, JSON.stringify(p.last()));
  const line = p.last();
  const tree = gitIn(repository, ['rev-parse', `${head}^{tree}`]);
  const subject = { repository: REVIEWED_IN, pullRequest: REVIEWED, base, head, tree };
  function land(clone: string) {
    store(clone, 'decisions', [decisionText('tests + review', subject)]);
    gitIn(clone, ['update-ref', 'refs/remotes/origin/main', head]);
  }
  land(repository);
  if (origin !== null) gitIn(repository, ['remote', 'add', 'origin', origin]);
  /** Another clone on this computer, with the same commits and its own landing. */
  function cloneTo(name: string, address: string | null) {
    const clone = join(p.world.root, name);
    gitIn(p.world.root, ['clone', '--quiet', repository, clone]);
    if (address !== null) gitIn(clone, ['remote', 'set-url', 'origin', address]);
    land(clone);
    return clone;
  }
  const root = join(p.world.root, 'observations');
  mkdirSync(root);
  /** What a new store of its own shows, collected with `options`. */
  async function collected(options: readonly string[] = [], clone = repository) {
    const store = mkdtempSync(join(root, 'store-'));
    const answer = await typed(t, p.world, clone, {}, ['--root', store, ...options]);
    assert.equal(answer.exit, EXIT.passed, JSON.stringify(answer.line));
    const text = readFileSync(join(store, answer.line.reportJson), 'utf8');
    const report: ObservationReport = JSON.parse(text);
    const [router] = report.run!.sources.filter(({ adapter }) => adapter === 'router-result');
    /** Router results read, those waited for, and the usages with an amount at the change. */
    const counts = [
      router?.read ?? 0,
      report.run!.routerResultsAwaitingBinding,
      report.deliveries.reduce((sum, { cost }) => sum + cost.valued, 0),
    ];
    return { ...answer, report, counts };
  }
  const own = placesOf(p.world.home).routerResults;
  return { p, line, repository, subject, collected, cloneTo, own };
}

/** Another project of this user. Its identity has nothing in common with this one. */
export const STRANGER = { schemaVersion: 1, name: digest('1'), folder: digest('2') };

/** Puts a changed copy of a kept job beside it, as another run would keep its own. */
export function keepAnother(own: string, kept: string, candidate: string | null, project: object) {
  const job = randomUUID();
  const read = (name: string) => JSON.parse(readFileSync(join(own, kept, name), 'utf8'));
  const result = { ...read('result.json'), job };
  if (candidate !== null) result.binding.candidate = candidate;
  const text = JSON.stringify(result);
  const record = read('job-record.json');
  Object.assign(record.record, { job, result: sha256(text) });
  put(join(own, job, 'result.json'), text);
  put(join(own, job, 'job-record.json'), JSON.stringify(record));
  put(join(own, job, 'project.json'), JSON.stringify(project));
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
  const land = (worktree: string, at: string, pull: number, ...parents: string[]) => {
    const tree = git(worktree, null, 'rev-parse', 'HEAD^{tree}');
    const before = [main(), ...parents].flatMap((parent) => ['-p', parent]);
    const landed = git(repository, at, 'commit-tree', tree, ...before, '-m', `Land it (#${pull})`);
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
    squash: (worktree: string, at: string, pull: number) => land(worktree, at, pull),
    /** The branch lands as it is, below a merge commit. */
    merge: (worktree: string, at: string, pull: number) =>
      land(worktree, at, pull, git(worktree, null, 'rev-parse', 'HEAD')),
  };
}

export async function reported(t: TestContext, world: World, repository: string) {
  const { exit, line } = await typed(t, world, repository);
  assert.equal(exit, EXIT.passed);
  const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
  const store = join(placesOf(world.home).state, 'observation', place!);
  const file = join(store, line.reportJson);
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

/** The changes as the finished page holds them, and its usage without one. */
export async function pageOf(world: World, repository: string) {
  const exit = await run(['ui', '--no-open', '--repository', repository], world.host);
  assert.equal(exit, EXIT.passed);
  const { cost } = dataOf(readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8'));
  return { outcomes: cost!.outcomes, unbound: cost!.unbound };
}
