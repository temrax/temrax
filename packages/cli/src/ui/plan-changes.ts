// The changes in which nothing had to be built. That somebody landed a change proves nothing about who
// wrote it, so only the files of the change can show that it needed no implementer.
import { changedFiles, GitReadFailure } from '@temrax/observer';
import type { JournalView } from '../observe.ts';
import { baseOf } from './cost-model.ts';

/** Where the procedures `temrax-spec` and `temrax-define` keep a plan. */
const PLAN = 'docs/plan/';

/** The deliveries that hold files of the plan and nothing else. Git is asked only where it matters. */
export async function planChanges(
  repository: string,
  { deliveries, measurements }: Pick<JournalView, 'deliveries' | 'measurements'>,
): Promise<ReadonlySet<string>> {
  const planned = new Set<string>();
  const built = new Set<string>();
  for (const { delivery, part } of measurements.values()) {
    if (delivery === undefined) continue;
    if (part === 'architect') planned.add(delivery);
    else if (part === 'worker') built.add(delivery);
  }
  const asked = deliveries.flatMap(({ delivery, merges }) => {
    if (merges.length === 0 || !planned.has(delivery) || built.has(delivery)) return [];
    const ranges = merges.map((merge) => [merge.commit, baseOf(merge)] as const);
    return [{ delivery, ranges }];
  });
  const since = new Map<string, string>();
  for (const { ranges } of asked)
    for (const [commit, base] of ranges) if (base !== null) since.set(commit, base);
  try {
    const files = await changedFiles(repository, [...since.keys()], since);
    const isPlan = ([commit]: readonly [string, string | null]) => {
      const own = [...(files.get(commit) ?? [])];
      return own.length > 0 && own.every((file) => file.startsWith(PLAN));
    };
    return new Set(
      asked.flatMap(({ delivery, ranges }) => (ranges.every(isPlan) ? [delivery] : [])),
    );
  } catch (error) {
    // Without Git's answer nothing is proven.
    if (!(error instanceof GitReadFailure)) throw error;
    return new Set();
  }
}
