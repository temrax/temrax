import { gunzipSync } from 'node:zlib';
import { GitObjectError, MAX_BLOB_BYTES, objectId } from '@temrax/router';
import type { GitObject, GitObjects } from '@temrax/router';
import type { Execution } from '@temrax/supervisor/execution';

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/u;

/** Default upper bound on non-oversized bytes transferred in one selective blob batch (20 MiB). */
export const MAX_TRANSFER_BYTES = 20 * 1024 * 1024;

// Git answers in bytes, the supervisor returns text. A small Node program, started by the
// supervisor with the Git executable as its own child, streams Git output chunk-by-chunk (never
// buffering a whole repository or giant binary blob in memory), computes `diffSha256` directly
// from the diff stream, and returns gzip-compressed JSON in base64. Git reads with its global and
// system configuration, replacement refs and lazy fetching off. The parent and router verify every
// returned object against its id, so this program cannot hand the view other bytes than the named
// objects.
const STREAM_READER = `
'use strict';
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { gzipSync } = require('node:zlib');

const [mode, git, repository, base, candidate, maxBlobArg, maxTotalArg] = process.argv.slice(1);
const maxBlobBytes = maxBlobArg === 'none' ? null : Number(maxBlobArg);
const maxTotalBytes = maxTotalArg === 'none' ? null : Number(maxTotalArg);
const env = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
};
if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;

function firstLine(text) {
  return String(text || '').split(/\\r?\\n/u).find((line) => line.trim() !== '') || '';
}

function fail(op, why) {
  process.stderr.write('git ' + op + ' failed' + (why ? ': ' + why : '') + '\\n');
  process.exit(3);
}

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

function spawnGit(args) {
  const child = spawn(git, ['-C', repository, ...args], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  // Keep the previous per-process output ceiling without buffering the output.
  let remaining = 1 << 30;
  const count = (chunk) => {
    remaining -= chunk.length;
    if (remaining < 0) {
      child.kill();
      fail(args[0], 'transfer over size limit');
    }
  };
  child.stdout.on('data', count);
  child.stderr.on('data', count);
  return child;
}

function trackStderr(child) {
  let buf = '';
  child.stderr.on('data', (chunk) => {
    if (buf.length < 8192) buf += chunk.toString('utf8');
  });
  return () => firstLine(buf);
}

function runLines(args) {
  return new Promise((resolve) => {
    const op = args[0];
    const child = spawnGit(args);
    const errLine = trackStderr(child);
    let settled = false;
    let carry = '';
    const lines = [];
    child.stdin.end();
    child.stdout.on('data', (chunk) => {
      carry += chunk.toString('latin1');
      let nl;
      while ((nl = carry.indexOf('\\n')) !== -1) {
        const line = carry.slice(0, nl);
        if (line.length > 0) lines.push(line);
        carry = carry.slice(nl + 1);
      }
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      fail(op, String(err.code || err.message));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (code !== 0) fail(op, errLine());
      if (carry.length > 0) fail(op, 'incomplete object id');
      resolve(lines);
    });
  });
}

function streamDiffSha256() {
  return new Promise((resolve) => {
    const args = [
      'diff', '--no-ext-diff', '--no-textconv', '--no-color',
      '--binary', '--full-index', '--no-renames', '--end-of-options',
      base, candidate,
    ];
    const child = spawnGit(args);
    const errLine = trackStderr(child);
    const hash = createHash('sha256');
    let settled = false;
    child.stdin.end();
    child.stdout.on('data', (chunk) => hash.update(chunk));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      fail('diff', String(err.code || err.message));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (code !== 0) fail('diff', errLine());
      resolve(hash.digest('hex'));
    });
  });
}

function streamNulRecords(args, onRecord) {
  return new Promise((resolve) => {
    const op = args[0];
    const child = spawnGit(args);
    const errLine = trackStderr(child);
    let settled = false;
    let pending = Buffer.alloc(0);
    child.stdin.end();
    child.stdout.on('data', (chunk) => {
      let data = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
      let start = 0;
      let nul;
      while ((nul = data.indexOf(0, start)) !== -1) {
        onRecord(data.subarray(start, nul));
        start = nul + 1;
      }
      pending = start < data.length ? Buffer.from(data.subarray(start)) : Buffer.alloc(0);
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      fail(op, String(err.code || err.message));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (code !== 0) fail(op, errLine());
      if (pending.length > 0) fail(op, 'incomplete metadata record');
      resolve();
    });
  });
}

function writeIds(stdin, ids) {
  let index = 0;
  function pump() {
    while (index < ids.length) {
      const end = Math.min(index + 512, ids.length);
      const batch = ids.slice(index, end).join('\\n') + '\\n';
      index = end;
      if (!stdin.write(batch, 'latin1')) {
        stdin.once('drain', pump);
        return;
      }
    }
    stdin.end();
  }
  stdin.on('error', () => {});
  pump();
}

function streamCatFileBatch(ids, blobsOnly) {
  if (ids.length === 0) return Promise.resolve({ objects: [], oversized: [] });
  return new Promise((resolve) => {
    const child = spawnGit(['cat-file', '--batch']);
    const errLine = trackStderr(child);
    let settled = false;
    const objects = [];
    const oversized = [];
    let totalBytes = 0;

    let idIndex = 0;
    let state = 0; // 0 = header, 1 = body, 2 = trailer LF
    let headerChunks = [];
    let headerLen = 0;
    let curId = '';
    let curType = '';
    let curSize = 0;
    let remaining = 0;
    let curOversized = false;
    let curHash = null;
    let curBuf = null;
    let curOffset = 0;

    function abort(msg) {
      if (settled) return;
      settled = true;
      child.kill();
      process.stderr.write(msg + '\\n');
      process.exit(3);
    }

    child.stdout.on('data', (chunk) => {
      let pos = 0;
      while (pos < chunk.length) {
        if (state === 0) {
          const nl = chunk.indexOf(10, pos);
          if (nl === -1) {
            const slice = chunk.subarray(pos);
            headerChunks.push(slice);
            headerLen += slice.length;
            if (headerLen > 512) abort('git cat-file failed: header too long');
            return;
          }
          const slice = chunk.subarray(pos, nl);
          headerChunks.push(slice);
          const line = (headerChunks.length === 1 ? slice : Buffer.concat(headerChunks)).toString('latin1');
          headerChunks = [];
          headerLen = 0;
          pos = nl + 1;

          const expected = ids[idIndex++];
          const parts = line.split(' ');
          if (parts[0] !== expected || parts.length !== 3) abort('object missing');
          if (blobsOnly && parts[1] !== 'blob') abort('git cat-file failed: expected blob object');
          if (!/^\\d+$/u.test(parts[2])) abort('git cat-file failed: invalid size');
          const size = Number(parts[2]);
          if (!Number.isSafeInteger(size) || size < 0) abort('object missing');
          curId = parts[0];
          curType = parts[1];
          curSize = size;
          remaining = size;
          curOversized = curType === 'blob' && maxBlobBytes !== null && size > maxBlobBytes;
          if (curOversized) {
            curHash = createHash(curId.length === 40 ? 'sha1' : 'sha256');
            curHash.update('blob ' + size + '\\0');
            curBuf = null;
            curOffset = 0;
          } else {
            if (maxTotalBytes !== null && totalBytes + size > maxTotalBytes) {
              abort('git cat-file failed: transfer over size limit');
            }
            totalBytes += size;
            curBuf = Buffer.allocUnsafe(size);
            curOffset = 0;
            curHash = null;
          }
          if (remaining === 0) {
            if (curOversized) {
              if (curHash.digest('hex') !== curId) abort('git cat-file failed: object hash mismatch');
              oversized.push([curId, curSize]);
            } else {
              objects.push([curId, curType, '']);
            }
            state = 2;
          } else {
            state = 1;
          }
        } else if (state === 1) {
          const take = Math.min(remaining, chunk.length - pos);
          const slice = chunk.subarray(pos, pos + take);
          if (curOversized) {
            curHash.update(slice);
          } else {
            slice.copy(curBuf, curOffset);
            curOffset += take;
          }
          pos += take;
          remaining -= take;
          if (remaining === 0) {
            if (curOversized) {
              if (curHash.digest('hex') !== curId) abort('git cat-file failed: object hash mismatch');
              oversized.push([curId, curSize]);
              curHash = null;
            } else {
              objects.push([curId, curType, curBuf.toString('base64')]);
              curBuf = null;
            }
            state = 2;
          }
        } else {
          if (chunk[pos] !== 10) abort('git cat-file failed: malformed batch stream');
          pos += 1;
          state = 0;
        }
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      fail('cat-file', String(err.code || err.message));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (code !== 0) {
        fail('cat-file', errLine());
        return;
      }
      if (idIndex !== ids.length || state !== 0 || headerLen !== 0) {
        fail('cat-file', 'incomplete batch stream');
        return;
      }
      resolve({ objects, oversized });
    });

    writeIds(child.stdin, ids);
  });
}

function streamBatchSizes(ids) {
  if (ids.length === 0) return Promise.resolve({});
  return new Promise((resolve) => {
    const child = spawnGit(['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)']);
    const errLine = trackStderr(child);
    let settled = false;
    let carry = '';
    const sizes = Object.create(null);
    let count = 0;
    const consume = (line) => {
      const [id, type, sizeStr] = line.split(' ');
      if (id !== ids[count] || type !== 'blob' || !/^\\d+$/u.test(sizeStr) || !Number.isSafeInteger(Number(sizeStr))) {
        if (!settled) { settled = true; child.kill(); process.stderr.write('object missing\\n'); process.exit(3); }
        return;
      }
      sizes[id] = Number(sizeStr);
      count += 1;
    };
    child.stdout.on('data', (chunk) => {
      carry += chunk.toString('latin1');
      let nl;
      while ((nl = carry.indexOf('\\n')) !== -1) {
        const line = carry.slice(0, nl);
        if (line.length > 0) consume(line);
        carry = carry.slice(nl + 1);
      }
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      fail('cat-file', String(err.code || err.message));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (code !== 0) fail('cat-file', errLine());
      if (carry.length > 0) fail('cat-file', 'incomplete object size');
      if (count !== ids.length) { process.stderr.write('object missing\\n'); process.exit(3); }
      resolve(sizes);
    });
    writeIds(child.stdin, ids);
  });
}

async function main() {
  if (mode === 'all') {
    const ids = await runLines([
      'rev-list', '--objects', '--no-object-names', '--no-walk', '--end-of-options',
      base, candidate,
    ]);
    const [{ objects, oversized }, diffSha256] = await Promise.all([
      streamCatFileBatch(ids, false),
      streamDiffSha256(),
    ]);
    process.stdout.write(gzipSync(JSON.stringify({ objects, oversized, diffSha256 })).toString('base64') + '\\n');
    return;
  }

  if (mode === 'metadata') {
    const baseOnly = candidate === 'base-only';
    const target = baseOnly ? base : candidate;
    const wantedCommits = baseOnly || target === base ? [base] : [base, target];
    const commits = await runLines(['rev-list', '--no-walk', '--end-of-options', ...wantedCommits]);
    if (commits.length !== wantedCommits.length) fail('rev-list', 'fatal: bad object');
    const diffSha256 = baseOnly ? createHash('sha256').digest('hex') : await streamDiffSha256();

    const trees = await runLines(['rev-parse', ...wantedCommits.map((id) => id + '^{tree}')]);
    if (trees.length !== wantedCommits.length) fail('rev-parse', 'missing tree');
    const baseEntries = [];
    await streamNulRecords(['ls-tree', '-r', '-t', '-l', '-z', '--full-tree', '--end-of-options', base], (rec) => {
      const tab = rec.indexOf(9);
      if (tab < 1 || tab === rec.length - 1) fail('ls-tree', 'incomplete entry');
      const meta = rec.subarray(0, tab).toString('latin1').trim().split(/\\s+/u);
      if (meta.length !== 4) fail('ls-tree', 'incomplete entry');
      const [entryMode, entryType, entryId, sizeToken] = meta;
      const rawPath = rec.subarray(tab + 1).toString('base64');
      const type = entryMode === '040000' ? 'tree' : entryMode === '160000' ? 'commit' : 'blob';
      if (entryType !== type || !['040000', '160000', '100644', '100755', '120000'].includes(entryMode))
        fail('ls-tree', 'invalid entry');
      const bytes = type === 'blob' ? Number(sizeToken) : null;
      if (type === 'blob' ? (!/^\\d+$/u.test(sizeToken) || !Number.isSafeInteger(bytes)) : sizeToken !== '-')
        fail('ls-tree', 'invalid size');
      baseEntries.push([rawPath, entryMode, entryId, bytes]);
    });

    const diffEntries = [];
    const newBlobIds = new Set();
    if (!baseOnly && target !== base) {
      let pendingHeader = null;
      await streamNulRecords(
        ['diff', '--raw', '-t', '--ignore-submodules=none', '--no-abbrev', '-z', '--no-renames', '--end-of-options', base, target],
        (rec) => {
          if (pendingHeader === null) {
            const text = rec.toString('latin1');
            if (!text.startsWith(':')) fail('diff', 'invalid raw header');
            const parts = text.slice(1).split(' ');
            if (parts.length !== 5) fail('diff', 'incomplete raw header');
            pendingHeader = parts;
          } else {
            if (!rec.length) fail('diff', 'missing raw path');
            const [oldMode, newMode, oldId, newId, status] = pendingHeader;
            pendingHeader = null;
            diffEntries.push([rec.toString('base64'), status, oldMode, oldId, newMode, newId]);
            // A symlink has a blob size in ls-tree. Read only its metadata.
            if (newMode === '100644' || newMode === '100755' || newMode === '120000') newBlobIds.add(newId);
          }
        },
      );
      if (pendingHeader !== null) fail('diff', 'missing raw path');
    }

    const candidateSizes = await streamBatchSizes([...newBlobIds]);
    process.stdout.write(
      gzipSync(JSON.stringify({ trees, diffSha256, base: baseEntries, diff: diffEntries, candidateSizes })).toString('base64') + '\\n',
    );
    return;
  }

  if (mode === 'blobs') {
    const raw = await readStdin();
    const parsed = JSON.parse(raw);
    const ids = Array.isArray(parsed.ids) ? parsed.ids : [];
    const { objects, oversized } = await streamCatFileBatch(ids, true);
    process.stdout.write(gzipSync(JSON.stringify({ objects, oversized })).toString('base64') + '\\n');
    return;
  }

  fail('reader', 'unknown mode');
}

main().catch((err) => fail('reader', String(err && err.message ? err.message : err)));
`;

