// Counter-test (Gegenprobe) of the stage-1b confirmation (REQ-VERIFY-024): the version-2 plan
// approval, the predicted merge, the scope check of its changed paths and the lookup of stored
// confirmations.
//
// The oracle was written from the contract text alone: the section "Records" of
// docs/design/verify-contracts.md with its paragraph on the plan approval version 2 and the record
// table, and the paragraphs on the confirmation and the `temrax verify` usage in
// packages/cli/README.md. No expectation was taken from the implementation. For merges, Git's own
// `merge-tree --write-tree` and its object listing are the independent second oracle.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { untrackedEntries } from '../src/git.ts';
import { syntheticHome, useTemp, workPair } from '../../supervisor/test/support/work-root.ts';
import test, { type TestContext } from 'node:test';
import {
  parseVerifyRecord,
  VerifyRecordRefusal,
  type BasePlan,
  type ContractHead,
  type PathScope,
  type PlanApprovalV2,
  type PlanScaffold,
  type PlanSubject,
  type VerifyRecordRefusalCode,
} from '@temrax/schema/verify';
import {
  baseConfiguration,
  basePlan,
  canonicalText,
  changedPaths,
  mergeTree,
  pathsOutsideScope,
  planBinding,
  planScaffold,
  predictedMerge,
  recordDigest,
  sha256,
  storeApproval,
  storedConfirmations,
  VerifyRefusal,
  type ApprovalStore,
  type BaseConfiguration,
  type GitRepository,
  type PredictedMerge,
} from '../src/index.ts';
import { approvalOf } from './support/approved.ts';
import {
  toyContract,
  toyFiles,
  toyGroups,
  toyInventory,
  toyProfile,
  toyRepository,
  type ToyRepository,
} from './support/world.ts';

// ---------------------------------------------------------------------------------------------
// Claim 1: the record reader of the plan approval, version 2.
// ---------------------------------------------------------------------------------------------

interface DraftBinding {
  head: string;
  tree: string;
  base: string;
  package: string;
  contract: string;
  profile: string;
  basePlan: string;
}
interface DraftSubject {
  base: string;
  head: string;
  tree: string;
}
interface DraftApprover {
  role: string;
  profile: string | null;
}
/** A plan approval as plain, changeable JSON data, so that a case can break one rule of it. */
interface ApprovalDraft {
  schemaVersion: number;
  kind: string;
  binding: DraftBinding;
  subject: DraftSubject;
  scaffold: string;
  mode: string;
  approver: DraftApprover;
  decisions: unknown[];
  growth: {
    initial: string;
    previous: string | null;
    decision: string;
    approver: DraftApprover | null;
  };
  approvedAt: string;
}

/** A Git object ID of a SHA-1 repository. */
const shortId = (digit: string): string => digit.repeat(40);
/** A Git object ID of a SHA-256 repository. */
const longId = (digit: string): string => digit.repeat(64);
/** A SHA-256 digest of a record. */
const digestOf = (digit: string): string => digit.repeat(64);

/**
 * A confirmation that every rule of the contract admits: the binding names the merge commit `a`,
 * its tree `b` and the base `c`; the subject names the same base and tree and the pull request's
 * head `d`, which is not the merge commit.
 */
function confirmationDraft(): ApprovalDraft {
  return {
    schemaVersion: 2,
    kind: 'plan-approval',
    binding: {
      head: shortId('a'),
      tree: shortId('b'),
      base: shortId('c'),
      package: 'TOY-1',
      contract: digestOf('1'),
      profile: digestOf('2'),
      basePlan: digestOf('3'),
    },
    subject: { base: shortId('c'), head: shortId('d'), tree: shortId('b') },
    scaffold: digestOf('5'),
    mode: 'single-user',
    approver: { role: 'architect', profile: 'toy-architect' },
    decisions: [
      {
        group: 'toy-build',
        decision: 'run',
        reason: 'fixed',
        evidence: [{ path: 'docs/toy.md', line: 3 }],
      },
    ],
    growth: { initial: digestOf('5'), previous: null, decision: 'within', approver: null },
    approvedAt: '2026-12-10T09:30:00Z',
  };
}

interface ReaderCase {
  readonly name: string;
  readonly change?: (draft: ApprovalDraft) => void;
  /** Written in place of the version token `2` of the record's text. */
  readonly versionToken?: string;
  /** The refusal the contract names, or `null` when the record reads. */
  readonly refusal: VerifyRecordRefusalCode | null;
}

const allIdsLong = (draft: ApprovalDraft): void => {
  draft.binding.head = longId('a');
  draft.binding.tree = longId('b');
  draft.binding.base = longId('c');
  draft.subject = { base: longId('c'), head: longId('d'), tree: longId('b') };
};

