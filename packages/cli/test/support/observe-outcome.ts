// Projects with sessions, marks and landings for the tests of `temrax observe` and its outcomes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import type { ObservationReport } from '@temrax/observer';
import type { DeliveryProof } from '@temrax/schema/governance';
import { canonicalJson } from '@temrax/verify';
import { canonicalGovernanceText, parseGovernanceRecord } from '@temrax/schema/governance';
import { testGit } from '../../../supervisor/test/support/real-git.ts';
import { fixtureObject } from '../../../telemetry/test/support.ts';
import { run } from '../../src/cli.ts';
import { EXIT } from '../../src/outcome.ts';
import { placesOf } from '../../src/places.ts';
import { markCaller } from '../../src/session-mark.ts';
import { git, SESSION_CANARY } from './observed.ts';
import { dataOf } from './page.ts';
import { makeHost, MODEL, type World } from './world.ts';

export const PULL = 3;

export const digest = (digit: string) => digit.repeat(64);

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export type Gate = 'tests' | 'tests + review' | 'red';

export function proofFor(
  { base, head, tree }: DeliveryProof['subject'],
  reviewed = false,
): DeliveryProof {
  return {
    schemaVersion: 1,
    kind: 'delivery-proof',
    subject: { base, head, tree },
    verify: digest('d'),
    review: reviewed ? { request: true } : null,
    criteria: [
      {
        id: 'total',
        in: null,
        text: 'The total is correct',
        expected: '2',
        state: 'proven',
        by: 'test',
        reason: null,
        named: 'before',
        changed: null,
      },
    ],
    none: null,
    unreadable: 0,
  };
}
export function storeProof(
  repository: string,
  subject: DeliveryProof['subject'],
  reviewed = false,
) {
  storeFast(
    repository,
    'proofs',
    [canonicalJson(proofFor(subject, reviewed))],
    '2030-01-02T03:00:15Z',
  );
}

const CLAUDE_TRANSCRIPT = readFileSync(
  new URL('../../../telemetry/test/fixtures/claude-transcript-2.1.334.jsonl', import.meta.url),
  'utf8',
);
const [CLAUDE_QUESTION, CLAUDE_ANSWER] = CLAUDE_TRANSCRIPT.split('\n');
const CLAUDE_QUESTION_OBJ = JSON.parse(CLAUDE_QUESTION!);
const CLAUDE_ANSWER_OBJ = JSON.parse(CLAUDE_ANSWER!);

export function put(file: string, text: string): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

function commitQuiet(folder: string, at: string, file: string, message: string): void {
  put(join(folder, file), `${message}\n`);
  git(folder, at, 'add', '--', file);
  git(folder, at, 'commit', '--quiet', '--no-gpg-sign', '-m', message);
}

export function commit(folder: string, at: string, file: string, message: string): string {
  commitQuiet(folder, at, file, message);
  return git(folder, null, 'rev-parse', 'HEAD');
}

const gitEpoch = (at: string) => `${Math.floor(Date.parse(at) / 1000)} +0000`;
const utf8Bytes = (text: string) => Buffer.byteLength(text, 'utf8');

function fastImport(repository: string, script: string): void {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  );
  execFileSync(testGit, ['fast-import', '--quiet', '--force'], {
    cwd: repository,
    env: {
      ...env,
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
    input: script,
    encoding: 'utf8',
    windowsHide: true,
  });
}

function commitBlock(
  ref: string,
  at: string,
  message: string,
  options: {
    readonly from?: string;
    readonly merge?: string;
    readonly mark?: number;
    readonly deleteAll?: boolean;
    readonly files: Readonly<Record<string, string>>;
  },
): string {
  const stamp = gitEpoch(at);
  const parts = [
    `commit ${ref}\n`,
    ...(options.mark === undefined ? [] : [`mark :${options.mark}\n`]),
    `author Toy Author <toy@example.invalid> ${stamp}\n`,
    `committer Toy Author <toy@example.invalid> ${stamp}\n`,
    `data ${utf8Bytes(message)}\n${message}\n`,
    ...(options.from === undefined ? [] : [`from ${options.from}\n`]),
    ...(options.merge === undefined ? [] : [`merge ${options.merge}\n`]),
    ...(options.deleteAll ? ['deleteall\n'] : []),
  ];
  for (const [path, text] of Object.entries(options.files)) {
    parts.push(`M 100644 inline ${path}\ndata ${utf8Bytes(text)}\n${text}\n`);
  }
  return parts.join('');
}

