import { isDeepStrictEqual } from 'node:util';
import { fromVersion8, reviewSettings, type EffectiveConfig } from '@temrax/core/config';
import { readProfileStanding } from '@temrax/review';
import type { RoleResult } from '@temrax/schema/governance';
import { baseConfiguration, changedPaths, mergeBase, type GitRepository } from '@temrax/verify';
import { qaInputs } from './qa-inputs.ts';
import type { Received, GateValidity } from './types.ts';

type Stored = Pick<Received<RoleResult>, 'digest' | 'record'>;

function qaRule(config: EffectiveConfig, role: string) {
  if (!fromVersion8(config)) return null;
  const rule = config.qa?.required.find((entry) => entry.role === role);
  if (!rule) return null;
  // The planner uses the first assigned profile, even when the role has fallbacks.
  const id = config.router.assignments.find((entry) => entry.role === role)?.profiles[0];
  return { paths: rule.paths, profile: config.models.find((model) => model.id === id) };
}

/** Evaluate the same plan against the protected base for review and delivery. */
export async function qaResults(
  git: GitRepository,
  subject: { base: string; head: string },
  config: EffectiveConfig,
  order: string,
  stored: readonly Stored[],
): Promise<Received<RoleResult>[]> {
  const current = await mergeBase(git, subject.base, subject.head).catch(() => null);
  const results: Received<RoleResult>[] = [];
  const inputs = new Map<string, ReturnType<typeof qaInputs>>();
  const changes = new Map<string, Promise<{ paths: string[]; bound: EffectiveConfig }>>();
  async function movement(base: string) {
    return {
      paths: await changedPaths(git, base, subject.base),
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
    if (binding.base === subject.base && current === subject.base) return { status: 'effective' };
    try {
      if (!changes.has(binding.base)) changes.set(binding.base, movement(binding.base));
      const { paths, bound } = await changes.get(binding.base)!;
      const { role } = binding.assignment;
      const rule = qaRule(config, role);
      if (!rule || !isDeepStrictEqual(qaRule(bound, role), rule)) return stale;
      if (!inputs.has(role)) inputs.set(role, qaInputs(git, current, subject.head, rule.paths));
      const affected = await inputs.get(role)!;
      if (await affected(paths)) return stale;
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