const readerCases: readonly ReaderCase[] = [
  {
    name: 'a confirmation whose binding names the subject base and tree, by an architect with a profile, reads',
    refusal: null,
  },
  // The binding's base and tree equal the subject's.
  {
    name: 'a binding base other than the subject base is refused',
    change: (draft) => {
      draft.subject.base = shortId('e');
    },
    refusal: 'invalid_document',
  },
  {
    name: 'twin: binding and subject naming the same other base read',
    change: (draft) => {
      draft.binding.base = shortId('e');
      draft.subject.base = shortId('e');
    },
    refusal: null,
  },
  {
    name: 'a binding tree other than the subject tree is refused',
    change: (draft) => {
      draft.subject.tree = shortId('f');
    },
    refusal: 'invalid_document',
  },
  {
    name: 'twin: binding and subject naming the same other tree read',
    change: (draft) => {
      draft.binding.tree = shortId('f');
      draft.subject.tree = shortId('f');
    },
    refusal: null,
  },
  // The approver is the role `architect` and names a model profile.
  {
    name: 'an approver in the role owner is refused',
    change: (draft) => {
      draft.approver = { role: 'owner', profile: 'toy-architect' };
    },
    refusal: 'invalid_document',
  },
  {
    name: 'an approver in the role implementer is refused',
    change: (draft) => {
      draft.approver = { role: 'implementer', profile: 'toy-architect' };
    },
    refusal: 'invalid_document',
  },
  {
    name: 'an architect without a model profile is refused',
    change: (draft) => {
      draft.approver = { role: 'architect', profile: null };
    },
    refusal: 'invalid_document',
  },
  {
    name: 'twin: an architect with another model profile reads',
    change: (draft) => {
      draft.approver = { role: 'architect', profile: 'other-architect' };
    },
    refusal: null,
  },
  {
    name: 'twin: a team confirmation by an architect with a profile reads',
    change: (draft) => {
      draft.mode = 'team';
    },
    refusal: null,
  },
  {
    name: 'the architect rule binds the approver, not the approver of case growth',
    change: (draft) => {
      draft.growth = {
        initial: digestOf('5'),
        previous: null,
        decision: 'approved',
        approver: { role: 'owner', profile: null },
      };
    },
    refusal: null,
  },
  {
    name: "version 1's rules still hold: growth approved without an approver is refused",
    change: (draft) => {
      draft.growth = {
        initial: digestOf('5'),
        previous: null,
        decision: 'approved',
        approver: null,
      };
    },
    refusal: 'invalid_document',
  },
  // Every Git object ID of the record has one length.
  {
    name: 'a subject head of 64 hex among IDs of 40 is refused',
    change: (draft) => {
      draft.subject.head = longId('d');
    },
    refusal: 'invalid_document',
  },
  {
    name: 'a binding head of 64 hex among IDs of 40 is refused',
    change: (draft) => {
      draft.binding.head = longId('a');
    },
    refusal: 'invalid_document',
  },
  {
    name: 'equal bases of 64 hex among other IDs of 40 are refused',
    change: (draft) => {
      draft.binding.base = longId('c');
      draft.subject.base = longId('c');
    },
    refusal: 'invalid_document',
  },
  {
    name: 'equal trees of 64 hex among other IDs of 40 are refused',
    change: (draft) => {
      draft.binding.tree = longId('b');
      draft.subject.tree = longId('b');
    },
    refusal: 'invalid_document',
  },
  {
    name: 'twin: every Git object ID at 64 hex reads',
    change: allIdsLong,
    refusal: null,
  },
  {
    name: 'a subject head in upper-case hex is refused',
    change: (draft) => {
      draft.subject.head = shortId('D');
    },
    refusal: 'invalid_document',
  },
  {
    name: 'a subject head of 39 hex is refused',
    change: (draft) => {
      draft.subject.head = 'd'.repeat(39);
    },
    refusal: 'invalid_document',
  },
  // Version 2 is version 1 plus `subject`, a closed structure of base, head and tree.
  {
    name: 'version 2 without a subject is refused',
    change: (draft) => {
      Reflect.deleteProperty(draft, 'subject');
    },
    refusal: 'invalid_document',
  },
  {
    name: 'version 2 with a null subject is refused',
    change: (draft) => {
      Reflect.set(draft, 'subject', null);
    },
    refusal: 'invalid_document',
  },
  {
    name: 'a subject without its tree is refused',
    change: (draft) => {
      Reflect.deleteProperty(draft.subject, 'tree');
    },
    refusal: 'invalid_document',
  },
  {
    name: 'a subject with a field beyond base, head and tree is refused',
    change: (draft) => {
      Reflect.set(draft.subject, 'commit', shortId('a'));
    },
    refusal: 'invalid_document',
  },
  {
    name: 'version 1 with a subject is refused',
    change: (draft) => {
      draft.schemaVersion = 1;
    },
    refusal: 'invalid_document',
  },
  {
    name: 'twin: version 1 without a subject reads',
    change: (draft) => {
      draft.schemaVersion = 1;
      Reflect.deleteProperty(draft, 'subject');
    },
    refusal: null,
  },
  {
    name: 'version 4 of the same content is unsupported',
    change: (draft) => {
      draft.schemaVersion = 4;
    },
    refusal: 'unsupported_version',
  },
  {
    name: 'version 4 without a subject is unsupported',
    change: (draft) => {
      draft.schemaVersion = 4;
      Reflect.deleteProperty(draft, 'subject');
    },
    refusal: 'unsupported_version',
  },
  // The version token is taken by its exact decimal value.
  { name: 'the version token 2.0 reads as version 2', versionToken: '2.0', refusal: null },
  { name: 'the version token 20e-1 reads as version 2', versionToken: '20e-1', refusal: null },
  {
    name: 'the fractional version token 2.5 is invalid',
    versionToken: '2.5',
    refusal: 'invalid_document',
  },
];

