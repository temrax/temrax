// Counter-test of the pre-push hook's record refs. The oracle is written from the hooks guide alone
// (README, the pre-push row, "Record refs" and the paragraph after its list), with the commit form
// of the published records note. A real push from a sandbox whose hooks are this folder to a bare
// remote below the sandbox exercises each rule family and Git-level case; the remaining pairs of
// unlisted refs, deletions, commit forms and store identity call `checkPush` via a small pool of
// worker processes on the same sandbox objects. Each case pairs a single fault with its passing twin. Objects are
// written by hand with fixed identities and times, so a case pushes the same objects on every run.
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { after, describe, test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

import { RECORD_REFS, STORE_ADDRESS, STORE_NAME } from '../lib/record-refs.ts';
import {
  HOOKS_FOLDER,
  PRIVATE_WORD,
  createSandbox,
  fakeGithubToken,
  writePrivateList,
  type Sandbox,
} from './sandbox.ts';

// ---- The oracle, from the documentation alone ----

interface Identity {
  readonly name: string;
  readonly address: string;
}

/** One tree entry as the oracle reads it. */
interface EntryView {
  readonly type: 'blob' | 'tree';
  readonly mode: string;
  readonly name: string;
  /** The SHA-256 of a blob's own bytes; null for a tree. */
  readonly bytesDigest: string | null;
}

/** Where the destination holds a commit before the push. */
type Held = 'nowhere' | 'below-record-namespace' | 'outside-record-namespace';

/** One commit the pushed object reaches, as the oracle reads it. */
interface ChainCommit {
  readonly author: Identity;
  readonly committer: Identity;
  readonly parents: number;
  /** The exact message, line ends included. */
  readonly message: string;
  /** A header besides tree, parent, author and committer, such as `encoding`. */
  readonly extraHeader: boolean;
  readonly entries: readonly EntryView[];
  readonly privateWord: boolean;
  readonly secret: boolean;
  readonly held: Held;
  /** The remote ref's tip before the push reaches this commit. */
  readonly inOldTip: boolean;
}

/** The object a push update names. */
type PushedObject = 'commit' | 'blob' | 'tree' | 'tag-of-commit' | 'tag-of-tree';

/** One push update: the remote ref, its state before the push, the object and its commits. */
interface PushUpdate {
  readonly remoteRef: string;
  readonly deletion: boolean;
  readonly remoteExists: boolean;
  /** The new tip descends from the remote tip; read only when the remote ref exists. */
  readonly fastForward: boolean;
  readonly object: PushedObject;
  /** Every commit the pushed object reaches. */
  readonly chain: readonly ChainCommit[];
}

type Rule =
  | 'record-ref-unlisted'
  | 'record-ref-deletion'
  | 'non-fast-forward'
  | 'record-commit-form'
  | 'object-not-commit'
  | 'noreply-address'
  | 'search-list'
  | 'gitleaks';

/** The rules a push breaks, and rules the guide lets the hook name besides. */
interface Verdict {
  readonly rules: ReadonlySet<Rule>;
  readonly alsoAllowed: ReadonlySet<Rule>;
}

const RECORD_NAMESPACE = 'refs/temrax/';
const APPROVALS = 'refs/temrax/approvals';
const CHOICES = 'refs/temrax/choices';
const CONTRACTS = 'refs/temrax/contracts';
const RESULTS = 'refs/temrax/results';
const VERDICTS = 'refs/temrax/verdicts';
/** The five record refs and the exact message of each store, line end included. */
const STORE_MESSAGES: ReadonlyMap<string, string> = new Map([
  [APPROVALS, 'temrax plan approval\n'],
  [CHOICES, 'temrax contract-choice\n'],
  [CONTRACTS, 'temrax contract revision\n'],
  [RESULTS, 'temrax role-result\n'],
  [VERDICTS, 'temrax verdict\n'],
]);
const STORE_IDENTITY: Identity = { name: 'Temrax verify', address: 'verify@temrax.invalid' };
/** A GitHub noreply address: `<id>+<login>@` or `<login>@users.noreply.github.com`. */
const NOREPLY_ADDRESS = /^(?:[0-9]+\+)?[A-Za-z0-9-]+@users\.noreply\.github\.com$/u;
const REGULAR_BLOB_MODE = '100644';

function isSameIdentity(left: Identity, right: Identity): boolean {
  return left.name === right.name && left.address === right.address;
}

/** A tree of regular blobs, each named by the SHA-256 of its own bytes. */
function isStoreTree(entries: readonly EntryView[]): boolean {
  return entries.every(
    (entry) =>
      entry.type === 'blob' && entry.mode === REGULAR_BLOB_MODE && entry.name === entry.bytesDigest,
  );
}

function isInStoreForm(commit: ChainCommit, message: string): boolean {
  return (
    isStoreTree(commit.entries) &&
    commit.parents <= 1 &&
    isSameIdentity(commit.author, STORE_IDENTITY) &&
    isSameIdentity(commit.committer, STORE_IDENTITY) &&
    commit.message === message &&
    !commit.extraHeader
  );
}

function hasNoreplyAddresses(commit: ChainCommit): boolean {
  return (
    NOREPLY_ADDRESS.test(commit.author.address) && NOREPLY_ADDRESS.test(commit.committer.address)
  );
}

function isBranchOrTag(ref: string): boolean {
  return ref.startsWith('refs/heads/') || ref.startsWith('refs/tags/');
}

/** A commit, or for a branch or tag an annotated tag of one. */
function isAcceptedObject(ref: string, object: PushedObject): boolean {
  return object === 'commit' || (object === 'tag-of-commit' && isBranchOrTag(ref));
}

/**
 * The commits the hook reads. For a record ref, those the update adds to it: its whole chain when
 * new, every commit after its old tip otherwise, also one held under another ref. For a new branch
 * or tag every commit the destination does not hold outside the record namespace; otherwise those
 * it does not hold.
 */
function checkedCommits(update: PushUpdate): readonly ChainCommit[] {
  if (STORE_MESSAGES.has(update.remoteRef)) {
    return update.chain.filter((commit) => !commit.inOldTip);
  }
  if (!update.remoteExists && isBranchOrTag(update.remoteRef)) {
    return update.chain.filter((commit) => commit.held !== 'outside-record-namespace');
  }
  return update.chain.filter((commit) => commit.held === 'nowhere');
}

/** The rules one push update breaks; no rule means the push passes. */
function expectedVerdict(update: PushUpdate): Verdict {
  const rules = new Set<Rule>();
  const alsoAllowed = new Set<Rule>();
  const storeMessage = STORE_MESSAGES.get(update.remoteRef);
  if (update.remoteRef.startsWith(RECORD_NAMESPACE) && storeMessage === undefined) {
    rules.add('record-ref-unlisted');
  }
  if (update.deletion) {
    if (storeMessage !== undefined) rules.add('record-ref-deletion');
    return { rules, alsoAllowed };
  }
  if (update.remoteExists && !update.fastForward) rules.add('non-fast-forward');
  if (storeMessage !== undefined && update.object !== 'commit') {
    rules.add('record-commit-form');
    // The paragraph after the list names the record refs under `object-not-commit` too.
    alsoAllowed.add('object-not-commit');
  } else if (!isAcceptedObject(update.remoteRef, update.object)) {
    rules.add('object-not-commit');
  }
  for (const commit of checkedCommits(update)) {
    if (storeMessage !== undefined) {
      if (!isInStoreForm(commit, storeMessage)) rules.add('record-commit-form');
    } else if (!hasNoreplyAddresses(commit)) {
      rules.add('noreply-address');
    }
    if (commit.privateWord) rules.add('search-list');
    if (commit.secret) rules.add('gitleaks');
  }
  return { rules, alsoAllowed };
}

// ---- Objects written by hand ----

interface BlobEntry {
  readonly name: string;
  readonly content: string;
  readonly mode?: string;
  readonly secret?: boolean;
}

interface FolderEntry {
  readonly name: string;
  readonly folder: readonly TreeEntry[];
}

type TreeEntry = BlobEntry | FolderEntry;

interface CommitSpec {
  readonly tree: readonly TreeEntry[];
  readonly parents: readonly string[];
  readonly author: Identity;
  readonly committer: Identity;
  readonly message: string;
  readonly extraHeader?: string;
}

const TEST_IDENTITY: Identity = {
  name: 'temrax-test',
  address: '1+temrax-test@users.noreply.github.com',
};
const FIXED_TIME = '1767225600 +0000';
const FOLDER_MODE = '040000';

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function recordText(kind: string, round: number): string {
  return `{"kind":"${kind}","round":${round}}\n`;
}

/** A record blob named by the SHA-256 of its bytes, as the stores name them. */
function record(content: string, secret = false): BlobEntry {
  return { name: sha256(content), content, secret };
}

function isBlob(entry: TreeEntry): entry is BlobEntry {
  return 'content' in entry;
}

function blobsOf(entries: readonly TreeEntry[]): BlobEntry[] {
  return entries.flatMap((entry) => (isBlob(entry) ? [entry] : blobsOf(entry.folder)));
}

function entryView(entry: TreeEntry): EntryView {
  return isBlob(entry)
    ? {
        type: 'blob',
        mode: entry.mode ?? REGULAR_BLOB_MODE,
        name: entry.name,
        bytesDigest: sha256(entry.content),
      }
    : { type: 'tree', mode: FOLDER_MODE, name: entry.name, bytesDigest: null };
}

function storeMessage(ref: string): string {
  const message = STORE_MESSAGES.get(ref);
  if (message === undefined) throw new Error(`no store message for ${ref}`);
  return message;
}

function storeCommit(
  ref: string,
  records: readonly TreeEntry[],
  parents: readonly string[] = [],
): CommitSpec {
  return {
    tree: records,
    parents,
    author: STORE_IDENTITY,
    committer: STORE_IDENTITY,
    message: storeMessage(ref),
  };
}

function noteCommit(parents: readonly string[] = [], note = 'a note\n'): CommitSpec {
  return {
    tree: [{ name: 'note.txt', content: note }],
    parents,
    author: TEST_IDENTITY,
    committer: TEST_IDENTITY,
    message: 'Add a note\n',
  };
}

function rawCommit(spec: CommitSpec, tree: string): string {
  const headers = [
    `tree ${tree}`,
    ...spec.parents.map((parent) => `parent ${parent}`),
    `author ${spec.author.name} <${spec.author.address}> ${FIXED_TIME}`,
    `committer ${spec.committer.name} <${spec.committer.address}> ${FIXED_TIME}`,
  ];
  if (spec.extraHeader !== undefined) headers.push(spec.extraHeader);
  return `${headers.join('\n')}\n\n${spec.message}`;
}

function rawTag(target: string, type: 'commit' | 'tree', name: string): string {
  const tagger = `${TEST_IDENTITY.name} <${TEST_IDENTITY.address}> ${FIXED_TIME}`;
  return `object ${target}\ntype ${type}\ntag ${name}\ntagger ${tagger}\n\nRelease one\n`;
}

interface PushResult {
  readonly status: number | null;
  readonly stderr: string;
}

const ZERO_OBJECT_ID = '0'.repeat(40);
const GIT_ENV_KEYS = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_TERMINAL_PROMPT'] as const;
const LIB_URLS = [
  pathToFileURL(path.resolve(import.meta.dirname, '../lib/checks.ts')).href,
  pathToFileURL(path.resolve(import.meta.dirname, '../lib/report.ts')).href,
  pathToFileURL(path.resolve(import.meta.dirname, '../lib/search-list.ts')).href,
] as const;

const PURE_WORKER_SOURCE = `
import readline from 'node:readline';
const [checksUrl, reportUrl, listUrl] = process.argv.slice(1);
const { checkPush } = await import(checksUrl);
const { NamePrinter, formatFinding } = await import(reportUrl);
const { loadSearchListFromGit } = await import(listUrl);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line) continue;
  const req = JSON.parse(line);
  const previousCwd = process.cwd();
  const previousEnv = new Map();
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('GIT_')) previousEnv.set(key, value);
  }
  for (const key of Object.keys(req.env)) {
    if (!previousEnv.has(key)) previousEnv.set(key, process.env[key]);
  }
  try {
    for (const key of previousEnv.keys()) delete process.env[key];
    for (const [key, value] of Object.entries(req.env)) {
      if (value !== undefined) process.env[key] = value;
    }
    process.chdir(req.repo);
    const searchList = loadSearchListFromGit();
    const findings = checkPush(searchList, req.remote, req.input);
    const stderr =
      findings.length === 0
        ? ''
        : findings.map((finding) => formatFinding(finding, new NamePrinter(searchList))).join('\\n');
    process.stdout.write(
      JSON.stringify({ id: req.id, status: findings.length === 0 ? 0 : 1, stderr }) + '\\n',
    );
  } catch (error) {
    process.stdout.write(
      JSON.stringify({ id: req.id, status: 2, stderr: String(error) }) + '\\n',
    );
  } finally {
    process.chdir(previousCwd);
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
`;

interface PureWorkerSlot {
  readonly child: ChildProcessWithoutNullStreams;
  readonly pending: Map<number, { resolve: (r: PushResult) => void; reject: (e: Error) => void }>;
  buffer: string;
}

/** Small persistent pool so in-process `checkPush` runs asynchronously without blocking pushes. */
class PureCheckPool {
  readonly #size: number;
  readonly #slots: PureWorkerSlot[] = [];
  #nextId = 1;
  #cursor = 0;

  constructor(size: number) {
    this.#size = size;
  }

  #createSlot(): PureWorkerSlot {
    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', PURE_WORKER_SOURCE, ...LIB_URLS],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    const slot: PureWorkerSlot = { child, pending: new Map(), buffer: '' };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      slot.buffer += chunk;
      let newline: number;
      while ((newline = slot.buffer.indexOf('\n')) >= 0) {
        const line = slot.buffer.slice(0, newline);
        slot.buffer = slot.buffer.slice(newline + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as { id: number; status: number; stderr: string };
        const waiter = slot.pending.get(msg.id);
        if (waiter) {
          slot.pending.delete(msg.id);
          waiter.resolve({ status: msg.status, stderr: msg.stderr });
        }
      }
    });
    child.stderr.resume();
    const failAll = (reason: string): void => {
      for (const waiter of slot.pending.values()) waiter.reject(new Error(reason));
      slot.pending.clear();
    };
    child.on('error', (error) => failAll(`checkPush worker failed: ${error.message}`));
    child.on('close', (code) => failAll(`checkPush worker exited (${code ?? 'signal'})`));
    return slot;
  }

  #pickSlot(): PureWorkerSlot {
    if (this.#slots.length < this.#size) {
      const slot = this.#createSlot();
      this.#slots.push(slot);
      return slot;
    }
    let best = this.#slots[this.#cursor % this.#slots.length]!;
    this.#cursor += 1;
    for (const slot of this.#slots) {
      if (slot.pending.size < best.pending.size) best = slot;
    }
    return best;
  }

  run(
    repo: string,
    remote: string,
    input: string,
    env: Record<string, string>,
  ): Promise<PushResult> {
    const slot = this.#pickSlot();
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      slot.pending.set(id, { resolve, reject });
      slot.child.stdin.write(`${JSON.stringify({ id, repo, remote, input, env })}\n`);
    });
  }

  close(): void {
    for (const slot of this.#slots) slot.child.stdin.end();
    this.#slots.length = 0;
  }
}

