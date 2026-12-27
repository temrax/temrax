import { isDeepStrictEqual } from 'node:util';
import { fromVersion8, reviewSettings, type EffectiveConfig } from '@temrax/core/config';
import { readProfileStanding } from '@temrax/review';
import type { RoleResult } from '@temrax/schema/governance';
import { baseConfiguration, changedPaths, mergeBase, type GitRepository } from '@temrax/verify';
import { qaInputs } from './qa-inputs.ts';
import { coveredPaths, sameRequiredPaths } from './required.ts';
import type { Received, GateValidity } from './types.ts';

type Stored = Pick<Received<RoleResult>, 'digest' | 'record'>;

// The planner always reads the repository's test concept alongside the protected paths.
const QA_CONCEPT_PATH = '.temrax/test-concept.md';

function profileFields(
  profile:
    | {
        readonly id: string;
        readonly provider: string;
        readonly family: string;
        readonly model: string;
        readonly effort: string;
      }
    | undefined,
) {
  if (!profile) return null;
  return {
    id: profile.id,
    provider: profile.provider,
    family: profile.family,
    model: profile.model,
    effort: profile.effort,
  };
}

function qaRule(config: EffectiveConfig, role: string) {
  if (!fromVersion8(config)) return null;
  const rule = config.qa?.required.find((entry) => entry.role === role);
  if (!rule) return null;
  // The planner uses the first assigned profile, even when the role has fallbacks.
  const id = config.router.assignments.find((entry) => entry.role === role)?.profiles[0];
  return {
    paths: rule.paths,
    profile: profileFields(config.models.find((model) => model.id === id)),
  };
}

/** Whether a new QA plan bound to `base` would already be stale against `subject.base`. */
export async function qaBaseMoved(
  git: GitRepository,
  subject: { base: string; head: string },
  base: string,
  config: EffectiveConfig,
): Promise<boolean> {
  if (base === subject.base || !fromVersion8(config) || !config.qa?.required.length) return false;
  const moved = await changedPaths(git, base, subject.base);
  if (!moved.length) return false;
  if (coveredPaths([QA_CONCEPT_PATH], moved).length) return true;
  const bound = (await baseConfiguration(git, base)).config;
  if (!sameRequiredPaths(bound, config)) return true;
  const draftChanged = await changedPaths(git, base, subject.head);
  for (const { role } of config.qa.required) {
    const rule = qaRule(config, role);
    if (!rule || !isDeepStrictEqual(qaRule(bound, role), rule)) return true;
    if (!coveredPaths(rule.paths, draftChanged).length) {
      if (coveredPaths(rule.paths, moved).length) return true;
      continue;
    }
    const affected = await qaInputs(git, base, subject.head, rule.paths, config);
    if (await affected(moved, base, subject.base)) return true;
  }
  return false;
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
    const common = await mergeBase(git, base, subject.base).catch(() => null);
    if (!common) throw new Error('no_common_ancestor');
    return {
      paths: await changedPaths(git, base, subject.base),
      bound: (await baseConfiguration(git, base)).config,
    };
  }
  async function validity({ binding, profile }: RoleResult): Promise<GateValidity> {
    const stale: GateValidity = {
      status: 'stale',
      reasons: [],
      delta: { role: binding.assignment.role, paths: [] },
    };
    if (binding.request !== order || binding.head !== binding.base) return stale;
    if (!current) return { status: 'unknown' };
    const { role } = binding.assignment;
    const rule = qaRule(config, role);
    if (!rule || !isDeepStrictEqual(profileFields(profile.used), rule.profile)) return stale;
    if (binding.base === subject.base && current === subject.base) return { status: 'effective' };
    try {
      if (!changes.has(binding.base)) changes.set(binding.base, movement(binding.base));
      const { paths, bound } = await changes.get(binding.base)!;
      if (!sameRequiredPaths(bound, config)) return stale;
      if (!isDeepStrictEqual(qaRule(bound, role), rule)) return stale;
      if (coveredPaths([QA_CONCEPT_PATH], paths).length) return stale;
      if (!inputs.has(role))
        inputs.set(role, qaInputs(git, current, subject.head, rule.paths, config));
      const affected = await inputs.get(role)!;
      if (await affected(paths, binding.base, subject.base)) return stale;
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