const recordRefusedWith = (code: VerifyRecordRefusalCode) => (error: unknown) =>
  error instanceof VerifyRecordRefusal && error.code === code;

function draftText(draft: ApprovalDraft, versionToken: string | undefined): string {
  const text = JSON.stringify(draft);
  if (versionToken === undefined) return text;
  const written = `"schemaVersion":${draft.schemaVersion},`;
  assert.ok(text.startsWith('{' + written), 'the version token leads the record text');
  return text.replace(written, `"schemaVersion":${versionToken},`);
}

test('claim 1: the version-2 plan approval reads only under its rules, each with its twin', async (t) => {
  for (const readerCase of readerCases) {
    await t.test(readerCase.name, () => {
      const draft = confirmationDraft();
      readerCase.change?.(draft);
      const text = draftText(draft, readerCase.versionToken);
      if (readerCase.refusal === null) {
        assert.deepEqual(parseVerifyRecord(text, 'plan-approval'), draft);
      } else {
        assert.throws(
          () => parseVerifyRecord(text, 'plan-approval'),
          recordRefusedWith(readerCase.refusal),
        );
      }
    });
  }
});

// ---------------------------------------------------------------------------------------------
// Git support: toy commits and Git's own view of a merge.
// ---------------------------------------------------------------------------------------------

const targetOf = (toy: ToyRepository): GitRepository => ({
  repository: toy.repository,
  git: toy.git,
});

/** Commits the files on top of `parent`, on a detached head, and returns the commit. */
function commitOn(
  toy: ToyRepository,
  parent: string,
  files: Readonly<Record<string, string>>,
  message: string,
): string {
  toy.run('checkout', '--quiet', '--detach', parent);
  return toy.commit(files, message);
}

/** Commits the deletion of the paths on top of `parent` and returns the commit. */
function deletionOn(toy: ToyRepository, parent: string, paths: readonly string[]): string {
  toy.run('checkout', '--quiet', '--detach', parent);
  toy.run('rm', '--quiet', '--', ...paths);
  return toy.commit({}, 'Toy deletion');
}

/** The tree Git's own `merge-tree --write-tree` gives, or `null` when Git reports a conflict. */
function gitMergeTree(toy: ToyRepository, base: string, head: string): string | null {
  try {
    return toy.run('merge-tree', '--write-tree', base, head).split('\n')[0]!;
  } catch (error) {
    if ((error as { status?: unknown }).status === 1) return null;
    throw error;
  }
}

/** The tree and parents of a commit object as Git lists them. */
function commitObject(toy: ToyRepository, commit: string): { tree: string; parents: string[] } {
  assert.equal(toy.run('cat-file', '-t', commit), 'commit');
  const header = toy.run('cat-file', 'commit', commit).split('\n\n')[0]!.split('\n');
  const trees = header.filter((line) => line.startsWith('tree ')).map((line) => line.slice(5));
  assert.equal(trees.length, 1);
  const parents = header
    .filter((line) => line.startsWith('parent '))
    .map((line) => line.slice('parent '.length));
  return { tree: trees[0]!, parents };
}

/** The paths that differ between two commits as Git lists them, renames as deletion and addition. */
function gitChangedPaths(toy: ToyRepository, from: string, to: string): string[] {
  const listing = toy.run('diff', '--no-renames', '--name-only', from, to);
  return listing === '' ? [] : listing.split('\n').sort();
}

async function mergeOf(target: GitRepository, base: string, head: string): Promise<PredictedMerge> {
  const merge = await predictedMerge(target, base, head);
  assert.ok(merge !== null, 'the toy pull request merges cleanly');
  return merge;
}

const isVerifyRefusal = (error: unknown): boolean => error instanceof VerifyRefusal;

// ---------------------------------------------------------------------------------------------
// Claim 2: the predicted merge.
// ---------------------------------------------------------------------------------------------

/** Checks a predicted merge against Git: its tree is Git's merge tree, its parents base and head. */
function assertMergeAsGitForms(
  toy: ToyRepository,
  merge: PredictedMerge,
  base: string,
  head: string,
): void {
  const expected = gitMergeTree(toy, base, head);
  assert.ok(expected !== null);
  assert.equal(merge.base, base);
  assert.equal(merge.head, head);
  assert.equal(merge.tree, expected);
  const object = commitObject(toy, merge.commit);
  assert.equal(object.tree, expected);
  assert.deepEqual(object.parents, [base, head]);
  assert.notEqual(merge.commit, base);
  assert.notEqual(merge.commit, head);
}

test('a predicted merge needs private scratch space and never writes to the target', async (t) => {
  const toy = toyRepository(t);
  const target = targetOf(toy);
  const root = toy.run('rev-parse', 'HEAD');
  const base = commitOn(toy, root, { a: 'base' }, 'Base');
  const head = commitOn(toy, root, { b: 'head' }, 'Head');
  const tree = gitMergeTree(toy, base, head);
  assert.ok(tree);
  const before = toy.run('count-objects');
  await workPair(
    t,
    async () => {
      assert.equal(await mergeTree(target, base, head), tree);
    },
    async () => {
      await assert.rejects(mergeTree(target, base, head));
    },
  );
  assert.equal(toy.run('count-objects'), before);
});

