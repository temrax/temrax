// Independent counter-test for the merge settings of a repository (V1.111).
// Every expected value comes from the acceptance text and was written without reading the adapter.
// The commits are real. How many a change has, and whether one of them is a merge commit, is written
// down where the change is built, and never asked of Git. GitHub is the fake of `support/world.ts`.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  adapter,
  landingAnswer,
  ok,
  platform,
  pullParameters,
  records,
  type Call,
} from './support/world.ts';

type Method = 'squash' | 'merge' | 'rebase';
interface Rule {
  readonly type: string;
  readonly parameters: null | { readonly allowedMergeMethods: readonly string[] | null };
}
interface Change {
  readonly name: string;
  /** "The commits of a change are those that the head has and the checked base has not." */
  readonly commits: number;
  /** One of these commits is a merge commit. */
  readonly merge: boolean;
  readonly base: string;
  readonly head: string;
  /** For a base that has moved: GitHub's merge commit of head and base. */
  readonly server?: string;
}

// The text.

/** "Never stands against a landing; any other rule does, whatever the settings are." */
const HARMLESS = ['CREATION', 'DELETION', 'NON_FAST_FORWARD'];
/** "In the order squash, merge, rebase." */
const ORDER: readonly Method[] = ['squash', 'merge', 'rebase'];

/** "It lands them only where the settings let them into the branch as they are." */
function letIn({ commits, merge, server }: Change, settings: readonly Method[]): boolean {
  // "Where merge commits are allowed, every change." For a moved base they "have to be allowed".
  if (settings.includes('merge')) return true;
  if (server) return false;
  // "Where merge commits are not allowed and rebases are, a change without a merge commit."
  if (settings.includes('rebase')) return !merge;
  // "Where squashes alone are allowed, a change of exactly one commit that is no merge commit."
  return settings.includes('squash') && commits === 1 && !merge;
}

function oracle(change: Change, settings: readonly Method[], rules: readonly Rule[]): string {
  if (rules.every(({ type }) => HARMLESS.includes(type)) && letIn(change, settings))
    return `lands ${change.server ? "GitHub's merge commit" : 'the head'}`;
  // "Those that the settings allow, less those that a rule forbids."
  const forbids = ({ type, parameters }: Rule, method: Method) =>
    (type === 'REQUIRED_LINEAR_HISTORY' && method === 'merge') ||
    (type === 'REQUIRED_SIGNATURES' && method === 'rebase') ||
    (type === 'PULL_REQUEST' &&
      parameters?.allowedMergeMethods?.includes(method.toUpperCase()) === false);
  const methods = ORDER.filter(
    (method) => settings.includes(method) && !rules.some((rule) => forbids(rule, method)),
  );
  return `hands over: ${methods.join(' ') || 'no method'}`;
}

// The rows.

/** Every set of settings. Without any, no line lets a change in: "everything else is handed over". */
const SETTINGS = ORDER.reduce<Method[][]>(
  (all, method) => [...all, ...all.map((some) => [...some, method])],
  [[]],
);
const rule = (type: string, parameters: Rule['parameters'] = null): Rule => ({ type, parameters });
const RULES: readonly (readonly Rule[])[] = [
  [],
  [rule('DELETION')],
  HARMLESS.map((type) => rule(type)),
  [rule('PULL_REQUEST', pullParameters(null))],
  [rule('CREATION'), rule('PULL_REQUEST', pullParameters(['REBASE', 'MERGE']))],
  [rule('REQUIRED_LINEAR_HISTORY')],
  [rule('REQUIRED_SIGNATURES')],
];

/** `base` and `topic` each have one commit on `fork`; they change different files. */
function changesOf({ commit, fork, base, head: topic }: ReturnType<typeof records>): Change[] {
  const on = (a: string, parents: readonly string[], more: Readonly<Record<string, string>> = {}) =>
    commit({ 'a.txt': a, 'b.txt': 'b2\n', ...more }, parents);
  const one = on('one\n', [base]);
  const two = on('two\n', [one]);
  const three = on('three\n', [two]);
  const empty = on('a1\n', [base]);
  const side = on('a1\n', [base], { 'c.txt': 'side\n' });
  const joined = on('one\n', [one, side], { 'c.txt': 'side\n' });
  // The topic is in this base already, by a merge commit.
  const landed = on('a2\n', [base, topic]);
  const later = commit({ 'a.txt': 'a3\n', 'b.txt': 'b1\n' }, [topic]);

  const plain = { merge: false, base };
  const merge = { merge: true, base };
  return [
    { ...plain, name: 'one commit', commits: 1, head: one },
    { ...plain, name: 'two commits', commits: 2, head: two },
    { ...plain, name: 'three commits', commits: 3, head: three },
    { ...plain, name: 'an empty commit and a real one', commits: 2, head: on('new\n', [empty]) },
    { ...merge, name: 'one commit, a merge', commits: 1, head: on('new\n', [base, fork]) },
    { ...merge, name: 'a commit, then older history', commits: 2, head: on('new\n', [one, fork]) },
    {
      ...merge,
      name: 'an older branch that merged main',
      commits: 2,
      head: on('a2\n', [topic, base]),
    },
    { ...merge, name: 'a side branch merged', commits: 3, head: joined },
    { ...merge, name: 'a commit after such a merge', commits: 4, head: on('new\n', [joined]) },
    { ...plain, name: 'three commits, two in the base', commits: 1, base: two, head: three },
    {
      ...plain,
      name: 'one after a merged part',
      commits: 1,
      base: landed,
      head: on('new\n', [landed]),
    },
    { ...plain, name: 'a moved base, one commit', commits: 1, head: topic, server: landed },
    {
      ...plain,
      name: 'a moved base, two commits',
      commits: 2,
      head: later,
      server: on('a3\n', [base, later]),
    },
  ];
}

