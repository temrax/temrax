import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, parse } from 'node:path';
import { ConfigRefusal } from '@temrax/schema/config';
import { once, type AnswerKind } from './command-memory.ts';

export type ConfigSource =
  | { readonly kind: 'installation'; readonly directory: string }
  | {
      readonly kind: 'base';
      readonly repository: string;
      readonly commit: string;
      readonly gitExecutable: string;
    };

function isFullyQualified(value: unknown): value is string {
  if (typeof value !== 'string' || !isAbsolute(value)) return false;
  // On Windows a lone root separator still depends on the launcher's current drive.
  return process.platform !== 'win32' || parse(value).root.length > 1;
}

export function validateConfigSource(source: ConfigSource): void {
  if (typeof source !== 'object' || source === null) throw new ConfigRefusal('unsupported_source');
  if (
    source.kind === 'installation' &&
    isFullyQualified(source.directory) &&
    Object.keys(source).every((key) => ['kind', 'directory'].includes(key))
  )
    return;
  if (
    source.kind === 'base' &&
    isFullyQualified(source.repository) &&
    isFullyQualified(source.gitExecutable) &&
    typeof source.commit === 'string' &&
    /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(source.commit) &&
    Object.keys(source).every((key) =>
      ['kind', 'repository', 'commit', 'gitExecutable'].includes(key),
    )
  )
    return;
  throw new ConfigRefusal('unsupported_source');
}

type BaseSource = Extract<ConfigSource, { kind: 'base' }>;

function gitEnvironment(): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  );
  return {
    ...inherited,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
  };
}

interface GitAnswer {
  readonly code: number;
  readonly stdout: Buffer;
}

function askGit(
  source: BaseSource,
  args: readonly string[],
  input: string | Buffer = '',
): Promise<GitAnswer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      source.gitExecutable,
      ['--no-replace-objects', '-C', source.repository, ...args],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, env: gitEnvironment(), windowsHide: true },
      (error, stdout) => {
        if (error && typeof error.code !== 'number')
          reject(new ConfigRefusal('source_unavailable', 'project'));
        else resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout });
      },
    );
    // Git can end before it read its input. Its exit code decides.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });
}

function askOnce(
  kind: AnswerKind,
  source: BaseSource,
  args: readonly string[],
  input: Buffer | undefined,
  isFound: (answer: GitAnswer) => boolean,
): Promise<GitAnswer> {
  const place = [source.gitExecutable, source.repository, gitEnvironment()];
  return once(
    kind,
    ['config source git', ...place, args, input?.toString('latin1') ?? null],
    () => askGit(source, args, input),
    isFound,
  );
}

const configurationFile = 'temrax.config.json';

/**
 * Why a commit gives no configuration: its ID names nothing here, it names no commit, the object
 * there holds something else than the ID says, a tree on the way is not here (as in a clone without
 * trees), the commit has no such regular file, or a tree or the file holds something else than its
 * ID says.
 */
export type NoConfiguration =
  'no_object' | 'no_commit' | 'changed_commit' | 'no_tree' | 'no_file' | 'unreadable';

/** The path of each of these nested folders from the top: `a`, then `a/b`. */
const pathsOf = (folders: readonly string[]) =>
  folders.map((_, index) => folders.slice(0, index + 1).join('/'));

/**
 * What `cat-file --batch` is asked to read the configuration at a commit: the commit, its tree, each
 * of the nested `folders` that lead to the file, and the file. Git's paths are bytes in no certain
 * encoding, so each character of a folder's name stands for one byte.
 */
export const configurationQuestion = (commit: string, folders: readonly string[] = []): Buffer =>
  Buffer.from(
    [
      commit,
      `${commit}^{tree}`,
      ...pathsOf([...folders, configurationFile]).map((path) => `${commit}:${path}`),
    ].join('\n') + '\n',
    'latin1',
  );

class UnreadableAnswer extends Error {}

/** Whether these are the bytes the ID names. Git gives out the bytes of an object without this check. */
function isContentOf(object: string, type: string, bytes: Buffer): boolean {
  const hash = createHash(object.length === 64 ? 'sha256' : 'sha1');
  return hash.update(`${type} ${bytes.length}\0`).update(bytes).digest('hex') === object;
}

/** The answer to `name` at `start`; `found` is `null` for a name without an object. */
function batchAnswer(output: Buffer, start: number, name: string) {
  const lineEnd = output.indexOf(0x0a, start);
  if (lineEnd < 0) throw new UnreadableAnswer();
  const header = output.toString('latin1', start, lineEnd);
  if (header === `${name} missing`) return { found: null, end: lineEnd + 1 };
  const match = /^([0-9a-f]{40}|[0-9a-f]{64}) ([a-z]+) (0|[1-9][0-9]{0,14})$/u.exec(header);
  const bytesEnd = lineEnd + 1 + Number(match?.[3]);
  if (!match || output[bytesEnd] !== 0x0a) throw new UnreadableAnswer();
  const bytes = output.subarray(lineEnd + 1, bytesEnd);
  return { found: { object: match[1]!, type: match[2]!, bytes }, end: bytesEnd + 1 };
}

const folderMode = 0o040000;
const fileMode = 0o100000;