/** The listing of one untracked file, and a check that the repository's own index is as it was. */
function untrackedListing(t: TestContext, indexVersion: number) {
  const toy = toyRepository(t);
  toy.run('update-index', '--index-version', String(indexVersion));
  const head = toy.run('rev-parse', 'HEAD');
  writeFileSync(join(toy.repository, 'extra.txt'), 'not tracked');
  const index = join(toy.repository, '.git', 'index');
  const before = readFileSync(index);
  return {
    list: () => untrackedEntries(targetOf(toy), head),
    untouched: () => assert.deepEqual(readFileSync(index), before),
  };
}

test('an untracked listing uses a private index and leaves the repository index untouched', async (t) => {
  // An index of version 4 does not answer for itself.
  const { list, untouched } = untrackedListing(t, 4);
  await workPair(
    t,
    async () => {
      assert.deepEqual(await list(), ['extra.txt']);
    },
    async () => {
      await assert.rejects(list());
    },
  );
  untouched();
});

test('an untracked listing beside an ordinary index needs no work folder and leaves it untouched', async (t) => {
  const { list, untouched } = untrackedListing(t, 2);
  const { root, temp } = syntheticHome(t);
  useTemp(t, temp);
  assert.deepEqual(await list(), ['extra.txt']);
  assert.equal(existsSync(root), false);
  assert.equal(existsSync(temp), false);
  untouched();
});

test('claim 2: a diverged pull request merges as Git merges it, base and head the parents', async (t) => {
  const toy = toyRepository(t);
  const target = targetOf(toy);
  const root = toy.run('rev-parse', 'HEAD');
  const base = commitOn(toy, root, { 'toy/src/beta.ts': 'export const beta = 3;\n' }, 'Toy base');
  const head = commitOn(toy, root, { 'toy/src/alpha.ts': 'export const alpha = 4;\n' }, 'Toy PR');

  const merge = await mergeOf(target, base, head);
  assertMergeAsGitForms(toy, merge, base, head);
  // Both sides' changes are in the merged tree.
  const blob = (at: string, path: string) => toy.run('rev-parse', `${at}:${path}`);
  assert.equal(blob(merge.tree, 'toy/src/alpha.ts'), blob(head, 'toy/src/alpha.ts'));
  assert.equal(blob(merge.tree, 'toy/src/beta.ts'), blob(base, 'toy/src/beta.ts'));
  assert.equal(await mergeTree(target, base, head), merge.tree);
});

test('claim 2: a pull request on top of the base still forms a merge commit of base and head', async (t) => {
  const toy = toyRepository(t);
  const target = targetOf(toy);
  const root = toy.run('rev-parse', 'HEAD');
  const base = commitOn(toy, root, { 'toy/src/beta.ts': 'export const beta = 3;\n' }, 'Toy base');
  const head = commitOn(toy, base, { 'toy/src/alpha.ts': 'export const alpha = 4;\n' }, 'Toy PR');

  const merge = await mergeOf(target, base, head);
  assertMergeAsGitForms(toy, merge, base, head);
  assert.equal(merge.tree, toy.run('rev-parse', `${head}^{tree}`));
  assert.equal(await mergeTree(target, base, head), merge.tree);
});

test('claim 2: a conflict gives null; its clean twin merges', async (t) => {
  const toy = toyRepository(t);
  const target = targetOf(toy);
  const root = toy.run('rev-parse', 'HEAD');
  const base = commitOn(toy, root, { 'toy/src/beta.ts': 'export const beta = 3;\n' }, 'Toy base');
  const added = commitOn(toy, root, { 'toy/src/gamma.ts': 'export const gamma = 1;\n' }, 'Gamma');

  const cases: readonly { name: string; base: string; head: () => string; clean: boolean }[] = [
    {
      name: 'both sides change one line differently: conflict',
      base,
      head: () => commitOn(toy, root, { 'toy/src/beta.ts': 'export const beta = 9;\n' }, 'Nine'),
      clean: false,
    },
    {
      name: 'twin: both sides make the same change: clean',
      base,
      head: () => commitOn(toy, root, { 'toy/src/beta.ts': 'export const beta = 3;\n' }, 'Three'),
      clean: true,
    },
    {
      name: 'the head deletes the file the base changed: conflict',
      base,
      head: () => deletionOn(toy, root, ['toy/src/beta.ts']),
      clean: false,
    },
    {
      name: 'twin: the head deletes a file the base left alone: clean',
      base,
      head: () => deletionOn(toy, root, ['toy/src/alpha.ts']),
      clean: true,
    },
    {
      name: 'both sides add one path with other content: conflict',
      base: added,
      head: () => commitOn(toy, root, { 'toy/src/gamma.ts': 'export const gamma = 2;\n' }, 'G2'),
      clean: false,
    },
    {
      name: 'twin: both sides add one path with the same content: clean',
      base: added,
      head: () => commitOn(toy, root, { 'toy/src/gamma.ts': 'export const gamma = 1;\n' }, 'G1'),
      clean: true,
    },
  ];
  for (const mergeCase of cases) {
    await t.test(mergeCase.name, async () => {
      const head = mergeCase.head();
      // The setup is what the case says it is, by Git's own merge.
      assert.equal(gitMergeTree(toy, mergeCase.base, head) !== null, mergeCase.clean);
      const merge = await predictedMerge(target, mergeCase.base, head);
      if (!mergeCase.clean) {
        assert.equal(merge, null);
        assert.equal(await mergeTree(target, mergeCase.base, head), null);
        return;
      }
      assert.ok(merge !== null);
      assertMergeAsGitForms(toy, merge, mergeCase.base, head);
      assert.equal(await mergeTree(target, mergeCase.base, head), merge.tree);
    });
  }
});