export interface GitRead {
  readonly objects: GitObjects;
  // The SHA-256 of the original diff between both commits, as Git renders it; the diff itself is
  // not kept, since it may hold what the view withholds.
  readonly diffSha256: string;
  /** Verified byte sizes of blobs skipped because they exceeded `maxBlobBytes`. */
  readonly oversized?: ReadonlyMap<string, number>;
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
  /** Optional blob byte ceiling; blobs strictly above this size are streaming-hashed and not buffered. */
  readonly maxBlobBytes?: number | undefined;
  /** Optional total non-oversized transfer ceiling in bytes. */
  readonly maxTotalBytes?: number | undefined;
  readonly onWait?: ((message: string) => void) | undefined;
}

export interface RawTreeEntry {
  readonly rawPath: Uint8Array;
  readonly mode: string;
  readonly id: string;
  readonly bytes: number | null;
}

export interface RawDiffEntry {
  readonly rawPath: Uint8Array;
  readonly status: 'A' | 'D' | 'M' | 'T';
  readonly baseMode: string | null;
  readonly baseId: string | null;
  readonly candidateMode: string | null;
  readonly candidateId: string | null;
}

export interface GitTreeMetadata {
  readonly diffSha256: string;
  readonly base: readonly RawTreeEntry[];
  readonly candidate: readonly RawTreeEntry[];
  readonly diff: readonly RawDiffEntry[];
}

