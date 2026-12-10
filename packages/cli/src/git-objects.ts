import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { GitObjectError } from '@temrax/router';
import type { GitObject, GitObjects } from '@temrax/router';
import type { Execution } from '@temrax/supervisor/execution';

// Git answers in bytes, the supervisor returns text. A small Node program, started by the
// supervisor with the Git executable as its own child, asks Git for every object of both commits
// (`rev-list --objects --no-walk`, then `cat-file --batch`) and for the original diff, and prints
// them gzip-compressed in base64, so no byte is lost on the way. Git reads with its global and
// system configuration, replacement refs and lazy fetching off. The router checks every object
// against its id, so this program cannot hand the view other bytes than the named objects.
const READER = [
  "'use strict';",
  "const { spawnSync } = require('node:child_process');",
  "const { gzipSync } = require('node:zlib');",
  'const [git, repository, base, candidate] = process.argv.slice(1);',
  "const env = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };",
  'if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;',
  'const run = (args, input) => {',
  "  const result = spawnSync(git, ['-C', repository, ...args], { input, env, maxBuffer: 1 << 30, windowsHide: true });",
  // Git's own first error line, or Node's code when Git did not start, names the failure.
  '  if (result.status !== 0) {',
  "    const why = result.error ? String(result.error.code) : (String(result.stderr || '').split('\\n').find((line) => line.trim() !== '') || '');",
  "    process.stderr.write('git ' + args[0] + ' failed' + (why ? ': ' + why : '') + '\\n'); process.exit(3);",
  '  }',
  '  return result.stdout;',
  '};',
  "const ids = run(['rev-list', '--objects', '--no-object-names', '--no-walk', '--end-of-options', base, candidate]).toString('latin1').split('\\n').filter(Boolean);",
  "const batch = run(['cat-file', '--batch'], ids.join('\\n') + '\\n');",
  'const objects = [];',
  'let at = 0;',
  'for (const id of ids) {',
  '  const end = batch.indexOf(10, at);',
  "  const [name, type, size] = batch.subarray(at, end).toString('latin1').split(' ');",
  "  if (name !== id || size === undefined) { process.stderr.write('object missing\\n'); process.exit(3); }",
  '  const length = Number(size);',
  "  objects.push([id, type, batch.subarray(end + 1, end + 1 + length).toString('base64')]);",
  '  at = end + 1 + length + 1;',
  '}',
  "const diff = run(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--binary', '--full-index', '--no-renames', '--end-of-options', base, candidate]);",
  "process.stdout.write(gzipSync(JSON.stringify({ objects, diff: diff.toString('base64') })).toString('base64') + '\\n');",
].join(' ');

export interface GitRead {
  readonly objects: GitObjects;
  // The SHA-256 of the original diff between both commits, as Git renders it; the diff itself is
  // not kept, since it may hold what the view withholds.
  readonly diffSha256: string;
}

export interface GitReadInput {
  readonly execution: Execution;
  readonly node: string;
  readonly git: string;
  readonly repository: string;
  // A folder the supervisor starts the reader in; never the repository's working tree.
  readonly workingFolder: string;
  readonly base: string;
  readonly candidate: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly deadline: number;
  readonly signal?: AbortSignal | undefined;
}

/** How a reader run that gave no objects ended. */
export type ReaderState =
  'not_started' | 'end_unconfirmed' | 'exit' | 'output_unreadable' | 'unknown';

export class GitReadFailure extends Error {
  readonly state: ReaderState;
  /**
   * The reader's first error line when it exited (`git <command> failed: <Git's first line>`). It
   * is read to classify the failure and never written anywhere: it may name any path or value.
   */
  readonly line: string;

  constructor(state: ReaderState = 'unknown', line = '') {
    super('git-read-failed');
    this.name = 'GitReadFailure';
    this.state = state;
    this.line = line;
  }
}

/** The first non-empty line of the reader's error output, bounded. */
function firstErrorLine(stderr: string): string {
  return (stderr.split(/\r?\n/u).find((entry) => entry.trim() !== '') ?? '').slice(0, 4096);
}

/** What a reader run that gave no objects reports about itself. */
function readerFailure(result: {
  readonly started: boolean;
  readonly confirmedEnd: boolean;
  readonly stderr: string;
}): GitReadFailure {
  if (!result.started) return new GitReadFailure('not_started');
  if (!result.confirmedEnd) return new GitReadFailure('end_unconfirmed');
  return new GitReadFailure('exit', firstErrorLine(result.stderr));
}

function decode(stdout: string): { objects: [string, string, string][]; diff: string } {
  const parsed: unknown = JSON.parse(
    gunzipSync(Buffer.from(stdout.trim(), 'base64')).toString('utf8'),
  );
  const shape = parsed as { objects?: unknown; diff?: unknown };
  if (
    !Array.isArray(shape.objects) ||
    typeof shape.diff !== 'string' ||
    !shape.objects.every(
      (entry) =>
        Array.isArray(entry) &&
        entry.length === 3 &&
        entry.every((part: unknown) => typeof part === 'string'),
    )
  )
    throw new GitReadFailure('output_unreadable');
  return { objects: shape.objects as [string, string, string][], diff: shape.diff };
}

// Reads every object of both commits once, through the supervisor, and serves the view from
// memory. An object the reader did not return does not exist for the view.
export async function readGitObjects(input: GitReadInput): Promise<GitRead> {
  const result = await input.execution({
    executable: input.node,
    cwd: input.workingFolder,
    args: ['-e', READER, input.git, input.repository, input.base, input.candidate],
    env: input.environment,
    input: '',
    deadline: input.deadline,
    signal: input.signal,
  });
  if (!result.started || !result.confirmedEnd || result.code !== 0) throw readerFailure(result);
  let decoded: ReturnType<typeof decode>;
  try {
    decoded = decode(result.stdout);
  } catch {
    throw new GitReadFailure('output_unreadable');
  }
  const store = new Map<string, GitObject>();
  for (const [id, type, content] of decoded.objects)
    store.set(id, { type, bytes: new Uint8Array(Buffer.from(content, 'base64')) });
  return {
    objects: {
      async read(id) {
        const object = store.get(id);
        if (!object) throw new GitObjectError(`${id} is not an object of the commit pair`);
        return object;
      },
    },
    diffSha256: createHash('sha256').update(Buffer.from(decoded.diff, 'base64')).digest('hex'),
  };
}