test('claim 2: a base or head that is not a commit of the repository is refused', async (t) => {
  const toy = toyRepository(t);
  const target = targetOf(toy);
  const root = toy.run('rev-parse', 'HEAD');
  const base = commitOn(toy, root, { 'toy/src/beta.ts': 'export const beta = 3;\n' }, 'Toy base');
  const head = commitOn(toy, root, { 'toy/src/alpha.ts': 'export const alpha = 4;\n' }, 'Toy PR');
  const missing = shortId('f');
  const tree = toy.run('rev-parse', `${head}^{tree}`);
  const blob = toy.run('rev-parse', `${base}:toy/src/beta.ts`);
  assert.throws(() => toy.run('cat-file', '-e', missing), Error);

  const refused: readonly { name: string; base: string; head: string }[] = [
    { name: 'an unknown base', base: missing, head },
    { name: 'an unknown head', base, head: missing },
    { name: 'a tree as the head', base, head: tree },
    { name: 'a blob as the base', base: blob, head },
  ];
  for (const refusedCase of refused) {
    await t.test(refusedCase.name, async () => {
      await assert.rejects(
        predictedMerge(target, refusedCase.base, refusedCase.head),
        isVerifyRefusal,
      );
    });
  }
  await t.test('twin: the two commits merge', async () => {
    assertMergeAsGitForms(toy, await mergeOf(target, base, head), base, head);
  });
});

// ---------------------------------------------------------------------------------------------
// Claim 3: the changed paths of the merge outside the contract's scope.
// ---------------------------------------------------------------------------------------------

interface ScopeCase {
  readonly name: string;
  readonly scope: PathScope;
  readonly outside: readonly string[];
}

async function assertScopeCases(
  t: TestContext,
  target: GitRepository,
  merge: PredictedMerge,
  cases: readonly ScopeCase[],
): Promise<void> {
  for (const scopeCase of cases) {
    await t.test(scopeCase.name, async () => {
      const outside = await pathsOutsideScope(
        target,
        merge,
        toyContract({ scope: scopeCase.scope }),
      );
      // The contract states no order of the answer; it is compared as a set without repeats.
      assert.deepEqual([...outside].sort(), [...scopeCase.outside].sort());
      assert.equal(new Set(outside).size, outside.length);
    });
  }
}

const scopeFiles = (): Record<string, string> => ({
  ...toyFiles(),
  'docs/guide.md': '# Guide\n\nHow the toy is used.\nIt has two parts.\nBoth add numbers.\n',
  'scripts/run.sh': '#!/bin/sh\necho toy\n',
});

test('claim 3: folder prefixes cover what is below them, other prefixes exactly their path', async (t) => {
  const toy = toyRepository(t, scopeFiles());
  const target = targetOf(toy);
  const root = toy.run('rev-parse', 'HEAD');
  // The base moved on after the pull request forked: its own change is no change of the merge.
  const base = commitOn(toy, root, { 'outside/base-only.ts': 'export const base = 1;\n' }, 'Base');
  const head = commitOn(
    toy,
    root,
    {
      'toy/src/alpha.ts': 'export const alpha = 4;\n',
      'docs/toy.md': '# Toy\n\nThe toy library.\nIt adds three numbers.\n',
      'docs/toy.mdx': '# Toy page\n',
      'toyland/gamma.ts': 'export const gamma = 1;\n',
    },
    'Toy PR',
  );
  const merge = await mergeOf(target, base, head);
  const changed = ['docs/toy.md', 'docs/toy.mdx', 'toy/src/alpha.ts', 'toyland/gamma.ts'];
  assert.deepEqual(gitChangedPaths(toy, base, merge.commit), changed);

  await assertScopeCases(t, target, merge, [
    {
      name: 'a folder prefix covers no sibling of a longer name, a path prefix no longer path',
      scope: ['docs/toy.md', 'toy/'],
      outside: ['docs/toy.mdx', 'toyland/gamma.ts'],
    },
    {
      name: 'twin: each changed path covered by a folder or exactly',
      scope: ['docs/toy.md', 'docs/toy.mdx', 'toy/', 'toyland/'],
      outside: [],
    },
    {
      name: 'a prefix without a closing slash covers only that exact path',
      scope: ['docs/', 'toy/src', 'toyland/'],
      outside: ['toy/src/alpha.ts'],
    },
    {
      name: 'twin: the same prefix as a folder covers the path below it',
      scope: ['docs/', 'toy/src/', 'toyland/'],
      outside: [],
    },
    {
      name: "the base's own change is not a changed path of the merge",
      scope: ['toy/'],
      outside: ['docs/toy.md', 'docs/toy.mdx', 'toyland/gamma.ts'],
    },
    {
      name: 'an empty scope covers no changed path',
      scope: [],
      outside: changed,
    },
    {
      name: 'the scope repository covers every changed path',
      scope: 'repository',
      outside: [],
    },
  ]);
});