/** The object of the one entry `name` of that kind in the bytes of a tree, or `null`. */
function entryIn(tree: Buffer, idBytes: number, name: string, kind: number): string | null {
  const wanted = Buffer.from(name, 'latin1');
  const entries: (string | null)[] = [];
  for (let start = 0; start < tree.length;) {
    const space = tree.indexOf(0x20, start);
    const nul = tree.indexOf(0, start);
    const end = nul + 1 + idBytes;
    if (space < 0 || nul < space || end > tree.length) throw new UnreadableAnswer();
    if (tree.subarray(space + 1, nul).equals(wanted)) {
      // Git takes an unusual mode of a regular file for one of the two that it writes itself.
      const digits = tree.toString('latin1', start, space);
      // Git reads a mode in 32 bits. A longer one would mean something else here than there.
      if (!/^[0-7]{1,10}$/u.test(digits)) throw new UnreadableAnswer();
      const mode = Number.parseInt(digits, 8);
      entries.push((mode & 0o170000) === kind ? tree.toString('hex', nul + 1, end) : null);
    }
    start = end;
  }
  return entries.length === 1 ? entries[0]! : null;
}

/** The tree that a commit's content names. Git takes its ID in either case and writes it in lowercase. */
const treeNamedBy = (commit: Buffer): string | null =>
  /^tree ([0-9a-f]+)\n/iu.exec(commit.toString('latin1'))?.[1]!.toLowerCase() ?? null;

function readAnswer(
  commit: string,
  folders: readonly string[],
  output: Buffer,
): Buffer | NoConfiguration {
  const { found: top, end: treeStart } = batchAnswer(output, 0, commit);
  if (top === null) return 'no_object';
  if (top.object !== commit) return 'no_commit';
  if (!isContentOf(commit, top.type, top.bytes)) return 'changed_commit';
  if (top.type !== 'commit') return 'no_commit';
  let { found: tree, end } = batchAnswer(output, treeStart, `${commit}^{tree}`);
  let listed: string | null = treeNamedBy(top.bytes);
  const names = [...folders, configurationFile];
  for (const [index, path] of pathsOf(names).entries()) {
    if (tree === null) return 'no_tree';
    if (
      tree.type !== 'tree' ||
      tree.object !== listed ||
      !isContentOf(tree.object, 'tree', tree.bytes)
    )
      return 'unreadable';
    const kind = index === folders.length ? fileMode : folderMode;
    listed = entryIn(tree.bytes, commit.length / 2, names[index]!, kind);
    if (listed === null) return 'no_file';
    ({ found: tree, end } = batchAnswer(output, end, `${commit}:${path}`));
  }
  const file = tree;
  if (end !== output.length) return 'unreadable';
  // A forged tree can point a file entry at a tag or at an object that is not there.
  if (file === null) return 'no_file';
  if (file.object !== listed || !isContentOf(listed, file.type, file.bytes)) return 'unreadable';
  return file.type === 'blob' ? file.bytes : 'no_file';
}

/**
 * The configuration's bytes from Git's answer to `configurationQuestion`, or why there are none. The
 * commit, every tree on the way and the file each have to hash to the ID that names them. A
 * remembered answer is checked in full again at every reading.
 */
export function configurationAnswer(
  commit: string,
  answer: GitAnswer,
  folders: readonly string[] = [],
): Buffer | NoConfiguration {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(commit)) return 'no_commit';
  // Without a single answer Git could not open the repository, which then has no such commit.
  if (answer.code !== 0) return answer.stdout.length === 0 ? 'no_object' : 'unreadable';
  try {
    return readAnswer(commit, folders, answer.stdout);
  } catch (error) {
    if (error instanceof UnreadableAnswer) return 'unreadable';
    throw error;
  }
}

/** The folders that lead from the top of the repository to `source.repository`: none at the top. */
async function foldersTo(source: BaseSource): Promise<readonly string[]> {
  const { code, stdout } = await askOnce(
    'live',
    source,
    ['rev-parse', '--show-prefix'],
    undefined,
    (answer) => answer.code === 0,
  );
  // Git ends the path with a slash and the line. A name with a line break cannot be asked about.
  const path = /^((?:[^\n/]+\/)*)\n$/u.exec(stdout.toString('latin1'))?.[1];
  if (code !== 0 || path === undefined) throw new ConfigRefusal('source_unavailable', 'project');
  return path.split('/').slice(0, -1);
}

// The configuration of a project in a folder of its repository stands in that folder.
async function readBase(source: BaseSource): Promise<Buffer> {
  const folders = await foldersTo(source);
  const question = configurationQuestion(source.commit, folders);
  const answer = await askOnce(
    'lasting',
    source,
    ['cat-file', '--batch'],
    question,
    (found) => typeof configurationAnswer(source.commit, found, folders) !== 'string',
  );
  const bytes = configurationAnswer(source.commit, answer, folders);
  if (bytes === 'no_object' || bytes === 'no_tree' || bytes === 'no_file')
    throw new ConfigRefusal('source_unavailable', 'project');
  // Never report an object that Git cannot vouch for as an absent configuration.
  if (typeof bytes === 'string') throw new ConfigRefusal('unsupported_source');
  return bytes;
}

export async function readConfigSource(source: ConfigSource): Promise<string> {
  validateConfigSource(source);
  let bytes: Buffer;
  try {
    bytes =
      source.kind === 'base'
        ? await readBase(source)
        : await readFile(join(source.directory, configurationFile));
  } catch (error) {
    if (error instanceof ConfigRefusal) throw error;
    throw new ConfigRefusal('source_unavailable', 'project');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ConfigRefusal('invalid_document', 'project');
  }
}