const PURE_CHECKS_AT_ONCE = Math.min(4, availableParallelism());
const purePool = new PureCheckPool(PURE_CHECKS_AT_ONCE);

/** A sandbox with the hooks of this folder, the private list, and a bare remote below it. */
class World {
  readonly #sandbox: Sandbox;
  readonly #remote: string;
  readonly #specs = new Map<string, CommitSpec>();
  readonly #tags = new Map<string, { readonly target: string; readonly type: 'commit' | 'tree' }>();
  readonly #blobs = new Set<string>();
  readonly #seeds: { readonly ref: string; readonly commit: string }[] = [];

  constructor() {
    this.#sandbox = createSandbox();
    this.#remote = path.join(this.#sandbox.root, 'remote.git').replaceAll('\\', '/');
    this.#run(['init', '-q', '--bare', this.#remote]);
    this.#run(['remote', 'add', 'origin', this.#remote]);
    this.#run(['config', 'core.hooksPath', HOOKS_FOLDER]);
    const list = writePrivateList(path.join(this.#sandbox.root, 'private'));
    this.#run(['config', 'temrax.privateCheck', list]);
  }

  #run(args: readonly string[], cwd?: string, input?: string): string {
    const result = this.#sandbox.git(args, { cwd, input });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
    return result.stdout.trim();
  }

  blob(content: string): string {
    const id = this.#run(['hash-object', '-w', '--stdin'], undefined, content);
    this.#blobs.add(id);
    return id;
  }

  tree(entries: readonly TreeEntry[]): string {
    const lines = entries.map((entry) => {
      if (isBlob(entry)) {
        return `${entry.mode ?? REGULAR_BLOB_MODE} blob ${this.blob(entry.content)}\t${entry.name}`;
      }
      return `${FOLDER_MODE} tree ${this.tree(entry.folder)}\t${entry.name}`;
    });
    return this.#run(['mktree'], undefined, lines.map((line) => `${line}\n`).join(''));
  }

  /** Writes the commit and its tree locally; answers its ID. */
  commit(spec: CommitSpec): string {
    const raw = rawCommit(spec, this.tree(spec.tree));
    const id = this.#run(['hash-object', '-t', 'commit', '-w', '--stdin'], undefined, raw);
    this.#specs.set(id, spec);
    return id;
  }

  /** Writes an annotated tag of a commit or a tree; answers its ID. */
  tag(target: string, type: 'commit' | 'tree', name: string): string {
    const raw = rawTag(target, type, name);
    const id = this.#run(['hash-object', '-t', 'tag', '-w', '--stdin'], undefined, raw);
    this.#tags.set(id, { target, type });
    return id;
  }

  /** Sets a remote ref by a fetch on the remote's side, so no hook judges the seed. */
  seed(ref: string, commit: string): void {
    this.#seeds.push({ ref, commit });
    const local = `refs/seed/${this.#seeds.length}`;
    this.#run(['update-ref', local, commit]);
    this.#run(
      ['fetch', '-q', '--no-tags', this.#sandbox.repository, `+${local}:${ref}`],
      this.#remote,
    );
  }

  objectKind(id: string): PushedObject {
    if (this.#specs.has(id)) return 'commit';
    const tag = this.#tags.get(id);
    if (tag !== undefined) return tag.type === 'commit' ? 'tag-of-commit' : 'tag-of-tree';
    return this.#blobs.has(id) ? 'blob' : 'tree';
  }

  /** Every commit the object reaches, read from the specs this world wrote. */
  #chain(id: string): string[] {
    const tag = this.#tags.get(id);
    if (tag !== undefined) return tag.type === 'commit' ? this.#chain(tag.target) : [];
    const seen: string[] = [];
    const visit = (commit: string): void => {
      const spec = this.#specs.get(commit);
      if (spec === undefined || seen.includes(commit)) return;
      seen.push(commit);
      spec.parents.forEach(visit);
    };
    visit(id);
    return seen;
  }

  #held(commit: string): Held {
    const holders = this.#seeds.filter((seed) => this.#chain(seed.commit).includes(commit));
    if (holders.some((seed) => !seed.ref.startsWith(RECORD_NAMESPACE))) {
      return 'outside-record-namespace';
    }
    return holders.length > 0 ? 'below-record-namespace' : 'nowhere';
  }

