// Shared fixtures of the claim 7 tests (claim-7-router.test.ts and -2,
// claim-7-verify-run.test.ts and -2, -3, claim-7-verify-replay.test.ts and
// claim-7-default-predicate.test.ts and -2): the observer states a
// repository is put into, the observer step the invented CLI runs during a model call, the
// byte-exact namespace snapshot, and the real `temrax verify` run of an invented project. The tests
// are registered in those files and never here: Node's JUnit reporter names the file that registers
// a case as its file, and that mapping feeds execution evidence (test/support-modules.test.mjs).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { observationDefaults } from '@temrax/core/observation';
import type { ObservationDestinationKind } from '@temrax/core/observation';
import { openDestination, readJournal, streamLayout } from '@temrax/observer';
import { parseVerifyResult } from '@temrax/schema/verify-result';
import { run } from '../../src/cli.ts';
import { gitPath } from './world.ts';
import type { World } from './world.ts';

export const STEP = fileURLToPath(new URL('./observer-step.ts', import.meta.url));
export const DESTINATIONS: readonly ObservationDestinationKind[] = ['file', 'git-ref'];
const NAMESPACE = ['.temrax', 'observation'];
export const STREAM = [...NAMESPACE, 'operational'];
// An observation variable of the default namespace (prefix `TEMRAX_OBS_OBSERVATION_`).
const VARIABLE = 'TEMRAX_OBS_OBSERVATION_EXAMPLE';
// Inbox names the collector reads (`inboxFilePattern`).
export const INBOX_NAME = (serial: number) =>
  `${String(1893456000000 + serial).padStart(16, '0')}-1-${String(serial).padStart(6, '0')}-0123456789abcdef.json`;

export type State =
  | 'absent'
  | 'healthy'
  | 'destination-unwritable'
  | 'journal-corrupt'
  | 'inbox-failing'
  | 'invalid-record';

export const sha256 = (bytes: string | Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_AUTHOR_NAME: 'Example Author',
  GIT_AUTHOR_EMAIL: 'author@example.invalid',
  GIT_COMMITTER_NAME: 'Example Author',
  GIT_COMMITTER_EMAIL: 'author@example.invalid',
};

export function git(repository: string, ...args: string[]): string {
  // Git's warnings (a ref that holds no object id) stay out of the test output.
  return execFileSync(gitPath(), ['-C', repository, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: GIT_ENV,
  }).trim();
}

export const settingsOf = (destination: ObservationDestinationKind) => ({
  ...observationDefaults,
  destination,
});
export const destinationOf = (root: string, destination: ObservationDestinationKind) =>
  openDestination(streamLayout(root, settingsOf(destination), 'operational'), destination);

// The number of journal entries of a destination; `null` when the journal cannot be read.
export async function entries(root: string, destination: ObservationDestinationKind) {
  try {
    return (await readJournal(destinationOf(root, destination))).entries.length;
  } catch {
    return null;
  }
}

export interface Step {
  readonly destination: ObservationDestinationKind;
  readonly emitted: readonly string[];
  readonly collected: string;
}

// Runs one observer step as its own program, as the invented CLI does during a model call.
function observerStep(root: string, outcomes: string): void {
  execFileSync(process.execPath, [STEP, root, outcomes], { stdio: 'ignore', windowsHide: true });
}

export function stepsOf(outcomes: string): Step[][] {
  if (!existsSync(outcomes)) return [];
  return readFileSync(outcomes, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Step[]);
}

