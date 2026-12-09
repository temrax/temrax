// Counter-test of the pre-push hook's record refs. The oracle is written from the hooks guide alone
// (README, the pre-push row and "Record refs"), with the commit form of the published records note.
// Every case is a real push from a sandbox whose hooks are this folder to a bare remote below the
// sandbox: a single fault beside its passing twin. Commits are written by hand with fixed identities
// and times, so the objects a case pushes are the same on every run.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { describe, test, type TestContext } from 'node:test';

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

/** One commit a push update brings, as the oracle reads it. */
interface BroughtCommit {
  readonly author: Identity;
  readonly committer: Identity;
  readonly parents: number;
  /** The exact message, line ends included. */
  readonly message: string;
  /** A header besides tree, parent, author and committer, such as `encoding`. */
  readonly extraHeader: boolean;
  /** Every tree entry is a blob named by a 64-hex digest. */
  readonly digestBlobsOnly: boolean;
  readonly privateWord: boolean;
  readonly secret: boolean;
}

/** One push update: the remote ref, its state before the push and the commits it brings. */
interface PushUpdate {
  readonly remoteRef: string;
  readonly deletion: boolean;
  readonly remoteExists: boolean;
  /** The new tip descends from the remote tip; read only when the remote ref exists. */
  readonly fastForward: boolean;
  readonly commits: readonly BroughtCommit[];
}

type Rule =
  | 'record-ref-unlisted'
  | 'record-ref-deletion'
  | 'non-fast-forward'
  | 'record-commit-form'
  | 'noreply-address'
  | 'search-list'
  | 'gitleaks';

const RECORD_NAMESPACE = 'refs/temrax/';
const CHOICES = 'refs/temrax/choices';
const CONTRACTS = 'refs/temrax/contracts';
const RESULTS = 'refs/temrax/results';
const VERDICTS = 'refs/temrax/verdicts';
/** The four record refs and the exact message of each store, line end included. */
const STORE_MESSAGES: ReadonlyMap<string, string> = new Map([
  [CHOICES, 'temrax contract-choice\n'],
  [CONTRACTS, 'temrax contract revision\n'],
  [RESULTS, 'temrax role-result\n'],
  [VERDICTS, 'temrax verdict\n'],
]);
const STORE_IDENTITY: Identity = { name: 'Temrax verify', address: 'verify@temrax.invalid' };
/** A GitHub noreply address: `<id>+<login>@` or `<login>@users.noreply.github.com`. */
const NOREPLY_ADDRESS = /^(?:[0-9]+\+)?[A-Za-z0-9-]+@users\.noreply\.github\.com$/u;

function isSameIdentity(left: Identity, right: Identity): boolean {
  return left.name === right.name && left.address === right.address;
}

function isInStoreForm(commit: BroughtCommit, message: string): boolean {
  return (
    isSameIdentity(commit.author, STORE_IDENTITY) &&
    isSameIdentity(commit.committer, STORE_IDENTITY) &&
    commit.parents <= 1 &&
    commit.message === message &&
    !commit.extraHeader &&
    commit.digestBlobsOnly
  );
}

function hasNoreplyAddresses(commit: BroughtCommit): boolean {
  return (
    NOREPLY_ADDRESS.test(commit.author.address) && NOREPLY_ADDRESS.test(commit.committer.address)
  );
}

/** The rules one push update breaks; an empty set means the push passes. */
function expectedRules(update: PushUpdate): ReadonlySet<Rule> {
  const rules = new Set<Rule>();
  const storeMessage = STORE_MESSAGES.get(update.remoteRef);
  if (update.remoteRef.startsWith(RECORD_NAMESPACE) && storeMessage === undefined) {
    rules.add('record-ref-unlisted');
  }
  if (update.deletion) {
    if (storeMessage !== undefined) rules.add('record-ref-deletion');
    return rules;
  }
  if (update.remoteExists && !update.fastForward) rules.add('non-fast-forward');
  for (const commit of update.commits) {
    if (storeMessage !== undefined) {
      if (!isInStoreForm(commit, storeMessage)) rules.add('record-commit-form');
    } else if (!hasNoreplyAddresses(commit)) {
      rules.add('noreply-address');
    }
    if (commit.privateWord) rules.add('search-list');
    if (commit.secret) rules.add('gitleaks');
  }
  return rules;
}