  /** The commits the remote ref's tip reaches, by its latest seed. */
  #oldChain(ref: string): string[] {
    const seed = this.#seeds.findLast((entry) => entry.ref === ref);
    return seed === undefined ? [] : this.#chain(seed.commit);
  }

  /** Marks a commit as the pushing repository's shallow boundary: Git reads it without parents. */
  markShallow(commit: string): void {
    this.#sandbox.write('.git/shallow', `${commit}\n`);
  }

  /** What the oracle reads of each commit the object reaches; the specs, not Git, are the source. */
  chainViews(id: string, ref: string): ChainCommit[] {
    const oldChain = this.#oldChain(ref);
    return this.#chain(id).map((commit) => {
      const spec = this.#specs.get(commit);
      if (spec === undefined) throw new Error(`no spec for ${commit}`);
      const blobs = blobsOf(spec.tree);
      return {
        author: spec.author,
        committer: spec.committer,
        parents: spec.parents.length,
        message: spec.message,
        extraHeader: spec.extraHeader !== undefined,
        entries: spec.tree.map(entryView),
        privateWord: blobs.some((blob) => blob.content.includes(PRIVATE_WORD)),
        secret: blobs.some((blob) => blob.secret === true),
        held: this.#held(commit),
        inOldTip: oldChain.includes(commit),
      };
    });
  }

  remoteTip(ref: string): string | null {
    const result = this.#sandbox.git(['show-ref', '--verify', '--hash', ref], {
      cwd: this.#remote,
    });
    return result.status === 0 ? result.stdout.trim() : null;
  }

  /** Runs the pre-push hook's checker in a pooled worker, without spawning `git push`. */
  checkPush(
    remoteRef: string,
    newTip: string | null,
    remoteTip: string | null,
  ): Promise<PushResult> {
    const localRef = newTip === null ? '(delete)' : newTip;
    const localObjectId = newTip ?? ZERO_OBJECT_ID;
    const remoteObjectId = remoteTip ?? ZERO_OBJECT_ID;
    const input = `${localRef} ${localObjectId} ${remoteRef} ${remoteObjectId}\n`;
    const env: Record<string, string> = {};
    for (const key of GIT_ENV_KEYS) {
      const value = this.#sandbox.env[key];
      if (value !== undefined) env[key] = value;
    }
    return purePool.run(this.#sandbox.repository, this.#remote, input, env);
  }

  /** Runs `git push` without blocking, so pushes of several cases overlap. */
  push(refspec: string, dryRun: boolean): Promise<PushResult> {
    const args = ['push', '--no-progress', ...(dryRun ? ['--dry-run'] : []), 'origin', refspec];
    return new Promise((resolve, reject) => {
      const child = spawn('git', args, {
        cwd: this.#sandbox.repository,
        env: this.#sandbox.env,
        windowsHide: true,
      });
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.stdout.resume();
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stderr }));
    });
  }

  dispose(): void {
    this.#sandbox.dispose();
  }
}