/** Writes all `records` to `refs/temrax/<ref>` in one `git fast-import` process. */
export function storeFast(
  repository: string,
  ref: string,
  records: readonly string[],
  at = '2030-01-02T00:00:00Z',
  hasParent = false,
): void {
  const fullRef = `refs/temrax/${ref}`;
  const files: Record<string, string> = {};
  for (const text of records) files[sha256(text)] = text;
  fastImport(
    repository,
    commitBlock(fullRef, at, 'toy record', {
      from: hasParent ? `${fullRef}^0` : undefined,
      deleteAll: true,
      files,
    }) + 'done\n',
  );
}

export interface UnmarkedStep {
  readonly at: string;
  readonly file: string;
  readonly message: string;
}

/** Creates an unmarked branch (no worktree checkout) in one `git fast-import` process. */
export function unmarkedBranch(
  repository: string,
  name: string,
  steps: readonly UnmarkedStep[],
  from = 'refs/remotes/origin/main',
): string {
  const ref = `refs/heads/${name}`;
  let script = '';
  for (const [index, step] of steps.entries()) {
    script += commitBlock(ref, step.at, step.message, {
      from: index === 0 ? `${from}^0` : undefined,
      files: { [step.file]: `${step.message}\n` },
    });
  }
  fastImport(repository, script + 'done\n');
  return ref;
}

/** Creates an unmarked branch and lands it on `refs/remotes/origin/main` in one `git fast-import`. */
export function landUnmarked(
  repository: string,
  name: string,
  steps: readonly UnmarkedStep[],
  landing: { readonly at: string; readonly title: string; readonly merge?: boolean },
  from = 'refs/remotes/origin/main',
): void {
  const ref = `refs/heads/${name}`;
  const files: Record<string, string> = {};
  let script = '';
  for (const [index, step] of steps.entries()) {
    files[step.file] = `${step.message}\n`;
    script += commitBlock(ref, step.at, step.message, {
      from: index === 0 ? `${from}^0` : undefined,
      mark: index === steps.length - 1 ? 1 : undefined,
      files: { [step.file]: `${step.message}\n` },
    });
  }
  script += commitBlock('refs/remotes/origin/main', landing.at, landing.title, {
    from: 'refs/remotes/origin/main^0',
    merge: landing.merge ? ':1' : undefined,
    files,
  });
  fastImport(repository, script + 'done\n');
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

interface ProjectTemplate {
  readonly project: string;
  readonly change: string;
  readonly base: string;
  readonly head: string;
}

let templateRoot: string | undefined;
const projectTemplates = new Map<string, ProjectTemplate>();

function ensureTemplateRoot(): string {
  if (templateRoot === undefined) {
    templateRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-obs-tpl-')));
    const root = templateRoot;
    process.once('exit', () => {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of process-level test templates.
      }
    });
  }
  return templateRoot;
}

