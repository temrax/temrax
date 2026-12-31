import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, parse } from 'node:path';
import { ConfigRefusal } from '@temrax/schema/config';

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

function askGit(source: BaseSource, args: readonly string[], input: Buffer): Promise<GitAnswer> {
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

const configurationFile = 'temrax.config.json';

/**
 * Why a commit gives no configuration: its ID names nothing here, it names no commit with that
 * content, the commit has no such regular file, or an object holds something else than its ID says.
 */
export type NoConfiguration = 'no_object' | 'no_commit' | 'no_file' | 'unreadable';

/** What `cat-file --batch` is asked to read the configuration at a commit: the commit, its tree, the file. */
const questionNames = (commit: string) =>
  [commit, `${commit}^{tree}`, `${commit}:${configurationFile}`] as const;
export const configurationQuestion = (commit: string): Buffer =>
  Buffer.from(questionNames(commit).join('\n') + '\n', 'utf8');

class UnreadableAnswer extends Error {}

/** Whether these are the bytes the ID names. Git gives out the bytes of an object without this check. */
function isContentOf(object: string, type: 'blob' | 'commit' | 'tree', bytes: Buffer): boolean {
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

/** The object of the one regular file `name` in the bytes of a tree, or `null`. */
function regularFileIn(tree: Buffer, idBytes: number, name: string): string | null {
  const wanted = Buffer.from(name, 'utf8');
  const files: (string | null)[] = [];
  for (let start = 0; start < tree.length;) {
    const space = tree.indexOf(0x20, start);
    const nul = tree.indexOf(0, start);
    const end = nul + 1 + idBytes;
    if (space < 0 || nul < space || end > tree.length) throw new UnreadableAnswer();
    if (tree.subarray(space + 1, nul).equals(wanted)) {
      // Git takes an unusual mode of a regular file for one of the two that it writes itself.
      const mode = Number.parseInt(tree.toString('latin1', start, space), 8);
      files.push((mode & 0o170000) === 0o100000 ? tree.toString('hex', nul + 1, end) : null);
    }
    start = end;
  }
  return files.length === 1 ? files[0]! : null;
}

function readAnswer(commit: string, output: Buffer): Buffer | NoConfiguration {
  const [commitName, treeName, fileName] = questionNames(commit);
  const { found: top, end: treeStart } = batchAnswer(output, 0, commitName);
  if (top === null) return 'no_object';
  if (top.type !== 'commit' || top.object !== commit || !isContentOf(commit, 'commit', top.bytes))
    return 'no_commit';
  const { found: tree, end: fileStart } = batchAnswer(output, treeStart, treeName);
  if (
    tree?.type !== 'tree' ||
    !top.bytes.toString('latin1').startsWith(`tree ${tree.object}\n`) ||
    !isContentOf(tree.object, 'tree', tree.bytes)
  )
    return 'unreadable';
  const listed = regularFileIn(tree.bytes, commit.length / 2, configurationFile);
  if (listed === null) return 'no_file';
  const { found: file, end } = batchAnswer(output, fileStart, fileName);
  // A forged tree can point a file entry at a tag or at an object that is not there.
  if (file === null || (file.object === listed && file.type !== 'blob')) return 'no_file';
  if (file.object !== listed || !isContentOf(listed, 'blob', file.bytes) || end !== output.length)
    return 'unreadable';
  return file.bytes;
}

/**
 * The configuration's bytes from Git's answer to `configurationQuestion`, or why there are none. The
 * commit, its tree and the file each have to hash to the ID that names them. Nothing is kept: every
 * reading asks Git again.
 */
export function configurationAnswer(commit: string, answer: GitAnswer): Buffer | NoConfiguration {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(commit)) return 'no_commit';
  // Without a single answer Git could not open the repository, which then has no such commit.
  if (answer.code !== 0) return answer.stdout.length === 0 ? 'no_object' : 'unreadable';
  try {
    return readAnswer(commit, answer.stdout);
  } catch (error) {
    if (error instanceof UnreadableAnswer) return 'unreadable';
    throw error;
  }
}

async function readBase(source: BaseSource): Promise<Buffer> {
  const question = configurationQuestion(source.commit);
  const bytes = configurationAnswer(
    source.commit,
    await askGit(source, ['cat-file', '--batch'], question),
  );
  if (bytes === 'no_object' || bytes === 'no_file')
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