// ---- Cases ----

/** One push: the refspec, what the oracle reads, and the remote tip after a passing push. */
interface Push {
  readonly refspec: string;
  /**
   * A remote never writes a non-commit to a branch, so a push whose hook verdict is asked there
   * runs as a dry run; Git runs the pre-push hook for it all the same.
   */
  readonly dryRun: boolean;
  readonly update: PushUpdate;
  readonly newTip: string | null;
}

type Build = (world: World) => Push;

interface Pair {
  readonly name: string;
  readonly fault: Build;
  readonly twin: Build;
  /** Runs `checkPush` in process instead of spawning a real `git push`. */
  readonly pure?: boolean;
}

function pure(pair: Pair): Pair {
  return { ...pair, pure: true };
}

/** The remote ref before the push: absent, behind the new tip, or on another line. */
type RemoteState = 'absent' | 'behind' | 'diverged';

interface UpdateOptions {
  readonly remote?: RemoteState;
  readonly dryRun?: boolean;
}

function updateTo(world: World, ref: string, object: string, options: UpdateOptions = {}): Push {
  const remote = options.remote ?? 'absent';
  return {
    refspec: `${remote === 'diverged' ? '+' : ''}${object}:${ref}`,
    dryRun: options.dryRun ?? false,
    update: {
      remoteRef: ref,
      deletion: false,
      remoteExists: remote !== 'absent',
      fastForward: remote === 'behind',
      object: world.objectKind(object),
      chain: world.chainViews(object, ref),
    },
    newTip: object,
  };
}