function projectTemplate(gate: Gate, resetMain: boolean): ProjectTemplate {
  const key = `${gate}:${resetMain ? 'reset' : 'worktree'}`;
  const existing = projectTemplates.get(key);
  if (existing !== undefined) return existing;
  const folder = join(ensureTemplateRoot(), key.replace(/[^A-Za-z0-9-]/gu, '_'));
  mkdirSync(folder, { recursive: true });
  const repository = join(folder, 'project');
  mkdirSync(repository);
  git(repository, null, 'init', '--quiet', '--initial-branch=main');
  put(join(repository, 'temrax.config.json'), '{"schemaVersion":2}\n');
  git(repository, null, 'add', '--', 'temrax.config.json');
  const base = commit(repository, '2030-01-01T00:00:00Z', 'README.md', 'Start');
  const worktree = join(folder, 'change');
  git(
    repository,
    '2030-01-02T02:59:00Z',
    ...['worktree', 'add', '--quiet', '-b', 'fix/total', worktree],
  );
  commitQuiet(worktree, '2030-01-02T03:00:05Z', 'test.txt', 'Show the wrong total (#8)');
  const head = commit(worktree, '2030-01-02T03:00:10Z', 'total.txt', 'Fix the total');
  const tree = git(worktree, null, 'rev-parse', 'HEAD^{tree}');
  const subject = { repository: 'toy-org/toy-repo', pullRequest: PULL, base, head, tree };
  storeFast(repository, 'decisions', [decisionText(gate, subject)], '2030-01-02T03:00:15Z');
  // The by-hand histories below start before this clone stored proofs.
  if (!resetMain && gate !== 'red') storeProof(repository, subject, gate === 'tests + review');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
  if (resetMain) {
    git(repository, null, 'worktree', 'remove', '-f', worktree);
    git(repository, null, 'reset', '--quiet', '--hard', 'refs/remotes/origin/main');
  } else {
    // Drop template-specific pointer files so each copy writes fresh paths without Windows hidden-file EPERM.
    rmSync(join(worktree, '.git'), { force: true });
    rmSync(join(repository, '.git', 'worktrees', 'change', 'gitdir'), { force: true });
  }
  const built = { project: repository, change: worktree, base, head };
  projectTemplates.set(key, built);
  return built;
}