export interface GitMetadataInput extends GitReadInput {
  readonly baseOnly?: boolean | undefined;
}

export interface GitBlobBatchInput {
  readonly execution: Execution;
  readonly node: string;
  readonly git: string;
  readonly repository: string;
  readonly workingFolder: string;
  readonly ids: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly deadline: number;
  readonly signal?: AbortSignal | undefined;
  readonly maxBlobBytes?: number | undefined;
  readonly maxTotalBytes?: number | undefined;
  readonly onWait?: ((message: string) => void) | undefined;
}

export interface GitBlobBatch {
  readonly objects: GitObjects;
  readonly loaded: ReadonlyMap<string, GitObject>;
  /** Verified byte sizes of requested blobs that exceeded `maxBlobBytes` and were never buffered. */
  readonly oversized: ReadonlyMap<string, number>;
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

function decodeGzipJson(stdout: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(
    gunzipSync(Buffer.from(stdout.trim(), 'base64')).toString('utf8'),
  );
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new GitReadFailure('output_unreadable');
  return parsed as Record<string, unknown>;
}

function parseObjectPairs(
  rawObjects: unknown,
  rawOversized: unknown,
  verifyHashes: boolean,
): { loaded: Map<string, GitObject>; oversized: Map<string, number> } {
  if (!Array.isArray(rawObjects) || !Array.isArray(rawOversized))
    throw new GitReadFailure('output_unreadable');
  const loaded = new Map<string, GitObject>();
  for (const entry of rawObjects) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 3 ||
      typeof entry[0] !== 'string' ||
      typeof entry[1] !== 'string' ||
      typeof entry[2] !== 'string'
    )
      throw new GitReadFailure('output_unreadable');
    const [id, type, content] = entry as [string, string, string];
    const bytes = new Uint8Array(Buffer.from(content, 'base64'));
    if (verifyHashes) {
      if (!OBJECT_ID.test(id)) throw new GitReadFailure('output_unreadable');
      if (objectId(type, bytes, id.length as 40 | 64) !== id)
        throw new GitReadFailure('output_unreadable');
    }
    loaded.set(id, { type, bytes });
  }
  const oversized = new Map<string, number>();
  for (const entry of rawOversized) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== 'string' ||
      !OBJECT_ID.test(entry[0]) ||
      typeof entry[1] !== 'number' ||
      !Number.isSafeInteger(entry[1]) ||
      entry[1] < 0
    )
      throw new GitReadFailure('output_unreadable');
    oversized.set(entry[0], entry[1]);
  }
  return { loaded, oversized };
}