test('claim 3: a deleted, moved-away or mode-changed path is a changed path too', async (t) => {
  const toy = toyRepository(t, scopeFiles());
  const target = targetOf(toy);
  const root = toy.run('rev-parse', 'HEAD');
  const base = commitOn(toy, root, { 'outside/base-only.ts': 'export const base = 1;\n' }, 'Base');
  toy.run('checkout', '--quiet', '--detach', root);
  toy.run('rm', '--quiet', '--', 'docs/toy.md');
  toy.run('mv', 'docs/guide.md', 'toy/guide.md');
  toy.write({ 'toy/src/beta.ts': 'export const beta = 7;\n' });
  toy.run('add', '--all');
  toy.run('update-index', '--chmod=+x', 'scripts/run.sh');
  toy.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Toy moves');
  const head = toy.run('rev-parse', 'HEAD');
  const merge = await mergeOf(target, base, head);
  assert.match(toy.run('ls-tree', merge.tree, '--', 'scripts/run.sh'), /^100755 /);
  assert.deepEqual(gitChangedPaths(toy, base, merge.commit), [
    'docs/guide.md',
    'docs/toy.md',
    'scripts/run.sh',
    'toy/guide.md',
    'toy/src/beta.ts',
  ]);

  await assertScopeCases(t, target, merge, [
    {
      name: 'deleted, moved-away and mode-changed paths outside the scope are named',
      scope: ['toy/'],
      outside: ['docs/guide.md', 'docs/toy.md', 'scripts/run.sh'],
    },
    {
      name: 'a deleted path alone',
      scope: ['docs/guide.md', 'scripts/', 'toy/'],
      outside: ['docs/toy.md'],
    },
    {
      name: 'the old path of a move into the scope alone',
      scope: ['docs/toy.md', 'scripts/', 'toy/'],
      outside: ['docs/guide.md'],
    },
    {
      name: 'a path whose mode alone changed',
      scope: ['docs/', 'toy/'],
      outside: ['scripts/run.sh'],
    },
    {
      name: 'twin: every one of them covered',
      scope: ['docs/', 'scripts/run.sh', 'toy/'],
      outside: [],
    },
    {
      name: 'twin: the scope repository',
      scope: 'repository',
      outside: [],
    },
  ]);
});

// ---------------------------------------------------------------------------------------------
// Claim 4: the lookup of stored confirmations.
// ---------------------------------------------------------------------------------------------

interface ConfirmationWorld {
  readonly config: BaseConfiguration['config'];
  readonly toy: ToyRepository;
  readonly target: GitRepository;
  readonly store: ApprovalStore;
  /** The commit before the base. */
  readonly root: string;
  readonly base: string;
  /** The pull request's head, on top of the base. */
  readonly head: string;
  /** Another pull request's head, on top of the base. */
  readonly otherHead: string;
}

async function confirmationWorld(t: TestContext): Promise<ConfirmationWorld> {
  const toy = toyRepository(t);
  const target = targetOf(toy);
  const root = toy.run('rev-parse', 'HEAD');
  const base = commitOn(toy, root, { 'toy/src/beta.ts': 'export const beta = 3;\n' }, 'Toy base');
  const head = commitOn(toy, base, { 'toy/src/alpha.ts': 'export const alpha = 4;\n' }, 'Toy PR');
  const otherHead = commitOn(
    toy,
    base,
    { 'toy/test/alpha.test.ts': '// alpha\nassertAlpha();\nassertMore();\n' },
    'Toy other PR',
  );
  const configuration = await baseConfiguration(target, base);
  const store: ApprovalStore = { ...target, ref: configuration.settings.git.approvalRef };
  return { toy, target, store, root, base, head, otherHead, config: configuration.config };
}

/** The records a confirmation of a pull request binds: the plan of its predicted merge. */
interface Confirmable {
  readonly subject: PlanSubject;
  readonly contract: ContractHead;
  readonly plan: BasePlan;
  readonly scaffold: PlanScaffold;
}

/**
 * Plans the predicted merge of `head` into `base` as the contract says a confirmation binds it: the
 * binding names the merge commit, its tree and the base. `tree` replaces the merge's tree in both
 * binding and subject, to build a record about another tree.
 */
async function confirmable(
  world: ConfirmationWorld,
  base: string,
  head: string,
  contract: ContractHead = toyContract(),
  tree?: string,
): Promise<Confirmable> {
  const merge = await mergeOf(world.target, base, head);
  const configuration = await baseConfiguration(world.target, base);
  const plan = basePlan({
    base,
    configuration: {
      digest: configuration.digest,
      unknownPolicy: configuration.settings.verify.unknown,
    },
    adapter: { name: 'toy-stack', version: 1 },
    changed: await changedPaths(world.target, base, merge.commit),
    unknown: [],
    groups: toyGroups(),
  });
  const bound = tree ?? merge.tree;
  const binding = planBinding({
    head: merge.commit,
    tree: bound,
    base,
    contract,
    profile: toyProfile,
    basePlan: plan,
  });
  assert.equal(binding.contract, recordDigest(contract));
  const scaffold = planScaffold({
    binding,
    basePlan: plan,
    inventory: toyInventory(plan.groups.map((group) => group.group)),
  });
  return { subject: { base, head, tree: bound }, contract, plan, scaffold };
}