function deletionOf(ref: string): Push {
  return {
    refspec: `:${ref}`,
    dryRun: false,
    update: {
      remoteRef: ref,
      deletion: true,
      remoteExists: true,
      fastForward: false,
      object: 'commit',
      chain: [],
    },
    newTip: null,
  };
}

function unlistedPair(ref: string, branch: string): Pair {
  return {
    name: `an update of ${ref}, outside the list`,
    fault: (world) => updateTo(world, ref, world.commit(noteCommit())),
    twin: (world) => updateTo(world, branch, world.commit(noteCommit())),
  };
}

function deletionPair(ref: string): Pair {
  return {
    name: `a deletion of ${ref}`,
    fault: (world) => {
      world.seed(ref, world.commit(storeCommit(ref, [FIRST])));
      return deletionOf(ref);
    },
    twin: (world) => {
      const base = world.commit(storeCommit(ref, [FIRST]));
      world.seed(ref, base);
      const next = world.commit(storeCommit(ref, [FIRST, SECOND], [base]));
      return updateTo(world, ref, next, { remote: 'behind' });
    },
  };
}

/** A store commit with one change; the twin is the same commit without it. */
function formPair(
  name: string,
  ref: string,
  change: (spec: CommitSpec) => CommitSpec,
  onStore = false,
): Pair {
  const seeded = record(recordText('seeded', 1));
  const added = record(recordText('added', 2));
  const build =
    (withChange: boolean): Build =>
    (world) => {
      let parents: string[] = [];
      let tree: TreeEntry[] = [added];
      if (onStore) {
        const base = world.commit(storeCommit(ref, [seeded]));
        world.seed(ref, base);
        parents = [base];
        tree = [seeded, added];
      }
      const spec = storeCommit(ref, tree, parents);
      const tip = world.commit(withChange ? change(spec) : spec);
      return updateTo(world, ref, tip, { remote: onStore ? 'behind' : 'absent' });
    };
  return { name: `${name} on ${ref}`, fault: build(true), twin: build(false) };
}

/** Every record blob of the commit with one change. */
function withBlobs(change: (blob: BlobEntry) => BlobEntry): (spec: CommitSpec) => CommitSpec {
  return (spec) => ({ ...spec, tree: blobsOf(spec.tree).map(change) });
}

/** A store commit pushed to a branch; the twin carries the test's noreply identity. */
function storeIdentityOnBranchPair(branch: string): Pair {
  const records = [record(recordText('verdict', 1))];
  return {
    name: `the store identity on ${branch}`,
    fault: (world) => updateTo(world, branch, world.commit(storeCommit(VERDICTS, records))),
    twin: (world) => {
      const spec = {
        ...storeCommit(VERDICTS, records),
        author: TEST_IDENTITY,
        committer: TEST_IDENTITY,
      };
      return updateTo(world, branch, world.commit(spec));
    },
  };
}

/** A record ref named a blob, a tree or a tag; the twin names the store commit. */
function recordObjectPair(ref: string, kind: 'blob' | 'tree' | 'tag'): Pair {
  const records = [record(recordText(kind, 1))];
  return {
    name: `a ${kind} on ${ref}`,
    fault: (world) => {
      const commit = world.commit(storeCommit(ref, records));
      const objects = {
        blob: () => world.blob(records[0]?.content ?? ''),
        tree: () => world.tree(records),
        tag: () => world.tag(commit, 'commit', 'record-tag'),
      };
      return updateTo(world, ref, objects[kind]());
    },
    twin: (world) => updateTo(world, ref, world.commit(storeCommit(ref, records))),
  };
}

/** A branch or tag named a blob or a tree; the twin names a commit or an annotated tag of one. */
function refObjectPair(ref: string, kind: 'blob' | 'tree', twinKind: 'commit' | 'tag'): Pair {
  return {
    name: `a ${kind} on ${ref}`,
    fault: (world) => {
      const tree: TreeEntry[] = [{ name: 'note.txt', content: 'a note\n' }];
      const object = kind === 'blob' ? world.blob('a note\n') : world.tree(tree);
      return updateTo(world, ref, object);
    },
    twin: (world) => {
      const commit = world.commit(noteCommit());
      return updateTo(
        world,
        ref,
        twinKind === 'commit' ? commit : world.tag(commit, 'commit', 'v1'),
      );
    },
  };
}

/** An annotated tag of a tree; the twin is an annotated tag of a commit. */
function tagOfTreePair(ref: string, dryRun: boolean): Pair {
  return {
    name: `an annotated tag of a tree on ${ref}`,
    fault: (world) => {
      const tree = world.tree([{ name: 'note.txt', content: 'a note\n' }]);
      return updateTo(world, ref, world.tag(tree, 'tree', 'v1'), { dryRun });
    },
    twin: (world) => {
      const commit = world.commit(noteCommit());
      return updateTo(world, ref, world.tag(commit, 'commit', 'v1'), { dryRun });
    },
  };
}

/** A new ref made from a commit the destination holds under `heldAt`; the twin holds it elsewhere. */
function knownCommitPair(
  name: string,
  ref: string,
  commitFor: (twin: boolean) => CommitSpec,
  heldAt: { readonly fault: string; readonly twin: string },
): Pair {
  const build =
    (twin: boolean): Build =>
    (world) => {
      const known = world.commit(commitFor(twin));
      world.seed(twin ? heldAt.twin : heldAt.fault, known);
      return updateTo(world, ref, known);
    };
  return { name, fault: build(false), twin: build(true) };
}

const OTHER_NAME = 'Temrax Verify';
const OTHER_ADDRESS = 'verify@temrax.example';
const FIRST = record(recordText('first', 1));
const SECOND = record(recordText('second', 2));

