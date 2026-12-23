// A GitHub that answers the queue read with recorded answers. Every answer the builder gives is
// checked against the selection of `QUEUE_QUERY` itself, so a recorded answer cannot hold a field
// the query does not select or miss one it does. Commit and entry IDs are invented.
import { QUEUE_QUERY } from '../../src/answers.ts';
import type { GitHubRunner } from '../../src/github.ts';
import { githubQueue } from '../../src/queue.ts';
import { selectionMismatch } from './graphql-shape.ts';
import { REPOSITORY, type Answer, type Call } from './world.ts';

/** Q, the group commit; B, its base; H the pull request head, H2 a later one; X and Y others. */
export const Q = '1a'.repeat(20);
export const B = '2b'.repeat(20);
export const H = '3c'.repeat(20);
export const H2 = '4d'.repeat(20);
export const X = '5e'.repeat(20);
export const Y = '6f'.repeat(20);

export const ENTRY_ID = 'MQE_lQDOExample0000000001';

export interface EntryShape {
  readonly id?: string;
  readonly position?: number;
  readonly state?: string;
  /** The entry's base commit; `null`: none. */
  readonly base?: string | null;
  /** The group commit and its parents; `null`: none. */
  readonly group?: { readonly commit: string; readonly parents: readonly string[] } | null;
  readonly pull?: { readonly number?: number; readonly head?: string; readonly state?: string };
}

/** The current entry of Q: at position 1, awaiting checks, on B, pull request 7 at H. */
export function entry(shape: EntryShape = {}): Record<string, unknown> {
  const group = shape.group === undefined ? { commit: Q, parents: [B] } : shape.group;
  const base = shape.base === undefined ? B : shape.base;
  return {
    id: shape.id ?? ENTRY_ID,
    position: shape.position ?? 1,
    state: shape.state ?? 'AWAITING_CHECKS',
    baseCommit: base === null ? null : { oid: base },
    headCommit:
      group === null
        ? null
        : {
            oid: group.commit,
            parents: { nodes: group.parents.map((oid) => ({ oid })) },
          },
    pullRequest: {
      number: shape.pull?.number ?? 7,
      headRefOid: shape.pull?.head ?? H,
      state: shape.pull?.state ?? 'OPEN',
    },
  };
}

/** A waiting entry: no group yet, as the platform answers it while the entry is queued. */
export function waiting(id: string, position: number, number: number): Record<string, unknown> {
  return entry({ id, position, state: 'QUEUED', base: null, group: null, pull: { number } });
}

/**
 * The answer of `QUEUE_QUERY`: the default branch, its tip and its queue entries (`null`: no merge queue),
 * checked against the query's selection.
 */
export function queueAnswer(
  entries: readonly Record<string, unknown>[] | null,
  tip: string | null = B,
  hasNextPage = false,
  main = 'main',
): string {
  const text = JSON.stringify({
    data: {
      repository: {
        defaultBranchRef: tip === null ? null : { name: main, target: { oid: tip } },
        mergeQueue:
          entries === null ? null : { entries: { pageInfo: { hasNextPage }, nodes: entries } },
      },
    },
  });
  const mismatch = selectionMismatch(QUEUE_QUERY, text);
  if (mismatch !== null) throw new Error(`the recorded answer leaves the selection: ${mismatch}`);
  return text;
}

/** A GitHub that answers the n-th queue read with `read(n)` and refuses every other call. */
export function queuePlatform(read: (count: number) => Answer) {
  const calls: Call[] = [];
  const runner: GitHubRunner = {
    run: async (args, input) => {
      if (input !== null) throw new Error('the reader sends no input');
      const variables: Record<string, string> = {};
      for (let index = 0; index < args.length; index += 1) {
        if (args[index] === '-f' || args[index] === '-F') {
          const field = args[index + 1] ?? '';
          const at = field.indexOf('=');
          variables[field.slice(0, at)] = field.slice(at + 1);
        }
      }
      const query = variables.query ?? '';
      calls.push({ args: [...args], query, variables });
      if (query !== QUEUE_QUERY) throw new Error('an unexpected GitHub call');
      const answer = read(calls.length);
      return { exit: answer.exit, stdout: new TextEncoder().encode(answer.stdout) };
    },
  };
  return { runner, calls };
}

/** The queue reader on the invented repository. */
export const reader = (runner: GitHubRunner) => githubQueue({ repository: REPOSITORY, runner });