function storeAdapter(store: ReadonlyMap<string, GitObject>): GitObjects {
  return {
    async read(id) {
      const object = store.get(id);
      if (!object) throw new GitObjectError(`${id} is not an object of the commit pair`);
      return object;
    },
  };
}

// Reads every object of both commits once through the supervisor using streamed `cat-file --batch`
// and streamed `diff` hashing. An object the reader did not return does not exist for the view.
export async function readGitObjects(input: GitReadInput): Promise<GitRead> {
  const maxBlobArg =
    input.maxBlobBytes === undefined ? 'none' : String(Math.max(0, Math.floor(input.maxBlobBytes)));
  const maxTotalArg =
    input.maxTotalBytes === undefined
      ? 'none'
      : String(Math.max(0, Math.floor(input.maxTotalBytes)));
  const result = await input.execution({
    executable: input.node,
    cwd: input.workingFolder,
    args: [
      '-e',
      STREAM_READER,
      'all',
      input.git,
      input.repository,
      input.base,
      input.candidate,
      maxBlobArg,
      maxTotalArg,
    ],
    env: input.environment,
    input: '',
    deadline: input.deadline,
    signal: input.signal,
    onWait: input.onWait,
  });
  if (!result.started || !result.confirmedEnd || result.code !== 0) throw readerFailure(result);
  let loaded: Map<string, GitObject>;
  let oversized: Map<string, number>;
  let diffSha256: string;
  try {
    const shape = decodeGzipJson(result.stdout);
    if (typeof shape.diffSha256 !== 'string' || !SHA256_HEX.test(shape.diffSha256))
      throw new GitReadFailure('output_unreadable');
    diffSha256 = shape.diffSha256;
    ({ loaded, oversized } = parseObjectPairs(shape.objects, shape.oversized, false));
  } catch (error) {
    if (error instanceof GitReadFailure) throw error;
    throw new GitReadFailure('output_unreadable');
  }
  return {
    objects: storeAdapter(loaded),
    diffSha256,
    ...(oversized.size > 0 ? { oversized } : {}),
  };
}