const PAIRS: readonly Pair[] = [
  // Refs below refs/temrax/ outside the list.
  unlistedPair('refs/temrax/reports/7', 'refs/heads/reports-7'),
  pure(unlistedPair('refs/temrax/acceptances', 'refs/heads/acceptances')),
  pure(unlistedPair('refs/temrax/decisions', 'refs/heads/decisions')),
  pure(unlistedPair('refs/temrax/verdicts/old', 'refs/heads/verdicts-old')),
  pure(unlistedPair('refs/temrax/observation', 'refs/heads/observation')),
  pure(unlistedPair('refs/temrax/old/results', 'refs/heads/old-results')),
  // Deletions.
  deletionPair(VERDICTS),
  pure(deletionPair(CONTRACTS)),
  pure({
    name: 'a deletion of refs/temrax/reports/7, outside the list',
    fault: (world) => {
      world.seed('refs/temrax/reports/7', world.commit(noteCommit()));
      return deletionOf('refs/temrax/reports/7');
    },
    twin: (world) => {
      world.seed('refs/heads/reports-7', world.commit(noteCommit()));
      return deletionOf('refs/heads/reports-7');
    },
  }),
  // Forced rewrites.
  {
    name: `a forced rewrite of ${RESULTS}`,
    fault: (world) => {
      world.seed(RESULTS, world.commit(storeCommit(RESULTS, [FIRST])));
      const other = world.commit(storeCommit(RESULTS, [SECOND]));
      return updateTo(world, RESULTS, other, { remote: 'diverged' });
    },
    twin: (world) => {
      const base = world.commit(storeCommit(RESULTS, [FIRST]));
      world.seed(RESULTS, base);
      const next = world.commit(storeCommit(RESULTS, [FIRST, SECOND], [base]));
      return updateTo(world, RESULTS, next, { remote: 'behind' });
    },
  },
  {
    name: `a rewind of ${CHOICES} to an older commit`,
    fault: (world) => {
      const base = world.commit(storeCommit(CHOICES, [FIRST]));
      world.seed(CHOICES, world.commit(storeCommit(CHOICES, [FIRST, SECOND], [base])));
      return updateTo(world, CHOICES, base, { remote: 'diverged' });
    },
    twin: (world) => {
      const base = world.commit(storeCommit(CHOICES, [FIRST]));
      const tip = world.commit(storeCommit(CHOICES, [FIRST, SECOND], [base]));
      world.seed(CHOICES, tip);
      const third = record(recordText('third', 3));
      const next = world.commit(storeCommit(CHOICES, [FIRST, SECOND, third], [tip]));
      return updateTo(world, CHOICES, next, { remote: 'behind' });
    },
  },
  {
    name: 'a forced rewrite of a branch',
    fault: (world) => {
      world.seed('refs/heads/topic', world.commit(noteCommit()));
      const other = world.commit(noteCommit([], 'another note\n'));
      return updateTo(world, 'refs/heads/topic', other, { remote: 'diverged' });
    },
    twin: (world) => {
      const base = world.commit(noteCommit());
      world.seed('refs/heads/topic', base);
      const next = world.commit(noteCommit([base], 'another note\n'));
      return updateTo(world, 'refs/heads/topic', next, { remote: 'behind' });
    },
  },
  // Commit forms on the record refs.
  formPair('a noreply identity', VERDICTS, (spec) => ({
    ...spec,
    author: TEST_IDENTITY,
    committer: TEST_IDENTITY,
  })),
  pure(
    formPair('another committer name', RESULTS, (spec) => ({
      ...spec,
      committer: { ...STORE_IDENTITY, name: OTHER_NAME },
    })),
  ),
  pure(
    formPair(
      'another author address',
      CHOICES,
      (spec) => ({ ...spec, author: { ...STORE_IDENTITY, address: OTHER_ADDRESS } }),
      true,
    ),
  ),
  pure(
    formPair('another message', CONTRACTS, (spec) => ({
      ...spec,
      message: 'temrax contract revisions\n',
    })),
  ),
  pure(
    formPair(
      'the message of another store',
      RESULTS,
      (spec) => ({ ...spec, message: storeMessage(VERDICTS) }),
      true,
    ),
  ),
  pure(
    formPair('the message without its line end', CHOICES, (spec) => ({
      ...spec,
      message: storeMessage(CHOICES).trimEnd(),
    })),
  ),
  pure(
    formPair('a body after the message', VERDICTS, (spec) => ({
      ...spec,
      message: `${storeMessage(VERDICTS)}\nA body.\n`,
    })),
  ),
  pure(
    formPair(
      'an empty line after the message',
      CONTRACTS,
      (spec) => ({ ...spec, message: `${storeMessage(CONTRACTS)}\n` }),
      true,
    ),
  ),
  pure(
    formPair('an encoding header', CONTRACTS, (spec) => ({
      ...spec,
      extraHeader: 'encoding ISO-8859-1',
    })),
  ),
  pure(
    formPair('a folder in the tree', RESULTS, (spec) => ({
      ...spec,
      tree: [{ name: sha256('folder'), folder: spec.tree }],
    })),
  ),
  pure(
    formPair(
      'a blob not named by a digest',
      CHOICES,
      withBlobs((blob) => ({ ...blob, name: 'record.json' })),
    ),
  ),
  pure(
    formPair(
      'a blob named by its 40-hex SHA-1',
      VERDICTS,
      withBlobs((blob) => ({
        ...blob,
        name: createHash('sha1').update(blob.content, 'utf8').digest('hex'),
      })),
    ),
  ),
  pure(
    formPair(
      "a 64-hex name that is not the SHA-256 of the blob's bytes",
      VERDICTS,
      withBlobs((blob) => ({ ...blob, name: sha256(`another ${blob.content}`) })),
      true,
    ),
  ),
  pure(
    formPair(
      'an executable record blob',
      RESULTS,
      withBlobs((blob) => ({ ...blob, mode: '100755' })),
    ),
  ),
  pure(
    formPair(
      'a symbolic link entry',
      CHOICES,
      withBlobs((blob) => ({ ...blob, mode: '120000' })),
    ),
  ),
  pure({
    name: `two parents on ${VERDICTS}`,
    fault: (world) => {
      const base = world.commit(storeCommit(VERDICTS, [FIRST]));
      world.seed(VERDICTS, base);
      const side = world.commit(storeCommit(VERDICTS, [SECOND]));
      const merge = world.commit(storeCommit(VERDICTS, [FIRST, SECOND], [base, side]));
      return updateTo(world, VERDICTS, merge, { remote: 'behind' });
    },
    twin: (world) => {
      const base = world.commit(storeCommit(VERDICTS, [FIRST]));
      world.seed(VERDICTS, base);
      const next = world.commit(storeCommit(VERDICTS, [FIRST, SECOND], [base]));
      return updateTo(world, VERDICTS, next, { remote: 'behind' });
    },
  }),
  pure({
    name: `another message in the older of two brought commits on ${VERDICTS}`,
    fault: (world) => {
      const older = world.commit({
        ...storeCommit(VERDICTS, [FIRST]),
        message: 'temrax verdicts\n',
      });
      return updateTo(
        world,
        VERDICTS,
        world.commit(storeCommit(VERDICTS, [FIRST, SECOND], [older])),
      );
    },
    twin: (world) => {
      const older = world.commit(storeCommit(VERDICTS, [FIRST]));
      return updateTo(
        world,
        VERDICTS,
        world.commit(storeCommit(VERDICTS, [FIRST, SECOND], [older])),
      );
    },
  }),
  // A record ref takes a commit only.
  recordObjectPair(VERDICTS, 'blob'),
  recordObjectPair(CONTRACTS, 'tree'),
  recordObjectPair(RESULTS, 'tag'),
  // Every other ref takes a commit, or for a branch or tag an annotated tag of one.
  refObjectPair('refs/heads/blob', 'blob', 'commit'),
  refObjectPair('refs/heads/tree', 'tree', 'commit'),
  refObjectPair('refs/tags/blob', 'blob', 'tag'),
  refObjectPair('refs/tags/tree', 'tree', 'commit'),
  tagOfTreePair('refs/tags/v1', false),
  tagOfTreePair('refs/heads/release', true),
  // Commits the destination already holds.
  knownCommitPair(
    `a new ${VERDICTS} made from a commit the destination holds on a branch`,
    VERDICTS,
    (twin) => (twin ? storeCommit(VERDICTS, [FIRST]) : noteCommit()),
    { fault: 'refs/heads/main', twin: 'refs/heads/store' },
  ),
  {
    name: `a new ${CHOICES} on top of a commit the destination holds on a branch`,
    fault: (world) => {
      const known = world.commit(noteCommit());
      world.seed('refs/heads/main', known);
      return updateTo(world, CHOICES, world.commit(storeCommit(CHOICES, [FIRST], [known])));
    },
    twin: (world) => {
      const known = world.commit(storeCommit(CHOICES, [SECOND]));
      world.seed('refs/heads/store', known);
      return updateTo(world, CHOICES, world.commit(storeCommit(CHOICES, [FIRST], [known])));
    },
  },
  knownCommitPair(
    `a new branch made from a record commit the destination holds on ${VERDICTS}`,
    'refs/heads/copy',
    () => storeCommit(VERDICTS, [FIRST]),
    { fault: VERDICTS, twin: 'refs/heads/other' },
  ),
  knownCommitPair(
    `a new tag made from a record commit the destination holds on ${RESULTS}`,
    'refs/tags/copy',
    () => storeCommit(RESULTS, [FIRST]),
    { fault: RESULTS, twin: 'refs/heads/other' },
  ),
  {
    name: `a new branch on top of a record commit the destination holds on ${CONTRACTS}`,
    fault: (world) => {
      const known = world.commit(storeCommit(CONTRACTS, [FIRST]));
      world.seed(CONTRACTS, known);
      return updateTo(world, 'refs/heads/topic', world.commit(noteCommit([known])));
    },
    twin: (world) => {
      const known = world.commit(storeCommit(CONTRACTS, [FIRST]));
      world.seed('refs/heads/other', known);
      return updateTo(world, 'refs/heads/topic', world.commit(noteCommit([known])));
    },
  },
  // The store identity anywhere else.
  storeIdentityOnBranchPair('refs/heads/records'),
  pure(storeIdentityOnBranchPair('refs/heads/temrax/verdicts')),
  pure({
    name: 'the store identity as committer only, on a branch',
    fault: (world) =>
      updateTo(
        world,
        'refs/heads/topic',
        world.commit({ ...noteCommit(), committer: STORE_IDENTITY }),
      ),
    twin: (world) => updateTo(world, 'refs/heads/topic', world.commit(noteCommit())),
  }),
  // Record blobs against the search list and gitleaks.
  {
    name: `a private word in a record blob on ${VERDICTS}`,
    fault: (world) => {
      const blob = record(`{"kind":"verdict","note":"${PRIVATE_WORD}"}\n`);
      return updateTo(world, VERDICTS, world.commit(storeCommit(VERDICTS, [blob])));
    },
    twin: (world) => {
      const blob = record('{"kind":"verdict","note":"plain"}\n');
      return updateTo(world, VERDICTS, world.commit(storeCommit(VERDICTS, [blob])));
    },
  },
  {
    name: `a secret in a record blob on ${RESULTS}`,
    fault: (world) => {
      const blob = record(`{"kind":"role-result","note":"${fakeGithubToken()}"}\n`, true);
      return updateTo(world, RESULTS, world.commit(storeCommit(RESULTS, [blob])));
    },
    twin: (world) => {
      const blob = record('{"kind":"role-result","note":"plain"}\n');
      return updateTo(world, RESULTS, world.commit(storeCommit(RESULTS, [blob])));
    },
  },
  {
    name: `a private word in a blob of the older brought commit on ${CHOICES}`,
    fault: (world) => {
      const older = world.commit(storeCommit(CHOICES, [record(`{"note":"${PRIVATE_WORD}"}\n`)]));
      return updateTo(world, CHOICES, world.commit(storeCommit(CHOICES, [SECOND], [older])));
    },
    twin: (world) => {
      const older = world.commit(storeCommit(CHOICES, [record('{"note":"plain"}\n')]));
      return updateTo(world, CHOICES, world.commit(storeCommit(CHOICES, [SECOND], [older])));
    },
  },
  // Every commit after the old tip, also one the destination holds under another ref.
  {
    name: `an existing ${VERDICTS} moved forward to a commit the destination holds on a branch`,
    fault: (world) => {
      const base = world.commit(storeCommit(VERDICTS, [FIRST]));
      world.seed(VERDICTS, base);
      const known = world.commit(noteCommit([base]));
      world.seed('refs/heads/side', known);
      return updateTo(world, VERDICTS, known, { remote: 'behind' });
    },
    twin: (world) => {
      const base = world.commit(storeCommit(VERDICTS, [FIRST]));
      world.seed(VERDICTS, base);
      const known = world.commit(storeCommit(VERDICTS, [FIRST, SECOND], [base]));
      world.seed('refs/heads/side', known);
      return updateTo(world, VERDICTS, known, { remote: 'behind' });
    },
  },
  // A shallow boundary in the pushing repository hides no part of a new record ref's chain.
  {
    name: `a new ${CONTRACTS} whose store-form tip is a shallow boundary over an out-of-form parent`,
    fault: (world) => {
      const hidden = world.commit(noteCommit());
      const tip = world.commit(storeCommit(CONTRACTS, [FIRST], [hidden]));
      world.markShallow(tip);
      return updateTo(world, CONTRACTS, tip);
    },
    twin: (world) => {
      const parent = world.commit(storeCommit(CONTRACTS, [SECOND]));
      return updateTo(world, CONTRACTS, world.commit(storeCommit(CONTRACTS, [FIRST], [parent])));
    },
  },
];

