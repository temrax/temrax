// A local preview of the merge group's Linux files. CI does not use this host policy.
import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { versionDiff } from '../../packages/verify/src/version-diff.ts';
import { isContractTestPath, needsGitleaks } from './gate.ts';
import {
  installedLinks,
  probeWslTools,
  runWsl,
  wslDistribution,
  type WslTools,
} from './local-wsl.ts';
import { isRunnableTest, select, type RepositoryTree } from './select.ts';

const SELECTOR = 'scripts/test/ci-select.test.ts';
const RUNNER = 'scripts/test/ci-runner.test.ts';
const TIMEOUT_MS = 30_000;
const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;

// Reviewed by file, including its test support. A new test never inherits permission
// from its folder. Only the selector (Git) and runner (Git and plan.ts) start children.
const IN_PROCESS = new Set([
  'scripts/test/ci-gate.test.ts',
  'scripts/test/ci-workflow.test.ts',
  'scripts/test/config-version-guard.test.ts',
  'scripts/test/local-selection.test.ts',
  'scripts/test/local-selection-oracle.test.ts',
  'scripts/test/queue-gate-rules.test.ts',
  'scripts/test/queue-gate-submit.test.ts',
  'scripts/test/records-answer-gegenprobe.test.ts',
  'scripts/test/release-oracle.test.ts',
  'scripts/test/self-hosting.test.ts',
  'packages/core/test/boundaries.test.ts',
  'packages/core/test/config-v5-oracle.test.ts',
  'packages/core/test/config-v6-oracle.test.ts',
  'packages/core/test/config-v6.test.ts',
  'packages/core/test/evidence.test.ts',
  'packages/core/test/execution.test.ts',
  'packages/core/test/governance.test.ts',
  'packages/core/test/observation-oracle.test.ts',
  'packages/core/test/observation.test.ts',
  'packages/core/test/path-encoding.test.ts',
  'packages/core/test/probes.test.ts',
  'packages/core/test/project-files.test.ts',
  'packages/core/test/read-confinement.test.ts',
  'packages/core/test/slot-contracts-oracle.test.ts',
  'packages/core/test/verify-contracts-oracle.test.ts',
  'packages/core/test/verify-state-dir.test.ts',
]);

interface LocalPlan {
  readonly run: readonly string[];
  readonly left: readonly { readonly file: string; readonly reason: string }[];
}

function ciReason(file: string): string | undefined {
  if (IN_PROCESS.has(file) || file === SELECTOR || file === RUNNER) return undefined;
  if (!file.startsWith('scripts/test/') && !file.startsWith('packages/core/test/'))
    return 'outside the local test folders';
  if (file.startsWith('scripts/test/pinned-')) return 'launcher or slot tests';
  if (file === 'scripts/test/keeper-runtime.test.ts') return 'keeper runtime';
  if (file === 'packages/core/test/evidence-seams.test.ts') return 'toy runner';
  if (file === 'scripts/test/release.test.ts') return 'helper store';
  return 'not on the local allowlist';
}

/** Null means the whole suite. The head supplies its members, so deletions cannot run. */
export function partitionTests(
  selected: readonly string[] | null,
  files: readonly string[],
): LocalPlan {
  const run: string[] = [];
  const left: { file: string; reason: string }[] = [];
  for (const file of selected ?? files.filter(isRunnableTest)) {
    const reason = ciReason(file);
    if (reason) left.push({ file, reason });
    else run.push(file);
  }
  return { run, left };
}

export function localPlan(changes: readonly string[], tree: RepositoryTree): LocalPlan {
  const selection = select(changes, tree);
  const selected = selection.jobs['test-part'] ? selection.linuxTests : [];
  return partitionTests(selected, tree.files);
}

// Dedicated integration jobs and tests that run package managers stay in CI.
const CI_TOOLS = new Map([
  ['packages/cli/test/synthetic-suite.test.ts', 'pytest'],
  ['packages/cli/test/stack-adapter.test.ts', 'pytest'],
  ['packages/runner-pytest/test/real-pytest.test.ts', 'pytest'],
  ['packages/bench/test/resources-docker.test.ts', 'Docker'],
  ['packages/core/test/packed.test.ts', 'npm'],
]);