const ZERO_ID = /^0+$/u;

// A clean exit and a complete last record do not prove the stream contained every path.
// Rebuild each directory with Git's raw name ordering, including empty trees and gitlinks.
function verifyTrees(entries: readonly RawTreeEntry[], root: unknown, length: number) {
  const refuse = (): never => {
    throw new GitReadFailure('output_unreadable');
  };
  if (typeof root !== 'string' || root.length !== length || !OBJECT_ID.test(root)) return refuse();
  const trees = new Map([['', root]]);
  const children = new Map<string, { sortName: string; record: string }[]>();
  const paths = new Set<string>();
  for (const { rawPath, mode, id } of entries) {
    const path = Buffer.from(rawPath).toString('latin1');
    const slash = path.lastIndexOf('/');
    const parent = path.slice(0, slash + 1);
    const name = path.slice(slash + 1);
    if (!name || paths.has(path) || id.length !== length || !OBJECT_ID.test(id)) refuse();
    paths.add(path);
    if (mode === '040000') trees.set(path + '/', id);
    const siblings = children.get(parent) ?? [];
    const sortName = mode === '040000' ? name + '/' : name;
    const gitMode = mode === '040000' ? '40000' : mode;
    const rawId = Buffer.from(id, 'hex').toString('latin1');
    siblings.push({ sortName, record: gitMode + ' ' + name + '\0' + rawId });
    children.set(parent, siblings);
  }
  for (const parent of children.keys()) if (!trees.has(parent)) refuse();
  for (const [path, id] of trees) {
    const records = (children.get(path) ?? [])
      .sort((a, b) => (a.sortName < b.sortName ? -1 : a.sortName > b.sortName ? 1 : 0))
      .map(({ record }) => record);
    if (objectId('tree', Buffer.from(records.join(''), 'latin1'), length as 40 | 64) !== id)
      refuse();
  }
}