function confirmationOf(
  confirmed: Confirmable,
  approvedAt = '2026-12-10T09:30:00Z',
): PlanApprovalV2 {
  return {
    ...approvalOf(confirmed.scaffold, { approvedAt }),
    schemaVersion: 2,
    subject: confirmed.subject,
    approver: { role: 'architect', profile: 'toy-architect' },
  };
}

async function storeConfirmation(
  world: ConfirmationWorld,
  confirmed: Confirmable,
  approvedAt?: string,
): Promise<string> {
  const approval = confirmationOf(confirmed, approvedAt);
  const digest = await storeApproval(world.store, {
    contract: confirmed.contract,
    basePlan: confirmed.plan,
    scaffold: confirmed.scaffold,
    approval,
  });
  assert.equal(digest, recordDigest(approval));
  return digest;
}

const lookup = (world: ConfirmationWorld, subject: PlanSubject, contract: ContractHead) =>
  storedConfirmations(world.store, subject, recordDigest(contract), world.config);

const isRefusal = (error: unknown): boolean =>
  error instanceof VerifyRefusal || error instanceof VerifyRecordRefusal;

test('claim 4: an empty store finds no confirmation', async (t) => {
  const world = await confirmationWorld(t);
  assert.equal(world.toy.run('for-each-ref', world.store.ref), '');
  const confirmed = await confirmable(world, world.base, world.head);
  assert.deepEqual(await lookup(world, confirmed.subject, confirmed.contract), []);
});

test('claim 4: a version-1 approval of the same scaffold is no confirmation; its version-2 twin is', async (t) => {
  const world = await confirmationWorld(t);
  const confirmed = await confirmable(world, world.base, world.head);
  const first = approvalOf(confirmed.scaffold);
  const firstDigest = await storeApproval(world.store, {
    contract: confirmed.contract,
    basePlan: confirmed.plan,
    scaffold: confirmed.scaffold,
    approval: first,
  });
  assert.equal(firstDigest, recordDigest(first));
  assert.deepEqual(await lookup(world, confirmed.subject, confirmed.contract), []);

  const digest = await storeConfirmation(world, confirmed);
  assert.deepEqual(await lookup(world, confirmed.subject, confirmed.contract), [digest]);
});

test('claim 4: a confirmation is found for exactly its base, head, tree and contract digest', async (t) => {
  const world = await confirmationWorld(t);
  const contract = toyContract();
  const confirmed = await confirmable(world, world.base, world.head, contract);
  const digest = await storeConfirmation(world, confirmed);
  const { base, head, tree } = confirmed.subject;
  const merge = await mergeOf(world.target, base, head);
  const otherTree = (await mergeOf(world.target, base, world.otherHead)).tree;
  assert.notEqual(otherTree, tree);

  await t.test('its own subject and contract digest', async () => {
    assert.deepEqual(await lookup(world, confirmed.subject, contract), [digest]);
  });
  const missed: readonly { name: string; subject: PlanSubject; contract: ContractHead }[] = [
    { name: 'another head', subject: { base, head: world.otherHead, tree }, contract },
    { name: 'the merge commit as the head', subject: { base, head: merge.commit, tree }, contract },
    { name: 'another tree', subject: { base, head, tree: otherTree }, contract },
    {
      name: "the base's tree",
      subject: { base, head, tree: world.toy.run('rev-parse', `${base}^{tree}`) },
      contract,
    },
    { name: 'another base', subject: { base: world.root, head, tree }, contract },
    {
      name: 'another contract digest',
      subject: confirmed.subject,
      contract: toyContract({ package: 'TOY-2' }),
    },
    {
      name: 'a contract digest of another scope',
      subject: confirmed.subject,
      contract: toyContract({ scope: 'repository' }),
    },
  ];
  for (const missedCase of missed) {
    await t.test(missedCase.name, async () => {
      assert.deepEqual(await lookup(world, missedCase.subject, missedCase.contract), []);
    });
  }
});

test('claim 4: confirmations of neighbouring subjects and contracts stay apart', async (t) => {
  const world = await confirmationWorld(t);
  const contract = toyContract();
  const otherContract = toyContract({ package: 'TOY-2' });
  const own = await confirmable(world, world.base, world.head, contract);
  const otherHead = await confirmable(world, world.base, world.otherHead, contract);
  // The head merges into the commit before the base to the same tree: only the base differs.
  const otherBase = await confirmable(world, world.root, world.head, contract);
  assert.equal(otherBase.subject.tree, own.subject.tree);
  const otherContractOwn = await confirmable(world, world.base, world.head, otherContract);

  const ownDigest = await storeConfirmation(world, own);
  const otherHeadDigest = await storeConfirmation(world, otherHead);
  const otherBaseDigest = await storeConfirmation(world, otherBase);
  const otherContractDigest = await storeConfirmation(world, otherContractOwn);

  assert.deepEqual(await lookup(world, own.subject, contract), [ownDigest]);
  assert.deepEqual(await lookup(world, otherHead.subject, contract), [otherHeadDigest]);
  assert.deepEqual(await lookup(world, otherBase.subject, contract), [otherBaseDigest]);
  assert.deepEqual(await lookup(world, own.subject, otherContract), [otherContractDigest]);
});

