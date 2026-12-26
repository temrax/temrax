import { fromVersion8, reviewSettings, type EffectiveConfig } from '@temrax/core/config';
import { readProfileStanding } from '@temrax/review';
import type { RoleResult } from '@temrax/schema/governance';
import { baseConfiguration, changedPaths, mergeBase, type GitRepository } from '@temrax/verify';
import { coveredPaths, sameRequiredPaths } from './required.ts';
import type { Received, GateValidity } from './types.ts';

type Stored = Pick<Received<RoleResult>, 'digest' | 'record'>;

/** Evaluate the same bindings for review and gate. Only base paths and the order can stale QA. */
export async function qaResults(
  git: GitRepository,
  subject: { base: string; head: string },
  config: EffectiveConfig,
  order: string,
  stored: readonly Stored[],
): Promise<Received<RoleResult>[]> {
  const current = await mergeBase(git, subject.base, subject.head).catch(() => null);
  const results: Received<RoleResult>[] = [];
  const changes = new Map<string, Promise<{ paths: string[]; bound: EffectiveConfig }>>();
  async function movement(base: string) {
    return {
      paths: await changedPaths(git, base, current!),
      bound: (await baseConfiguration(git, base)).config,
    };
  }
  async function validity({ binding }: RoleResult): Promise<GateValidity> {
    const stale: GateValidity = {
      status: 'stale',
      reasons: [],
      delta: { role: binding.assignment.role, paths: [] },
    };
    if (binding.request !== order || binding.head !== binding.base) return stale;
    if (!current) return { status: 'unknown' };
    if (binding.base === current && current === subject.base) return { status: 'effective' };
    try {
      if (!changes.has(binding.base)) changes.set(binding.base, movement(binding.base));
      const { paths, bound } = await changes.get(binding.base)!;
      if (!sameRequiredPaths(bound, config)) return stale;
      for (const layer of [bound, config]) {
        const entry =
          fromVersion8(layer) &&
          layer.qa?.required.find((item) => item.role === binding.assignment.role);
        if (entry && coveredPaths(entry.paths, paths).length) return stale;
      }
      return { status: 'effective' };
    } catch {
      return { status: 'unknown' };
    }
  }
  for (const entry of stored)
    if (entry.record.operation === 'qa')
      results.push({
        ...entry,
        validity: await validity(entry.record),
        standing: readProfileStanding(entry.record.readProfile, reviewSettings(config)),
      });
  return results.sort(
    (a, b) => b.record.binding.assignment.round - a.record.binding.assignment.round,
  );
}
