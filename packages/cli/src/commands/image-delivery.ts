import { ghCommand } from '@temrax/core';
import { fromVersion8, type EffectiveConfig } from '@temrax/core/config';
import { deriveRequired, qaResults } from '@temrax/gate';
import { readRoleResults } from '@temrax/review';
import { localReport } from '@temrax/vcs-local';
import { changedPaths, gitGovernanceStore, type GitRepository } from '@temrax/verify';
import type { Host } from '../host.ts';
import { placesOf } from '../places.ts';
import { commonFolder } from '../pull-vcs.ts';
import { orderDigest, sha256 } from '../qa-order.ts';
import { keeperFor } from '../route-output.ts';
import { batchInput, claim, type Claim } from './image-reports.ts';
import { imageStore } from './image-state.ts';

export function demands(body: string): Claim[] {
  const unique = new Map<string, Claim>();
  for (const line of body.split(/\r\n|[\r\n]/u)) {
    if (!line.startsWith('IMAGE ')) continue;
    const { id, picture, expectation } = claim(line.slice(6), false);
    if (unique.has(id)) throw new SyntaxError();
    unique.set(id, { id, picture, expectation });
  }
  return [...unique.values()];
}

export function unmet(required: readonly Claim[], requests: readonly Claim[]) {
  return required.find(
    (d) =>
      !requests.some(
        (r) => r.id === d.id && r.picture === d.picture && r.expectation === d.expectation,
      ),
  );
}

interface Target {
  name: string;
  gh: string;
  repo: GitRepository;
}
interface Pull {
  base: string;
  head: string;
  number: number;
}

async function requiredClaims(
  host: Host,
  { repo, name, gh }: Target,
  pull: Pull,
  base: string,
  config: EffectiveConfig,
) {
  if (!fromVersion8(config) || !config.qa?.required.length) return [];
  const changed = await changedPaths(repo, base, pull.head);
  const roles = deriveRequired({ contract: null, changed, config }).assignments.filter(
    (item) => item.qa,
  );
  if (!roles.length) return [];
  const order = await orderDigest(
    host.github?.(gh) ?? ghCommand({ program: gh }),
    name,
    pull.number,
  );
  const stored = await readRoleResults(gitGovernanceStore(repo, 'role-result'), {
    repository: name,
    pullRequest: pull.number,
  });
  if (!order || stored.status !== 'read') return null;
  const results = await qaResults(repo, pull, config, order, stored.results);
  const claims: Claim[] = [];
  for (const { role } of roles) {
    const result = results.find(
      (r) => r.record.binding.assignment.role === role && r.validity.status !== 'stale',
    );
    // The gate already refuses a missing or ineffective plan. Only the latest counting report binds.
    if (
      !result ||
      result.validity.status !== 'effective' ||
      !result.standing.counts ||
      result.record.state !== 'finished'
    )
      continue;
    const body = await localReport(await commonFolder(repo), pull.number, result.digest).catch(
      () => null,
    );
    if (!body || sha256(body) !== result.record.binding.diff) return null;
    claims.push(...demands(body));
  }
  return claims;
}

export async function imageStop(
  host: Host,
  target: Target,
  pull: Pull,
  base: string,
  config: EffectiveConfig,
  green: string,
  commands: boolean,
) {
  const store = imageStore(placesOf(host.home).state, target.repo.repository, pull.head);
  const batch = commands ? store.current(green) : null;
  if (commands && (!batch || batch.base !== base))
    return { reason: 'image_batch_missing', next: 'temrax verify run' };
  let required;
  try {
    required = await requiredClaims(host, target, pull, base, config);
  } catch (error) {
    if (error instanceof SyntaxError) return { reason: 'image_demand_invalid', next: 'temrax qa' };
    throw error;
  }
  if (!required) return { reason: 'image_demand_unreadable', next: 'temrax qa' };
  const next = 'temrax image check --from-tests';
  const missing = unmet(required, batch?.requests ?? []);
  if (missing)
    return { reason: 'image_demand_missing', picture: missing.picture, id: missing.id, next };
  if (!batch?.requests.length) return null;
  const input = batchInput(batch);
  const answer = store.answer(batch, input, await keeperFor(host, target.repo, target.name));
  if (answer?.passed) return null;
  const failed = input.claims.find(
    (c) => answer?.decisions[Number(c.position) - 1]?.decision !== 'yes',
  )!;
  return { reason: 'image_check_required', picture: failed.picture, id: failed.id, next };
}