// ---- Running the pushes ----

/** Rules whose names the hook prints; a single fault must name no other of them. */
const NAMED_RULES: readonly Rule[] = [
  'record-ref-unlisted',
  'record-ref-deletion',
  'non-fast-forward',
  'record-commit-form',
  'object-not-commit',
  'noreply-address',
];

/** A search-list hit names the private list by its label; gitleaks names itself. */
function assertRuleNamed(rule: Rule, stderr: string): void {
  if (rule === 'search-list') assert.match(stderr, /private list/u);
  else if (rule === 'gitleaks') assert.match(stderr, /gitleaks/iu);
  else assert.ok(stderr.includes(rule), `the hook should name ${rule}:\n${stderr}`);
}

function namedRules(stderr: string): Rule[] {
  return NAMED_RULES.filter((rule) => stderr.includes(rule));
}

/** A case's push, its result and the remote ref's tip before and after it. */
interface PushRun {
  readonly push: Push;
  readonly result: PushResult;
  readonly before: string | null;
  readonly after: string | null;
}

async function runPureCheck(build: Build): Promise<PushRun> {
  const world = new World();
  try {
    const push = build(world);
    const before = world.remoteTip(push.update.remoteRef);
    const result = await world.checkPush(push.update.remoteRef, push.newTip, before);
    return { push, result, before, after: before };
  } finally {
    world.dispose();
  }
}

