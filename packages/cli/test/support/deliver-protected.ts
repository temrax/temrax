// Shared helpers for the protected-branch delivery and V1.111 plan-row tests.
import { execSync } from 'node:child_process';
import { deliverProject } from '../../src/deliver.ts';
import { setup } from './delivery.ts';
import { git } from './gate-world.ts';
import { branchRules, pullParameters } from '../../../vcs-github/test/support/world.ts';

export type World = Awaited<ReturnType<typeof setup>>;

export const deliver = ({ target, row, hostFor }: World) => deliverProject(hostFor([row]), target);

/** The words that Temrax gets when the shell of this system reads the printed command. */
export const typed = (command: string): string[] => {
  const echo = `"${process.execPath}" -p "JSON.stringify(process.argv.slice(1))"`;
  return JSON.parse(
    execSync(
      command.replace(/^temrax/u, () => echo),
      { encoding: 'utf8' },
    ),
  );
};

/** A branch that takes a change only through a pull request, merged in one of these ways. */
export const pullRule = (...methods: string[]) => ({
  ...branchRules(['PULL_REQUEST']),
  rules: {
    totalCount: 1,
    nodes: [{ type: 'PULL_REQUEST', parameters: pullParameters(methods) }],
  },
});

/** The decision that the ref of the records holds last. */
export const decided = ({ world }: World) => {
  const names = git(world.work, ['ls-tree', '-r', '--name-only', 'refs/temrax/decisions']);
  const records = names.split('\n').filter(Boolean);
  return records.map((name) =>
    JSON.parse(git(world.work, ['show', `refs/temrax/decisions:${name}`])),
  );
};

export const settings = (squash: boolean, merge: boolean, rebase: boolean) => ({
  squashMergeAllowed: squash,
  mergeCommitAllowed: merge,
  rebaseMergeAllowed: rebase,
});

export const noRead = () => {
  throw new Error('unexpected read');
};

export function mergePolicy(merge: 'owner' | 'default', review = false) {
  return JSON.stringify({
    schemaVersion: 11,
    operation: { merge },
    evidence: { verify: { effectLevel: 'required' } },
    mergeGovernance: { gate: { effectLevel: 'required' } },
    ...(review && { review: { required: [{ role: 'review', paths: 'repository' }] } }),
  });
}