function requiredTool(file: string): keyof WslTools | undefined {
  if (needsGitleaks(file)) return 'gitleaks';
  // The starter checks this location even when the pinned command itself is a fixture.
  if (file === 'scripts/test/pinned-review.test.ts') return 'gh';
  return undefined;
}

/** Partition only the selector's remainder. No filesystem discovery can add a test. */
export function wslPlan(
  changes: readonly string[],
  deferred: LocalPlan['left'],
  tools: WslTools | undefined,
): LocalPlan {
  if (!tools) return { run: [], left: deferred };
  const roots = new Set(changes.map((path) => /^(scripts|packages\/[^/]+)\//u.exec(path)?.[1]));
  const run: string[] = [];
  const left = [];
  for (const row of deferred) {
    const root = /^(scripts|packages\/[^/]+)\/test\//u.exec(row.file)?.[1];
    if (!root || !roots.has(root)) {
      left.push(row);
      continue;
    }
    if (!isContractTestPath(row.file) || !isRunnableTest(row.file))
      throw new Error(`expected a plain test path for WSL: ${row.file}`);
    const required = requiredTool(row.file);
    const tool = required && !tools[required] ? required : CI_TOOLS.get(row.file);
    if (tool) left.push({ file: row.file, reason: `needs ${tool}` });
    else run.push(row.file);
  }
  return { run, left };
}

/** Only start a tool probe if its answer could change the plan. */
export function planWithTools(
  changes: readonly string[],
  left: LocalPlan['left'],
  probe?: () => WslTools,
): LocalPlan {
  const plan = wslPlan(changes, left, probe && { gitleaks: true, gh: true });
  if (probe && plan.run.some(requiredTool)) return wslPlan(changes, left, probe());
  return plan;
}

/** Resolve the head once so both Git commands use the same commit. */
export function checkoutArguments(head: string) {
  return {
    graftsPath: ['rev-parse', '--git-path', 'info/grafts'],
    mergeBase: ['merge-base', 'refs/remotes/origin/main', head],
    changesFrom: (mergeBase: string) => [
      'diff',
      '--no-renames',
      '--name-only',
      '-z',
      mergeBase,
      head,
      '--',
    ],
    tracked: ['ls-files', '-v', '--stage', '-z'],
    status: ['status', '--porcelain', '-z', '--untracked-files=all'],
  };
}

export function checkGrafts(present: boolean): void {
  if (present) throw new Error('info/grafts can change the merge base');
}

interface TrackedFile {
  readonly path: string;
  readonly id: string;
}

/** Git status can hide edits to skip-worktree (S) and assume-unchanged (lowercase) entries. */
export function trackedFiles(output: string): TrackedFile[] {
  const entries = output.split('\0');
  if (entries.pop() !== '') throw new Error('incomplete index entry');
  return entries.map((entry) => {
    if (/^[a-zS] /u.test(entry))
      throw new Error('index contains assume-unchanged or skip-worktree files');
    const match = /^H 100(?:644|755) ([a-f0-9]{40}|[a-f0-9]{64}) 0\t(.+)$/su.exec(entry);
    if (!match) throw new Error('expected regular tracked files');
    return { id: match[1]!, path: match[2]! };
  });
}

/** The batch names each requested blob in order. Sizes count bytes, including embedded line feeds. */
export function committedTree(entries: readonly TrackedFile[], batch: Buffer): RepositoryTree {
  const blobs = new Map<string, Buffer>();
  let offset = 0;
  for (const { path, id } of entries) {
    const newline = batch.indexOf(0x0a, offset);
    if (newline < 0) throw new Error('incomplete blob header');
    const header = batch.toString('utf8', offset, newline);
    if (header === `${id} missing`) throw new Error('missing tracked blob');
    const match = /^([a-f0-9]+) blob (0|[1-9][0-9]*)$/u.exec(header);
    if (!match || match[1] !== id) throw new Error('unexpected blob header');
    const start = newline + 1;
    const end = start + Number(match[2]);
    if (end >= batch.length || batch[end] !== 0x0a) throw new Error('incomplete blob content');
    blobs.set(path, batch.subarray(start, end));
    offset = end + 1;
  }
  if (offset !== batch.length) throw new Error('unexpected data after the blob batch');
  return {
    files: [...blobs.keys()],
    read(file) {
      const blob = blobs.get(file);
      if (!blob) throw new Error('file absent from the committed tree');
      return blob.toString('utf8');
    },
  };
}

export function gitArguments(args: readonly string[]): string[] {
  return ['-c', 'core.fsmonitor=false', '--no-replace-objects', '--no-optional-locks', ...args];
}

function gitBytes(env: NodeJS.ProcessEnv, args: readonly string[], input?: string): Buffer {
  return execFileSync('git', gitArguments(args), {
    env,
    input,
    timeout: TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: MAX_GIT_OUTPUT_BYTES,
  });
}

function git(env: NodeJS.ProcessEnv, ...args: string[]): string {
  return gitBytes(env, args).toString('utf8');
}

// Check names before the selector reads candidates or a guard walks the tools.
export function checkPaths(files: readonly string[]): void {
  const privateName =
    /^(?:\.env.*|\.local|(?:.*\.)?keys?\.env|auth\.json|id_.*|.*\.(?:key|pem|pfx|p12))$/isu;
  if (files.some((file) => file.split('/').some((part) => privateName.test(part))))
    throw new Error('private path in the tree');
}

function checkout(env: NodeJS.ProcessEnv) {
  if (git(env, 'rev-parse', '--show-prefix').trim() !== '')
    throw new Error('run at the worktree root');
  const head = git(env, 'rev-parse', 'HEAD').trim();
  const args = checkoutArguments(head);
  const graftsPath = git(env, ...args.graftsPath).trimEnd();
  checkGrafts(lstatSync(graftsPath, { throwIfNoEntry: false }) !== undefined);
  const base = git(env, ...args.mergeBase).trim();
  const entries = trackedFiles(git(env, ...args.tracked));
  checkPaths(entries.map(({ path }) => path));
  checkPaths(git(env, 'ls-files', '--others', '-z', '--', 'scripts', '.githooks').split('\0'));
  if (git(env, ...args.status) !== '') throw new Error('local selection needs a clean worktree');
  const changes = git(env, ...args.changesFrom(base))
    .split('\0')
    .filter(Boolean);
  const input = entries.map(({ id }) => `${id}\n`).join('');
  const tree = committedTree(entries, gitBytes(env, ['cat-file', '--batch'], input));
  return { head, base, changes, tree };
}

/** Include the commit and its entire tree, without parents, other refs or checkout files. */
function headPack(env: NodeJS.ProcessEnv, head: string): Buffer {
  const ids = git(env, 'rev-list', '--objects', '--no-object-names', '--max-count=1', head);
  return gitBytes(env, ['pack-objects', '--stdout'], ids);
}

export function childEnvironment(
  source: Readonly<NodeJS.ProcessEnv>,
  temporary: string,
): NodeJS.ProcessEnv {
  return {
    PATH: source.PATH,
    SystemRoot: source.SystemRoot,
    TEMP: temporary,
    TMP: temporary,
    TMPDIR: temporary,
  };
}

export function testArguments(file: string, worktree: string, temporary: string): string[] {
  if (ciReason(file)) throw new Error('test is not on the local allowlist');
  const permissions = IN_PROCESS.has(file)
    ? [
        '--permission',
        `--allow-fs-read=${worktree}`,
        `--allow-fs-read=${temporary}`,
        `--allow-fs-write=${temporary}`,
      ]
    : [];
  return [...permissions, '--test', '--test-isolation=none', file];
}

export function testPassed(
  result: Pick<SpawnSyncReturns<string>, 'status' | 'signal' | 'error'>,
): boolean {
  return result.status === 0 && result.signal === null && result.error === undefined;
}

function runFile(file: string, env: NodeJS.ProcessEnv, temporary: string): boolean {
  const result = spawnSync(process.execPath, testArguments(file, process.cwd(), temporary), {
    encoding: 'utf8',
    env,
    timeout: TIMEOUT_MS,
    killSignal: 'SIGKILL',
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (testPassed(result)) return true;
  console.log(
    result.error?.message ?? result.signal ?? `exit ${result.status}`,
    result.stdout,
    result.stderr,
  );
  return false;
}

const seconds = (start: number) => ((performance.now() - start) / 1000).toFixed(2);

export function runSelection(
  plan: LocalPlan,
  run: (file: string) => boolean,
  line: (message: string) => void,
  wsl: readonly string[] = [],
): number {
  line(`selected ${plan.run.length + plan.left.length + wsl.length} Linux test files`);
  for (const { file, reason } of plan.left) line(`left to CI: ${file} (${reason})`);
  for (const file of wsl) line(`selected for WSL: ${file}`);
  for (const file of plan.run) line(`selected locally: ${file}`);
  let failed = 0;
  for (const file of plan.run) {
    const start = performance.now();
    const passed = run(file);
    if (!passed) failed++;
    line(`${passed ? 'passed' : 'failed'}: ${file} (${seconds(start)} s)`);
  }
  return failed;
}

export function createScratchFolder(): string {
  return mkdtempSync(join(tmpdir(), 'local-selection-'));
}

export function removeScratchFolder(folder: string, remove = rmSync): void {
  try {
    remove(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (cause) {
    throw new Error(`could not remove scratch folder ${folder}`, { cause });
  }
}

interface Counts {
  readonly run: number;
  readonly failed: number;
}

export function selectionSummary(result: {
  readonly head: string;
  readonly seconds: string;
  readonly left: number;
  readonly host: Counts;
  readonly wsl?: Counts & { readonly distribution: string; readonly seconds: string };
}) {
  const { host, wsl } = result;
  const local = `local selection: ${host.run} run, ${host.failed} failed`;
  const linux = wsl
    ? `; WSL ${wsl.distribution}: ${wsl.run} run, ${wsl.failed} failed in ${wsl.seconds} s;`
    : ',';
  return {
    line: `${local}${linux} ${result.left} left to CI, ${result.seconds} s at ${result.head.slice(0, 7)}`,
    exitCode: host.failed > 0 || (wsl?.failed ?? 0) > 0 ? 1 : 0,
  };
}

async function main(): Promise<void> {
  const start = performance.now();
  const distribution = wslDistribution(process.argv.slice(2));
  const temporary = createScratchFolder();
  try {
    const env = childEnvironment(process.env, temporary);
    const { head, base, changes, tree } = checkout(env);
    const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    if (
      changes.includes('packages/cli/package.json') &&
      (await versionDiff(async (args) => decode.decode(gitBytes(env, args)), base, head))
    ) {
      console.log('Version metadata only. The merge group owns the release checks.');
      return;
    }
    const plan = localPlan(changes, tree);
    const { run, left } = planWithTools(
      changes,
      plan.left,
      distribution ? () => probeWslTools(distribution, env) : undefined,
    );
    const failed = runSelection(
      { run: plan.run, left },
      (file) => runFile(file, env, temporary),
      console.log,
      run,
    );
    const wslStart = performance.now();
    const wslCounts =
      distribution && run.length
        ? await runWsl({
            distribution,
            env,
            head,
            files: run,
            pack: headPack(env, head),
            links: installedLinks(tree),
          })
        : { run: 0, failed: 0, left: 0 };
    const summary = selectionSummary({
      head,
      seconds: seconds(start),
      left: left.length + wslCounts.left,
      host: { run: plan.run.length, failed },
      wsl: distribution ? { distribution, ...wslCounts, seconds: seconds(wslStart) } : undefined,
    });
    console.log(summary.line);
    process.exitCode = summary.exitCode;
  } finally {
    removeScratchFolder(temporary);
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error('local selection:', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