function lightWorld(t: TestContext, repository: string, base: string, candidate: string): World {
  const host = makeHost(t);
  return {
    ...host,
    repository,
    base,
    candidate,
    file(name, content) {
      const path = join(host.root, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
      return path;
    },
    listing(folder) {
      const found: string[] = [];
      const walk = (current: string) => {
        for (const name of readdirSync(current)) {
          const path = join(current, name);
          found.push(relative(folder, path));
          if (statSync(path).isDirectory()) walk(path);
        }
      };
      walk(folder);
      return found.sort();
    },
  };
}

const posixPath = (path: string) => path.replaceAll('\\', '/');

/**
 * One change on the main line as a fast-forward, with the stored records of its delivery. The
 * session that made it in its own worktree is recorded unless `session` is false.
 */
export function project(t: TestContext, gate: Gate, session = true, resetMain = false) {
  const tpl = projectTemplate(gate, resetMain);
  const world = lightWorld(t, '', tpl.base, tpl.head);
  const repository = join(world.root, 'project');
  const worktree = join(world.root, 'change');
  cpSync(tpl.project, repository, { recursive: true });
  if (!resetMain) {
    cpSync(tpl.change, worktree, { recursive: true });
    const changeGitDir = join(repository, '.git', 'worktrees', 'change');
    writeFileSync(join(worktree, '.git'), `gitdir: ${posixPath(changeGitDir)}\n`);
    writeFileSync(join(changeGitDir, 'gitdir'), `${posixPath(join(worktree, '.git'))}\n`);
  }
  const result = Object.assign(fixtureObject('verify-result-v1.json'), { candidate: tpl.head });
  if (!session) return { world, repository, worktree, result };
  const folder = realpathSync.native(worktree);
  put(
    join(
      world.home,
      ...['.claude', 'projects', folder.replace(/[^A-Za-z0-9]/gu, '-'), `${SESSION_CANARY}.jsonl`],
    ),
    CLAUDE_TRANSCRIPT.replaceAll('example-session-1', SESSION_CANARY)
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
  world: Pick<World, 'root' | 'home'>,
  answers: Readonly<Record<string, number>>,
  session = SESSION_CANARY,
  folder = join(world.root, 'elsewhere'),
) {
  const entries = Object.entries(answers).flatMap(([minute, tokens]) => {
    const asked = new Date(Date.parse(`2030-01-02T${minute}:00Z`) - 20_000).toISOString();
    const from = { sessionId: session, cwd: folder, timestamp: asked };
    const prompt = { ...CLAUDE_QUESTION_OBJ, ...from };
    const entry = structuredClone(CLAUDE_ANSWER_OBJ);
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
  const originMain = 'refs/remotes/origin/main';
  const main = () => git(repository, null, 'rev-parse', originMain);
  const headAndTree = (target: string) =>
    target.startsWith('refs/')
      ? git(repository, null, 'rev-parse', target, `${target}^{tree}`).split('\n')
      : git(target, null, 'rev-parse', 'HEAD', 'HEAD^{tree}').split('\n');
  const treeOf = (target: string) =>
    target.startsWith('refs/')
      ? git(repository, null, 'rev-parse', `${target}^{tree}`)
      : git(target, null, 'rev-parse', 'HEAD^{tree}');
  const landTree = (tree: string, at: string, title: string, ...parents: string[]) => {
    const before = [originMain, ...parents].flatMap((parent) => ['-p', parent]);
    const landed = git(repository, at, 'commit-tree', tree, ...before, '-m', title);
    git(repository, null, 'update-ref', originMain, landed);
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
      commitQuiet(worktree, at, `${name}.txt`, `Change ${name}`);
      return worktree;
    },
    squash: (worktree: string, at: string, pull: number) =>
      landTree(treeOf(worktree), at, `Land it (#${pull})`),
    /** The preset button on GitHub: the branch lands as it is, below a merge commit. */
    merge(worktree: string, at: string, pull: number) {
      const [head, tree] = headAndTree(worktree);
      landTree(tree!, at, `Merge pull request #${pull} from toy-org/branch`, head!);
    },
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
  const { world, repository } = project(t, 'tests', false, true);
  const own = changes(world, repository);
  const originMain = 'refs/remotes/origin/main';
  const at = (minute: string) => `2030-01-02T${minute}:00Z`;
  const records: string[] = [];
  let hasStored = false;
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
      const add = ['worktree', 'add', '--quiet', '-b', name, worktree, originMain];
      git(repository, at(minute), ...add);
      commitQuiet(worktree, at(minute), file, text);
      return worktree;
    },
    fetched(pull: number, folder: string, revision = 'HEAD') {
      const head = folder.startsWith('refs/')
        ? git(repository, null, 'rev-parse', folder)
        : git(folder, null, 'rev-parse', revision);
      git(repository, null, 'update-ref', `refs/pull/${pull}/head`, head);
    },
    /** The gate decides about the head of a folder, on the main line of this moment. */
    decided(pullRequest: number, folder: string, minute: string, gate: Gate = 'tests') {
      const [head, tree] = git(folder, null, 'rev-parse', 'HEAD', 'HEAD^{tree}').split('\n');
      const subject = { repository: 'toy-org/toy-repo', pullRequest, base: own.main(), head, tree };
      records.push(decisionText(gate, subject));
      storeFast(repository, 'decisions', records, at(minute), hasStored);
      hasStored = true;
      return head!;
    },
    /** One commit on the main line, as GitHub writes it for a branch that main moved away from. */
    landed(message: string, minute: string, branch: string, ...parents: string[]) {
      const [tree] = git(repository, null, 'merge-tree', '--write-tree', originMain, branch).split(
        '\n',
      );
      const over = [originMain, ...parents].flatMap((parent) => ['-p', parent]);
      const commit = git(repository, at(minute), 'commit-tree', tree!, ...over, '-m', message);
      git(repository, null, 'update-ref', originMain, commit);
    },
    remove(folder: string, knownBranch?: string) {
      const branch = knownBranch ?? git(folder, null, 'rev-parse', '--abbrev-ref', 'HEAD');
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