test('claim 4: several confirmations of one subject are all found, sorted', async (t) => {
  const world = await confirmationWorld(t);
  const confirmed = await confirmable(world, world.base, world.head);
  const digests = [
    await storeConfirmation(world, confirmed, '2026-12-10T09:30:00Z'),
    await storeConfirmation(world, confirmed, '2026-12-10T09:31:00Z'),
    await storeConfirmation(world, confirmed, '2026-12-10T09:32:00Z'),
  ];
  assert.equal(new Set(digests).size, 3);
  const sorted = [...digests].sort();
  assert.deepEqual(await lookup(world, confirmed.subject, confirmed.contract), sorted);
  // Storing one of them again adds nothing.
  assert.equal(await storeConfirmation(world, confirmed, '2026-12-10T09:31:00Z'), digests[1]);
  assert.deepEqual(await lookup(world, confirmed.subject, confirmed.contract), sorted);
});

test('claim 4: a confirmation the reader refuses is never stored and never found', async (t) => {
  const world = await confirmationWorld(t);
  const confirmed = await confirmable(world, world.base, world.head);
  const otherTree = world.toy.run('rev-parse', `${world.base}^{tree}`);
  const records = (approval: PlanApprovalV2) => ({
    contract: confirmed.contract,
    basePlan: confirmed.plan,
    scaffold: confirmed.scaffold,
    approval,
  });
  const byOwner = {
    ...confirmationOf(confirmed),
    approver: { role: 'owner', profile: 'toy-owner' },
  };
  await assert.rejects(storeApproval(world.store, records(byOwner)), isRefusal);
  const treeApart = {
    ...confirmationOf(confirmed),
    subject: { ...confirmed.subject, tree: otherTree },
  };
  await assert.rejects(storeApproval(world.store, records(treeApart)), isRefusal);
  assert.deepEqual(await lookup(world, confirmed.subject, confirmed.contract), []);
  assert.deepEqual(
    await lookup(world, { ...confirmed.subject, tree: otherTree }, confirmed.contract),
    [],
  );
  // The twin by the architect is stored and found.
  const digest = await storeConfirmation(world, confirmed);
  assert.deepEqual(await lookup(world, confirmed.subject, confirmed.contract), [digest]);
});

test('claim 4: a record about another tree of the same base and head is not found for this tree', async (t) => {
  const world = await confirmationWorld(t);
  const confirmed = await confirmable(world, world.base, world.head);
  const digest = await storeConfirmation(world, confirmed);
  const otherTree = world.toy.run('rev-parse', `${world.base}^{tree}`);
  const apart = await confirmable(world, world.base, world.head, toyContract(), otherTree);
  // Either the store refuses a binding whose tree is not its merge's, or the record stays apart.
  await storeConfirmation(world, apart, '2026-12-10T10:00:00Z').catch((error: unknown) => {
    assert.ok(isRefusal(error), String(error));
  });
  assert.deepEqual(await lookup(world, confirmed.subject, confirmed.contract), [digest]);
});

/** Puts a record onto the approval ref by hand, under the digest of its bytes. */
function plant(world: ConfirmationWorld, text: string): string {
  const { toy, store } = world;
  const name = sha256(text);
  const blob = toy.feed(text, 'hash-object', '-w', '--no-filters', '--stdin');
  const tip = toy.run('rev-parse', '--verify', store.ref);
  const tree = toy.feed(`${toy.run('ls-tree', tip)}\n100644 blob ${blob}\t${name}\n`, 'mktree');
  toy.run('update-ref', store.ref, toy.run('commit-tree', tree, '-p', tip, '-m', 'planted'));
  return name;
}

/** The lookup either refuses or answers without the planted record. */
async function assertNotFound(
  world: ConfirmationWorld,
  confirmed: Confirmable,
  planted: string,
): Promise<void> {
  let found: string[];
  try {
    found = await lookup(world, confirmed.subject, confirmed.contract);
  } catch (error) {
    assert.ok(error instanceof VerifyRefusal, String(error));
    return;
  }
  assert.ok(!found.includes(planted), 'a record the reader refuses is no confirmation');
}

test('claim 4: a planted record the reader refuses is no confirmation, whatever its subject', async (t) => {
  const planted: readonly {
    name: string;
    change: (approval: PlanApprovalV2) => unknown;
  }[] = [
    {
      name: 'an approver in the role owner',
      change: (approval) => ({ ...approval, approver: { role: 'owner', profile: 'toy-owner' } }),
    },
    {
      name: 'an architect without a model profile',
      change: (approval) => ({ ...approval, approver: { role: 'architect', profile: null } }),
    },
    {
      name: 'a binding tree other than the subject tree',
      change: (approval) => ({
        ...approval,
        binding: { ...approval.binding, tree: shortId('b') },
      }),
    },
    {
      name: 'a binding base other than the subject base',
      change: (approval) => ({
        ...approval,
        binding: { ...approval.binding, base: shortId('c') },
      }),
    },
  ];
  for (const plantedCase of planted) {
    await t.test(plantedCase.name, async (subtest) => {
      const world = await confirmationWorld(subtest);
      const confirmed = await confirmable(world, world.base, world.head);
      const digest = await storeConfirmation(world, confirmed);
      const record = plantedCase.change(confirmationOf(confirmed, '2026-12-10T11:00:00Z'));
      const name = plant(world, canonicalText(record as never));
      await assertNotFound(world, confirmed, name);
      assert.notEqual(name, digest);
    });
  }
});
