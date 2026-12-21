// Existing gate fixtures assign their own manifest hashes. Reconstruct the content for
// each requested pair separately, from the objects of the disposable fixture repository.
import { execFileSync } from 'node:child_process';
import { buildView, type GitObject } from '../../../router/src/index.ts';
import type { GateInput } from '../../src/index.ts';

export function fixtureViews(
  git: GateInput['git'],
  binding: { sha256: string; paths: readonly string[] },
): GateInput['viewOf'] {
  const objects = new Map<string, GitObject>();
  return async ({ base, head }) => {
    const review = await buildView({
      base,
      candidate: head,
      security: { exclude: [], secretPatterns: [] },
      objects: {
        async read(id) {
          const known = objects.get(id);
          if (known) return known;
          const raw = execFileSync(git.git, ['cat-file', '--batch'], {
            cwd: git.repository,
            input: id + '\n',
          });
          const end = raw.indexOf(10);
          const type = raw.subarray(0, end).toString().split(' ')[1]!;
          const data = { type, bytes: raw.subarray(end + 1, -1) };
          objects.set(id, data);
          return data;
        },
      },
    });
    return { ...binding, review };
  };
}