// ---- Commits written by hand ----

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
const DIGEST_NAME = /^[0-9a-f]{64}$/u;
const BLOB_MODE = '100644';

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

/** What the oracle reads of a commit spec; the spec, not Git, is the source. */
function broughtCommit(spec: CommitSpec): BroughtCommit {
  const blobs = blobsOf(spec.tree);
  return {
    author: spec.author,
    committer: spec.committer,
    parents: spec.parents.length,
    message: spec.message,
    extraHeader: spec.extraHeader !== undefined,
    digestBlobsOnly: spec.tree.every((entry) => isBlob(entry) && DIGEST_NAME.test(entry.name)),
    privateWord: blobs.some((blob) => blob.content.includes(PRIVATE_WORD)),
    secret: blobs.some((blob) => blob.secret === true),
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

interface PushResult {
  readonly status: number | null;
  readonly stderr: string;
}

/** A sandbox with the hooks of this folder, the private list, and a bare remote below it. */
class World {
  readonly #sandbox: Sandbox;
  readonly #remote: string;
  readonly #specs = new Map<string, CommitSpec>();
  #seeds = 0;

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

  #tree(entries: readonly TreeEntry[]): string {
    const lines = entries.map((entry) => {
      if (isBlob(entry)) {
        const blob = this.#run(['hash-object', '-w', '--stdin'], undefined, entry.content);
        return `${entry.mode ?? BLOB_MODE} blob ${blob}\t${entry.name}`;
      }
      return `040000 tree ${this.#tree(entry.folder)}\t${entry.name}`;
    });
    return this.#run(['mktree'], undefined, lines.map((line) => `${line}\n`).join(''));
  }

  /** Writes the commit and its tree locally; answers its ID. */
  commit(spec: CommitSpec): string {
    const raw = rawCommit(spec, this.#tree(spec.tree));
    const id = this.#run(['hash-object', '-t', 'commit', '-w', '--stdin'], undefined, raw);
    this.#specs.set(id, spec);
    return id;
  }

  brought(id: string): BroughtCommit {
    const spec = this.#specs.get(id);
    if (spec === undefined) throw new Error(`no spec for ${id}`);
    return broughtCommit(spec);
  }

  /** Sets a remote ref by a fetch on the remote's side, so no hook judges the seed. */
  seed(ref: string, commit: string): void {
    this.#seeds += 1;
    const local = `refs/seed/${this.#seeds}`;
    this.#run(['update-ref', local, commit]);
    this.#run(
      ['fetch', '-q', '--no-tags', this.#sandbox.repository, `+${local}:${ref}`],
      this.#remote,
    );
  }

  remoteTip(ref: string): string | null {
    const result = this.#sandbox.git(['show-ref', '--verify', '--hash', ref], {
      cwd: this.#remote,
    });
    return result.status === 0 ? result.stdout.trim() : null;
  }

  /** Runs `git push` without blocking, so pushes of several cases overlap. */
  push(refspec: string): Promise<PushResult> {
    return new Promise((resolve, reject) => {
      const child = spawn('git', ['push', '--no-progress', 'origin', refspec], {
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
  readonly update: PushUpdate;
  readonly newTip: string | null;
}

type Build = (world: World) => Push;

interface Pair {
  readonly name: string;
  readonly fault: Build;
  readonly twin: Build;
}

/** The remote ref before the push: absent, behind the new tip, or on another line. */
type RemoteState = 'absent' | 'behind' | 'diverged';

function updateTo(
  world: World,
  ref: string,
  tip: string,
  remote: RemoteState,
  brought: readonly string[] = [tip],
): Push {
  return {
    refspec: `${remote === 'diverged' ? '+' : ''}${tip}:${ref}`,
    update: {
      remoteRef: ref,
      deletion: false,
      remoteExists: remote !== 'absent',
      fastForward: remote === 'behind',
      commits: brought.map((id) => world.brought(id)),
    },
    newTip: tip,
  };
}

function deletionOf(ref: string): Push {
  return {
    refspec: `:${ref}`,
    update: { remoteRef: ref, deletion: true, remoteExists: true, fastForward: false, commits: [] },
    newTip: null,
  };
}

function unlistedPair(ref: string, branch: string): Pair {
  return {
    name: `an update of ${ref}, outside the list`,
    fault: (world) => updateTo(world, ref, world.commit(noteCommit()), 'absent'),
    twin: (world) => updateTo(world, branch, world.commit(noteCommit()), 'absent'),
  };
}

function deletionPair(ref: string): Pair {
  const first = record(recordText('first', 1));
  const second = record(recordText('second', 2));
  return {
    name: `a deletion of ${ref}`,
    fault: (world) => {
      world.seed(ref, world.commit(storeCommit(ref, [first])));
      return deletionOf(ref);
    },
    twin: (world) => {
      const base = world.commit(storeCommit(ref, [first]));
      world.seed(ref, base);
      return updateTo(
        world,
        ref,
        world.commit(storeCommit(ref, [first, second], [base])),
        'behind',
      );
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
      return updateTo(world, ref, tip, onStore ? 'behind' : 'absent');
    };
  return { name: `${name} on ${ref}`, fault: build(true), twin: build(false) };
}

/** A store commit pushed to a branch; the twin carries the test's noreply identity. */
function storeIdentityOnBranchPair(branch: string): Pair {
  const records = [record(recordText('verdict', 1))];
  return {
    name: `the store identity on ${branch}`,
    fault: (world) =>
      updateTo(world, branch, world.commit(storeCommit(VERDICTS, records)), 'absent'),
    twin: (world) => {
      const spec = {
        ...storeCommit(VERDICTS, records),
        author: TEST_IDENTITY,
        committer: TEST_IDENTITY,
      };
      return updateTo(world, branch, world.commit(spec), 'absent');
    },
  };
}

const OTHER_NAME = 'Temrax Verify';
const OTHER_ADDRESS = 'verify@temrax.example';
const FIRST = record(recordText('first', 1));
const SECOND = record(recordText('second', 2));

const PAIRS: readonly Pair[] = [
  // Refs below refs/temrax/ outside the list.
  unlistedPair('refs/temrax/reports/7', 'refs/heads/reports-7'),
  unlistedPair('refs/temrax/acceptances', 'refs/heads/acceptances'),
  unlistedPair('refs/temrax/decisions', 'refs/heads/decisions'),
  unlistedPair('refs/temrax/verdicts/old', 'refs/heads/verdicts-old'),
  unlistedPair('refs/temrax/observation', 'refs/heads/observation'),
  unlistedPair('refs/temrax/old/results', 'refs/heads/old-results'),
  // Deletions.
  deletionPair(VERDICTS),
  deletionPair(CONTRACTS),
  {
    name: 'a deletion of refs/temrax/reports/7, outside the list',
    fault: (world) => {
      world.seed('refs/temrax/reports/7', world.commit(noteCommit()));
      return deletionOf('refs/temrax/reports/7');
    },
    twin: (world) => {
      world.seed('refs/heads/reports-7', world.commit(noteCommit()));
      return deletionOf('refs/heads/reports-7');
    },
  },
  // Forced rewrites.
  {
    name: `a forced rewrite of ${RESULTS}`,
    fault: (world) => {
      world.seed(RESULTS, world.commit(storeCommit(RESULTS, [FIRST])));
      return updateTo(world, RESULTS, world.commit(storeCommit(RESULTS, [SECOND])), 'diverged');
    },
    twin: (world) => {
      const base = world.commit(storeCommit(RESULTS, [FIRST]));
      world.seed(RESULTS, base);
      return updateTo(
        world,
        RESULTS,
        world.commit(storeCommit(RESULTS, [FIRST, SECOND], [base])),
        'behind',
      );
    },
  },
  {
    name: `a rewind of ${CHOICES} to an older commit`,
    fault: (world) => {
      const base = world.commit(storeCommit(CHOICES, [FIRST]));
      world.seed(CHOICES, world.commit(storeCommit(CHOICES, [FIRST, SECOND], [base])));
      return updateTo(world, CHOICES, base, 'diverged', []);
    },
    twin: (world) => {
      const base = world.commit(storeCommit(CHOICES, [FIRST]));
      const tip = world.commit(storeCommit(CHOICES, [FIRST, SECOND], [base]));
      world.seed(CHOICES, tip);
      const third = record(recordText('third', 3));
      return updateTo(
        world,
        CHOICES,
        world.commit(storeCommit(CHOICES, [FIRST, SECOND, third], [tip])),
        'behind',
      );
    },
  },
  {
    name: 'a forced rewrite of a branch',
    fault: (world) => {
      world.seed('refs/heads/topic', world.commit(noteCommit()));
      return updateTo(
        world,
        'refs/heads/topic',
        world.commit(noteCommit([], 'another note\n')),
        'diverged',
      );
    },
    twin: (world) => {
      const base = world.commit(noteCommit());
      world.seed('refs/heads/topic', base);
      return updateTo(
        world,
        'refs/heads/topic',
        world.commit(noteCommit([base], 'another note\n')),
        'behind',
      );
    },
  },
  // Commit forms on the record refs.
  formPair('a noreply identity', VERDICTS, (spec) => ({
    ...spec,
    author: TEST_IDENTITY,
    committer: TEST_IDENTITY,
  })),
  formPair('another committer name', RESULTS, (spec) => ({
    ...spec,
    committer: { ...STORE_IDENTITY, name: OTHER_NAME },
  })),
  formPair(
    'another author address',
    CHOICES,
    (spec) => ({ ...spec, author: { ...STORE_IDENTITY, address: OTHER_ADDRESS } }),
    true,
  ),
  formPair('another message', CONTRACTS, (spec) => ({
    ...spec,
    message: 'temrax contract revisions\n',
  })),
  formPair(
    'the message of another store',
    RESULTS,
    (spec) => ({ ...spec, message: storeMessage(VERDICTS) }),
    true,
  ),
  formPair('the message without its line end', CHOICES, (spec) => ({
    ...spec,
    message: storeMessage(CHOICES).trimEnd(),
  })),
  formPair('a body after the message', VERDICTS, (spec) => ({
    ...spec,
    message: `${storeMessage(VERDICTS)}\nA body.\n`,
  })),
  formPair(
    'an empty line after the message',
    CONTRACTS,
    (spec) => ({
      ...spec,
      message: `${storeMessage(CONTRACTS)}\n`,
    }),
    true,
  ),
  formPair('an encoding header', CONTRACTS, (spec) => ({
    ...spec,
    extraHeader: 'encoding ISO-8859-1',
  })),
  formPair('a folder in the tree', RESULTS, (spec) => ({
    ...spec,
    tree: [{ name: sha256('folder'), folder: spec.tree }],
  })),
  formPair('a blob not named by a digest', CHOICES, (spec) => ({
    ...spec,
    tree: blobsOf(spec.tree).map((blob, index) => ({ ...blob, name: `record-${index}.json` })),
  })),
  formPair('a blob named by a 40-hex digest', VERDICTS, (spec) => ({
    ...spec,
    tree: blobsOf(spec.tree).map((blob) => ({
      ...blob,
      name: createHash('sha1').update(blob.content, 'utf8').digest('hex'),
    })),
  })),
  {
    name: `two parents on ${VERDICTS}`,
    fault: (world) => {
      const base = world.commit(storeCommit(VERDICTS, [FIRST]));
      world.seed(VERDICTS, base);
      const side = world.commit(storeCommit(VERDICTS, [SECOND]));
      const merge = world.commit(storeCommit(VERDICTS, [FIRST, SECOND], [base, side]));
      return updateTo(world, VERDICTS, merge, 'behind', [side, merge]);
    },
    twin: (world) => {
      const base = world.commit(storeCommit(VERDICTS, [FIRST]));
      world.seed(VERDICTS, base);
      return updateTo(
        world,
        VERDICTS,
        world.commit(storeCommit(VERDICTS, [FIRST, SECOND], [base])),
        'behind',
      );
    },
  },
  {
    name: `another message in the older of two brought commits on ${VERDICTS}`,
    fault: (world) => {
      const older = world.commit({
        ...storeCommit(VERDICTS, [FIRST]),
        message: 'temrax verdicts\n',
      });
      const tip = world.commit(storeCommit(VERDICTS, [FIRST, SECOND], [older]));
      return updateTo(world, VERDICTS, tip, 'absent', [older, tip]);
    },
    twin: (world) => {
      const older = world.commit(storeCommit(VERDICTS, [FIRST]));
      const tip = world.commit(storeCommit(VERDICTS, [FIRST, SECOND], [older]));
      return updateTo(world, VERDICTS, tip, 'absent', [older, tip]);
    },
  },
  // The store identity anywhere else.
  storeIdentityOnBranchPair('refs/heads/records'),
  storeIdentityOnBranchPair('refs/heads/temrax/verdicts'),
  {
    name: 'the store identity as committer only, on a branch',
    fault: (world) =>
      updateTo(
        world,
        'refs/heads/topic',
        world.commit({ ...noteCommit(), committer: STORE_IDENTITY }),
        'absent',
      ),
    twin: (world) => updateTo(world, 'refs/heads/topic', world.commit(noteCommit()), 'absent'),
  },
  // Record blobs against the search list and gitleaks.
  {
    name: `a private word in a record blob on ${VERDICTS}`,
    fault: (world) => {
      const blob = record(`{"kind":"verdict","note":"${PRIVATE_WORD}"}\n`);
      return updateTo(world, VERDICTS, world.commit(storeCommit(VERDICTS, [blob])), 'absent');
    },
    twin: (world) => {
      const blob = record('{"kind":"verdict","note":"plain"}\n');
      return updateTo(world, VERDICTS, world.commit(storeCommit(VERDICTS, [blob])), 'absent');
    },
  },
  {
    name: `a secret in a record blob on ${RESULTS}`,
    fault: (world) => {
      const blob = record(`{"kind":"role-result","note":"${fakeGithubToken()}"}\n`, true);
      return updateTo(world, RESULTS, world.commit(storeCommit(RESULTS, [blob])), 'absent');
    },
    twin: (world) => {
      const blob = record('{"kind":"role-result","note":"plain"}\n');
      return updateTo(world, RESULTS, world.commit(storeCommit(RESULTS, [blob])), 'absent');
    },
  },
  {
    name: `a private word in a blob of the older brought commit on ${CHOICES}`,
    fault: (world) => {
      const older = world.commit(storeCommit(CHOICES, [record(`{"note":"${PRIVATE_WORD}"}\n`)]));
      const tip = world.commit(storeCommit(CHOICES, [SECOND], [older]));
      return updateTo(world, CHOICES, tip, 'absent', [older, tip]);
    },
    twin: (world) => {
      const older = world.commit(storeCommit(CHOICES, [record('{"note":"plain"}\n')]));
      const tip = world.commit(storeCommit(CHOICES, [SECOND], [older]));
      return updateTo(world, CHOICES, tip, 'absent', [older, tip]);
    },
  },
];

/** Cases the guide leaves open: the real answer is reported, not judged. */
const PROBES: readonly { readonly name: string; readonly build: Build }[] = [
  {
    name: `a 64-hex blob name that is not the blob's SHA-256, on ${VERDICTS}`,
    build: (world) => {
      const blob = { ...FIRST, name: sha256('another text') };
      return updateTo(world, VERDICTS, world.commit(storeCommit(VERDICTS, [blob])), 'absent');
    },
  },
  {
    name: `an executable record blob on ${RESULTS}`,
    build: (world) => {
      const blob = { ...FIRST, mode: '100755' };
      return updateTo(world, RESULTS, world.commit(storeCommit(RESULTS, [blob])), 'absent');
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

async function runPush(build: Build): Promise<PushRun> {
  const world = new World();
  try {
    const push = build(world);
    const before = world.remoteTip(push.update.remoteRef);
    const result = await world.push(push.refspec);
    return { push, result, before, after: world.remoteTip(push.update.remoteRef) };
  } finally {
    world.dispose();
  }
}

async function assertPushAsOracle(build: Build, blocked: boolean): Promise<void> {
  const { push, result, before, after } = await runPush(build);
  const rules = expectedRules(push.update);
  // The case itself must be a fault or a twin as the oracle reads it.
  assert.equal(rules.size > 0, blocked, `oracle: ${[...rules].join(', ') || 'pass'}`);
  if (rules.size === 0) {
    assert.equal(result.status, 0, `the push should pass:\n${result.stderr}`);
    assert.equal(after, push.newTip, 'the remote ref should move');
    return;
  }
  assert.notEqual(result.status, 0, 'the push should be blocked');
  for (const rule of rules) assertRuleNamed(rule, result.stderr);
  const others = namedRules(result.stderr).filter((rule) => !rules.has(rule));
  assert.deepEqual(others, [], `no other rule should be named:\n${result.stderr}`);
  assert.ok(!result.stderr.includes(PRIVATE_WORD), 'a finding never prints the matched text');
  assert.ok(!/ghp_[A-Za-z0-9]{36}/u.test(result.stderr), 'a finding never prints the secret');
  assert.equal(after, before, 'the remote ref should stay');
}

test('the hook lists exactly the four record refs of the guide and the store identity', () => {
  assert.deepEqual([...RECORD_REFS.keys()].sort(), [...STORE_MESSAGES.keys()].sort());
  assert.equal(STORE_NAME, STORE_IDENTITY.name);
  assert.equal(STORE_ADDRESS, STORE_IDENTITY.address);
});

// Each case has its own sandbox, so pushes run side by side; the hook's time dominates.
const PUSHES_AT_ONCE = Math.min(4, availableParallelism());

describe('record refs: each fault beside its passing twin', { concurrency: PUSHES_AT_ONCE }, () => {
  for (const pair of PAIRS) {
    test(`blocked: ${pair.name}`, () => assertPushAsOracle(pair.fault, true));
    test(`passes: twin of ${pair.name}`, () => assertPushAsOracle(pair.twin, false));
  }
});

describe('record refs: cases the guide leaves open, reported only', () => {
  for (const probe of PROBES) {
    test(probe.name, async (t: TestContext) => {
      const { push, result, after } = await runPush(probe.build);
      const oracle = [...expectedRules(push.update)].join(', ') || 'pass';
      const moved = after === push.newTip ? 'moved' : 'stayed';
      t.diagnostic(
        `oracle: ${oracle}; push exit ${result.status}, remote ref ${moved}, rules named: ${namedRules(result.stderr).join(', ') || 'none'}`,
      );
    });
  }
});