// Everything observation holds in a repository, as comparable lines, byte for byte. Each node is
// judged without following a link: the namespace folder and the `refs/temrax` folder themselves
// and every path below them, with its kind (missing, link with its target, folder, file with the
// SHA-256 of its bytes, other); names are kept as their bytes (hex), so a name that is not UTF-8
// compares exactly. The packed refs below the prefix and what Git lists there (exit status and
// output) are kept as raw bytes too.
export function namespaceSnapshot(root: string): string[] {
  const lines: string[] = [];
  const node = (path: Buffer, label: string): void => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) lines.push(`${label} missing`);
    else if (stat.isSymbolicLink())
      lines.push(`${label} link ${readlinkSync(path, { encoding: 'buffer' }).toString('hex')}`);
    else if (stat.isDirectory()) {
      lines.push(`${label}/`);
      for (const name of readdirSync(path, { encoding: 'buffer' }).sort(Buffer.compare))
        node(Buffer.concat([path, Buffer.from(sep), name]), `${label}/${name.toString('hex')}`);
    } else if (stat.isFile()) lines.push(`${label} file ${sha256(readFileSync(path))}`);
    else lines.push(`${label} other`);
  };
  node(Buffer.from(join(root, '.temrax')), '.temrax');
  node(Buffer.from(join(root, '.git', 'refs', 'temrax')), 'refs/temrax');
  const packed = join(root, '.git', 'packed-refs');
  if (lstatSync(packed, { throwIfNoEntry: false })) {
    const bytes = readFileSync(packed);
    for (let at = 0; at < bytes.length;) {
      const end = bytes.indexOf(10, at) < 0 ? bytes.length : bytes.indexOf(10, at);
      const line = bytes.subarray(at, end);
      if (line.includes('refs/temrax/')) lines.push(`packed ${line.toString('hex')}`);
      at = end + 1;
    }
  }
  const listed = spawnSync(
    gitPath(),
    ['-C', root, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/temrax/'],
    { env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  lines.push(`listed ${listed.status} ${listed.stdout.toString('hex')}`);
  return lines;
}

// Removes every trace of observation from the repository: the namespace folder and its refs.
function clearNamespace(root: string): void {
  rmSync(join(root, '.temrax'), { recursive: true, force: true });
  rmSync(join(root, '.git', 'refs', 'temrax'), { recursive: true, force: true });
  assert.equal(git(root, 'for-each-ref', 'refs/temrax/'), '');
}

// Puts the namespace of `root` into a state; returns the host environment's extra variables.
export function prepare(root: string, state: State, outcomes: string): Record<string, string> {
  clearNamespace(root);
  rmSync(outcomes, { force: true });
  const stream = join(root, ...STREAM);
  switch (state) {
    case 'absent':
      return {};
    case 'healthy':
      observerStep(root, outcomes);
      observerStep(root, outcomes);
      return { [VARIABLE]: 'invented' };
    case 'destination-unwritable':
      mkdirSync(join(root, ...NAMESPACE), { recursive: true });
      writeFileSync(stream, 'not a folder\n');
      return {};
    case 'journal-corrupt': {
      observerStep(root, outcomes);
      // The file journal misses a segment; the Git journal's history is not linear; one ref below
      // the namespace holds no object id and one names an object that does not exist.
      const journal = join(stream, 'journal');
      writeFileSync(join(journal, '0000000000000007.jsonl'), '{}\n');
      const ref = 'refs/temrax/observation/operational/journal';
      const merge = git(
        root,
        'commit-tree',
        git(root, 'rev-parse', `${ref}^{tree}`),
        '-p',
        git(root, 'rev-parse', ref),
        '-p',
        git(root, 'rev-parse', 'HEAD'),
        '-m',
        'invented merge',
      );
      git(root, 'update-ref', ref, merge);
      const refs = join(root, '.git', 'refs', 'temrax', 'observation');
      writeFileSync(join(refs, 'garbage'), 'not an object id\n');
      writeFileSync(join(refs, 'missing'), `${'5'.repeat(40)}\n`);
      return {};
    }
    case 'inbox-failing':
      mkdirSync(stream, { recursive: true });
      writeFileSync(join(stream, 'inbox'), 'not a folder\n');
      return {};
    case 'invalid-record': {
      const inbox = join(stream, 'inbox');
      mkdirSync(inbox, { recursive: true });
      writeFileSync(join(inbox, INBOX_NAME(1)), '{"schemaVersion":1,\n');
      writeFileSync(join(inbox, INBOX_NAME(2)), '{"schemaVersion":4,"kind":"usage"}\n');
      return {};
    }
  }
}

export const ALL_STATES: readonly State[] = [
  'healthy',
  'destination-unwritable',
  'journal-corrupt',
  'inbox-failing',
  'invalid-record',
];

// An invented project `temrax verify` runs on: the node runner over one passing test file, its
// reports ignored by Git.
export const VERIFIED_PROJECT = {
  'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
  'test/a.test.mjs':
    "import test from 'node:test';\nif ('TEMRAX_IMAGE_REPORTS' in process.env) throw Error('unexpected image folder');\ntest('adds', () => {});\ntest('keeps', () => {});\n",
  '.gitignore': '.temrax/\n',
};
const CONTRACT_HEAD = JSON.stringify({
  schemaVersion: 1,
  kind: 'contract-head',
  package: 'EXAMPLE.1',
  scope: 'repository',
  risks: [],
  criteria: [],
  protective: false,
});
const APPROVER = ['--approver-profile', 'example-architect', '--evidence', 'package.json:1'];

export interface LiveRun {
  /** The command's line without what differs by run: the run, its records and the result file. */
  readonly line: Record<string, unknown>;
  /** The result's text exactly as `temrax verify run` wrote it. */
  readonly bytes: Buffer;
  readonly file: string;
}

/** `temrax verify approve` and `run` of `repository`'s HEAD against `base` with `host`. */
export async function liveRun(
  world: World,
  host: World['host'],
  repository: string,
  base: string,
  approval?: string,
): Promise<LiveRun> {
  const contract = join(world.root, 'contract-head.json');
  writeFileSync(contract, CONTRACT_HEAD);
  const shared = ['--repository', repository, '--base', base, '--contract', contract];
  const lines = () => JSON.parse(world.lines.at(-1)!) as Record<string, any>;
  let digest = approval;
  if (digest === undefined) {
    const approveExit = await run(
      ['verify', 'approve', ...shared, '--git', gitPath(), ...APPROVER],
      host,
    );
    assert.equal(approveExit, 0, world.lines.at(-1));
    digest = lines().approval as string;
  }
  await run(['verify', 'run', ...shared, '--git', gitPath(), '--approval', digest], host);
  const { recorded, green, resultFile, ...line } = lines();
  assert.match(String(recorded), /^[0-9a-f]{64}$/u, 'the result was recorded');
  return { line, bytes: readFileSync(resultFile), file: resultFile };
}

/** The result without what differs by run: the run pseudonym, its times and the approval digest. */
export function resultFacts(bytes: Buffer): Record<string, unknown> {
  const { run: _run, timing: _timing, plan, ...facts } = parseVerifyResult(bytes.toString('utf8'));
  return { ...facts, plan: { ...plan, approval: '<approval>' } };
}