// The run.

/** Asks the adapter to land once and says in one line what it answered and what GitHub got. */
async function ask(
  { local, git }: ReturnType<typeof records>,
  { base, head, server }: Change,
  settings: readonly Method[],
  rules: readonly Rule[],
): Promise<string> {
  const target = server ?? head;
  const tree = git(['rev-parse', `${target}^{tree}`]);
  let moved = false;
  const github = platform({
    read: () => {
      throw new Error('no other read belongs to a landing');
    },
    landing: () => {
      const answer = landingAnswer(base, head, moved);
      const { repository } = answer.data;
      Object.assign(repository, {
        squashMergeAllowed: settings.includes('squash'),
        mergeCommitAllowed: settings.includes('merge'),
        rebaseMergeAllowed: settings.includes('rebase'),
      });
      Object.assign(repository.defaultBranchRef, {
        rules: { totalCount: rules.length, nodes: rules },
      });
      if (moved) {
        repository.defaultBranchRef.target.oid = target;
        repository.pullRequest.mergeCommit = { oid: target };
      } else if (server) {
        const parents = { totalCount: 2, nodes: [{ oid: base }, { oid: head }] };
        Object.assign(repository.pullRequest, {
          potentialMergeCommit: { oid: server, tree: { oid: tree }, parents },
        });
      }
      return ok(JSON.stringify(answer));
    },
    advance: () => {
      moved = true;
      return ok(JSON.stringify({ data: { updateRefs: { clientMutationId: null } } }));
    },
    enqueue: () => ok('{}'),
  });
  let said: string;
  try {
    const answer = await adapter(github.runner, local).fastForward!({ id: 7, base, head, tree });
    said =
      answer.outcome === 'verified'
        ? `hands over: ${answer.methods.join(' ') || 'no method'}`
        : answer.outcome;
  } catch (error) {
    said = `refused: ${String((error as { reason?: unknown }).reason ?? error)}`;
  }
  // "The settings are read in the same answer as the rules": by the first call.
  const first = github.calls[0]?.query ?? '';
  for (const field of ['squashMergeAllowed', 'mergeCommitAllowed', 'rebaseMergeAllowed', 'rules'])
    if (!first.includes(field)) said += `; ${field} not read`;
  // An update is conditional: from the checked base, and never by force.
  const update = ({ query, variables }: Call) =>
    variables.ref === 'refs/heads/main' &&
    variables.base === base &&
    /beforeOid: \$base, afterOid: \$head, force: false/u.test(query)
      ? ({ [head]: 'the head', [target]: server ? "GitHub's merge commit" : 'the head' }[
          variables.head ?? ''
        ] ?? 'another commit')
      : 'without the condition';
  const updates = github.advances().map(update);
  if (said === 'merged' && updates.length === 1) said = `lands ${updates[0]}`;
  else if (updates.length > 0) said += `; updates: ${updates.join(', ')}`;
  return github.enqueues().length > 0 ? `${said}; enqueues` : said;
}

test('the merge settings decide which commits land as they are', async (t) => {
  const world = records(t);
  const rows = SETTINGS.flatMap((settings) => RULES.map((rules) => ({ settings, rules })));
  for (const change of changesOf(world))
    await t.test(`${change.name} (${rows.length} rows)`, async () => {
      const found: object[] = [];
      const queue = rows.values();
      // A few rows at a time, since each waits for Git.
      const worker = async () => {
        for (const { settings, rules } of queue) {
          const expected = oracle(change, settings, rules);
          const got = await ask(world, change, settings, rules);
          if (expected !== got)
            found.push({
              settings: settings.join(' '),
              rules: JSON.stringify(rules),
              expected,
              got,
            });
        }
      };
      await Promise.all(Array.from({ length: 16 }, worker));
      assert.deepEqual(found, []);
    });
});