async function runPush(build: Build): Promise<PushRun> {
  const world = new World();
  try {
    const push = build(world);
    const before = world.remoteTip(push.update.remoteRef);
    const result = await world.push(push.refspec, push.dryRun);
    return { push, result, before, after: world.remoteTip(push.update.remoteRef) };
  } finally {
    world.dispose();
  }
}

async function assertPushAsOracle(
  t: TestContext,
  build: Build,
  blocked: boolean,
  pure = false,
): Promise<void> {
  const { push, result, before, after } = pure ? await runPureCheck(build) : await runPush(build);
  const { rules, alsoAllowed } = expectedVerdict(push.update);
  // The case itself must be a fault or a twin as the oracle reads it.
  assert.equal(rules.size > 0, blocked, `oracle: ${[...rules].join(', ') || 'pass'}`);
  if (rules.size === 0) {
    assert.equal(result.status, 0, `the push should pass:\n${result.stderr}`);
    if (!pure) assert.equal(after, push.dryRun ? before : push.newTip, 'the remote ref');
    return;
  }
  assert.notEqual(result.status, 0, 'the push should be blocked');
  for (const rule of rules) assertRuleNamed(rule, result.stderr);
  const named = namedRules(result.stderr);
  const others = named.filter((rule) => !rules.has(rule) && !alsoAllowed.has(rule));
  assert.deepEqual(others, [], `no other rule should be named:\n${result.stderr}`);
  const besides = named.filter((rule) => alsoAllowed.has(rule));
  if (besides.length > 0) t.diagnostic(`also named: ${besides.join(', ')}`);
  assert.ok(!result.stderr.includes(PRIVATE_WORD), 'a finding never prints the matched text');
  assert.ok(!/ghp_[A-Za-z0-9]{36}/u.test(result.stderr), 'a finding never prints the secret');
  if (!pure) assert.equal(after, before, 'the remote ref should stay');
}

test('the hook lists exactly the five record refs of the guide and the store identity', () => {
  assert.deepEqual([...RECORD_REFS.keys()].sort(), [...STORE_MESSAGES.keys()].sort());
  assert.equal(STORE_NAME, STORE_IDENTITY.name);
  assert.equal(STORE_ADDRESS, STORE_IDENTITY.address);
});

// Each case has its own sandbox, so pushes run side by side; the hook's time dominates.
const PUSHES_AT_ONCE = Math.min(4, availableParallelism());

describe('record refs: each fault beside its passing twin', { concurrency: PUSHES_AT_ONCE }, () => {
  after(() => purePool.close());
  for (const pair of PAIRS) {
    test(`blocked: ${pair.name}`, (t) => assertPushAsOracle(t, pair.fault, true, pair.pure));
    test(`passes: twin of ${pair.name}`, (t) => assertPushAsOracle(t, pair.twin, false, pair.pure));
  }
});