function decodeRawEntries(raw: unknown): RawTreeEntry[] {
  if (!Array.isArray(raw)) throw new GitReadFailure('output_unreadable');
  const entries: RawTreeEntry[] = [];
  for (const item of raw) {
    if (
      !Array.isArray(item) ||
      item.length !== 4 ||
      typeof item[0] !== 'string' ||
      typeof item[1] !== 'string' ||
      typeof item[2] !== 'string' ||
      !(item[3] === null || (typeof item[3] === 'number' && Number.isSafeInteger(item[3])))
    )
      throw new GitReadFailure('output_unreadable');
    entries.push({
      rawPath: new Uint8Array(Buffer.from(item[0], 'base64')),
      mode: item[1],
      id: item[2],
      bytes: item[3],
    });
  }
  return entries;
}

/**
 * Phase 1 of two-phase reading: streams commit validation, `diffSha256`, `diff --raw -z`, and
 * `ls-tree -r -t -l -z` metadata without loading any blob contents. Reconstructs the candidate tree
 * metadata from `base` + `diff` so unchanged entries are never transferred twice.
 */
export async function readGitMetadata(input: GitMetadataInput): Promise<GitTreeMetadata> {
  if (!OBJECT_ID.test(input.base) || (!input.baseOnly && !OBJECT_ID.test(input.candidate)))
    throw new GitReadFailure('exit', 'git rev-list failed: fatal: bad object');
  const result = await input.execution({
    executable: input.node,
    cwd: input.workingFolder,
    args: [
      '-e',
      STREAM_READER,
      'metadata',
      input.git,
      input.repository,
      input.base,
      input.baseOnly ? 'base-only' : input.candidate,
      'none',
      'none',
    ],
    env: input.environment,
    input: '',
    deadline: input.deadline,
    signal: input.signal,
    onWait: input.onWait,
  });
  if (!result.started || !result.confirmedEnd || result.code !== 0) throw readerFailure(result);
  try {
    const shape = decodeGzipJson(result.stdout);
    if (
      typeof shape.diffSha256 !== 'string' ||
      !SHA256_HEX.test(shape.diffSha256) ||
      !Array.isArray(shape.diff) ||
      !shape.candidateSizes ||
      typeof shape.candidateSizes !== 'object' ||
      Array.isArray(shape.candidateSizes)
    )
      throw new GitReadFailure('output_unreadable');
    const baseEntries = decodeRawEntries(shape.base);
    if (!Array.isArray(shape.trees)) throw new GitReadFailure('output_unreadable');
    verifyTrees(baseEntries, shape.trees[0], input.base.length);
    const candidateSizes = shape.candidateSizes as Record<string, number | null>;
    const diffEntries: RawDiffEntry[] = [];
    for (const item of shape.diff) {
      if (
        !Array.isArray(item) ||
        item.length !== 6 ||
        !item.every((part) => typeof part === 'string')
      )
        throw new GitReadFailure('output_unreadable');
      const [pathB64, status, oldMode, oldId, newMode, newId] = item as [
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      if (status !== 'A' && status !== 'D' && status !== 'M' && status !== 'T')
        throw new GitReadFailure('output_unreadable');
      diffEntries.push({
        rawPath: new Uint8Array(Buffer.from(pathB64, 'base64')),
        status,
        baseMode: oldMode === '000000' ? null : oldMode,
        baseId: ZERO_ID.test(oldId) ? null : oldId,
        candidateMode: newMode === '000000' ? null : newMode,
        candidateId: ZERO_ID.test(newId) ? null : newId,
      });
    }
    if (input.baseOnly) {
      return { diffSha256: shape.diffSha256, base: baseEntries, candidate: [], diff: [] };
    }
    const candidateMap = new Map<string, RawTreeEntry>();
    for (const entry of baseEntries)
      candidateMap.set(Buffer.from(entry.rawPath).toString('base64'), entry);
    // Git can list an addition before the deletion at the same path. Consume the
    // original entries first so a missing deletion cannot be hidden by an overwrite.
    for (const change of diffEntries) {
      if (change.status === 'A') {
        if (change.baseMode !== null || change.baseId !== null)
          throw new GitReadFailure('output_unreadable');
        continue;
      }
      const key = Buffer.from(change.rawPath).toString('base64');
      const original = candidateMap.get(key);
      if (!original || original.id !== change.baseId || original.mode !== change.baseMode)
        throw new GitReadFailure('output_unreadable');
      candidateMap.delete(key);
    }
    for (const change of diffEntries) {
      if (change.status === 'D') {
        if (change.candidateMode !== null || change.candidateId !== null)
          throw new GitReadFailure('output_unreadable');
        continue;
      }
      const key = Buffer.from(change.rawPath).toString('base64');
      if (candidateMap.has(key) || change.candidateMode === null || change.candidateId === null)
        throw new GitReadFailure('output_unreadable');
      const isBlob =
        change.candidateMode === '100644' ||
        change.candidateMode === '100755' ||
        change.candidateMode === '120000';
      const bytes = isBlob ? (candidateSizes[change.candidateId] ?? null) : null;
      if (isBlob && (typeof bytes !== 'number' || !Number.isSafeInteger(bytes)))
        throw new GitReadFailure('output_unreadable');
      candidateMap.set(key, {
        rawPath: change.rawPath,
        mode: change.candidateMode,
        id: change.candidateId,
        bytes,
      });
    }
    const candidate = [...candidateMap.values()];
    verifyTrees(candidate, shape.trees.at(-1), input.candidate.length);
    return {
      diffSha256: shape.diffSha256,
      base: baseEntries,
      candidate,
      diff: diffEntries.filter(
        ({ baseMode, candidateMode }) => baseMode !== '040000' && candidateMode !== '040000',
      ),
    };
  } catch (error) {
    if (error instanceof GitReadFailure) throw error;
    throw new GitReadFailure('output_unreadable');
  }
}

/**
 * Phase 2 of two-phase reading: streams only the requested deduplicated object IDs through
 * `git cat-file --batch`, checking each blob header size before allocating so blobs larger than
 * `maxBlobBytes` are verified by streaming hash and discarded without buffering.
 */
export async function readGitBlobs(input: GitBlobBatchInput): Promise<GitBlobBatch> {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const id of input.ids) {
    if (!OBJECT_ID.test(id)) throw new GitReadFailure('output_unreadable');
    if (!seen.has(id)) {
      seen.add(id);
      uniqueIds.push(id);
    }
  }
  if (uniqueIds.length === 0) {
    const empty = new Map<string, GitObject>();
    return { objects: storeAdapter(empty), loaded: empty, oversized: new Map() };
  }
  const maxBlobBytes = input.maxBlobBytes ?? MAX_BLOB_BYTES;
  const maxTotalBytes = input.maxTotalBytes ?? MAX_TRANSFER_BYTES;
  const result = await input.execution({
    executable: input.node,
    cwd: input.workingFolder,
    args: [
      '-e',
      STREAM_READER,
      'blobs',
      input.git,
      input.repository,
      'none',
      'none',
      String(Math.max(0, Math.floor(maxBlobBytes))),
      String(Math.max(0, Math.floor(maxTotalBytes))),
    ],
    env: input.environment,
    input: JSON.stringify({ ids: uniqueIds }),
    deadline: input.deadline,
    signal: input.signal,
    onWait: input.onWait,
  });
  if (!result.started || !result.confirmedEnd || result.code !== 0) throw readerFailure(result);
  try {
    const shape = decodeGzipJson(result.stdout);
    const { loaded, oversized } = parseObjectPairs(shape.objects, shape.oversized, true);
    for (const object of loaded.values())
      if (object.type !== 'blob') throw new GitReadFailure('output_unreadable');
    if (loaded.size + oversized.size !== uniqueIds.length)
      throw new GitReadFailure('output_unreadable');
    return { objects: storeAdapter(loaded), loaded, oversized };
  } catch (error) {
    if (error instanceof GitReadFailure) throw error;
    throw new GitReadFailure('output_unreadable');
  }
}
