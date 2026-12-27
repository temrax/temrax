import { ghCommand } from '@temrax/core';
import { fromVersion8, workSettings, type EffectiveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import { deriveRequired, qaResults } from '@temrax/gate';
import { readRoleResults } from '@temrax/review';
import { providerDataOf, releaseFor } from '@temrax/router';
import { governanceRefs } from '@temrax/schema/governance';
import { localReport } from '@temrax/vcs-local';
import { changedPaths, gitGovernanceStore, refTips, type GitRepository } from '@temrax/verify';
import type { Host } from '../host.ts';
import { placesOf } from '../places.ts';
import { commonFolder } from '../pull-vcs.ts';
import { orderDigest, sha256 } from '../qa-order.ts';
import { keeperFor } from '../route-output.ts';
import { batchInput, claim, type Claim } from './image-reports.ts';
import { imageStore, type VerifiedAttempt } from './image-state.ts';
import { commandsOf } from './settings.ts';

const IMAGE_ROLE = 'image-checker';
const ROLE_RESULT_REF = governanceRefs['role-result'];
const REF_READ_ATTEMPTS = 3;

export async function roleResultTipOf(repo: GitRepository): Promise<string> {
  const [tip] = await refTips(repo, [ROLE_RESULT_REF]);
  return tip ?? '';
}

function imageSetupNext(config: EffectiveConfig): string | null {
  const workRoles = workSettings(config).roles;
  if (workRoles.includes(IMAGE_ROLE))
    return 'Assign an OpenAI image-checker role on the base branch (for example with temrax agents apply --image on).';
  const assignment = config.router.assignments.find((entry) => entry.role === IMAGE_ROLE);
  if (!assignment)
    return 'Assign an OpenAI image-checker role on the base branch (for example with temrax agents apply --image on).';
  const profiles = assignment.profiles.map((id) => config.models.find((model) => model.id === id));
  if (profiles.some((profile) => !profile || profile.provider !== 'openai'))
    return 'Assign an OpenAI profile to image-checker on the base branch (for example with temrax agents apply --image on).';
  const releases = providerDataOf(config.security);
  if (!releases)
    return 'Add a security.providerData release for OpenAI review with attachments on the base branch.';
  const release = releaseFor(releases, 'openai', 'review');
  if (!release.released || !release.release.attachments)
    return 'Release review with attachments to OpenAI in temrax.config.json on the base branch (for example with temrax agents apply --image on).';
  return null;
}

/** Whether the base configuration can both capture test pictures and run the image checker. */
export function canCheckImages(config: EffectiveConfig): boolean {
  return commandsOf(evidenceSettings(config).stack).length > 0 && imageSetupNext(config) === null;
}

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
  githubHost: string;
  name: string;
  gh: string;
  repo: GitRepository;
}
interface Pull {
  base: string;
  head: string;
  number: number;
}

export interface ImageBinding {
  readonly base: string;
  readonly order: string | null;
  readonly qaDigests: ReadonlySet<string>;
  readonly roleResultTip: string;
}

async function readRoleResultsSnapshot(repo: GitRepository, name: string, pullRequest: number) {
  const store = gitGovernanceStore(repo, 'role-result');
  for (let attempt = 0; attempt < REF_READ_ATTEMPTS; attempt++) {
    const before = await roleResultTipOf(repo);
    const stored = await readRoleResults(store, { repository: name, pullRequest });
    const after = await roleResultTipOf(repo);
    if (stored.status !== 'read') return null;
    if (before === after) return { results: stored.results, roleResultTip: after };
  }
  return null;
}

async function requiredClaims(
  host: Host,
  { repo, name, gh, githubHost }: Target,
  pull: Pull,
  config: EffectiveConfig,
  merge: string,
  knownOrder?: string | null,
) {
  if (!fromVersion8(config) || !config.qa?.required.length) {
    return {
      claims: [] as Claim[],
      order: null,
      qaDigests: new Set<string>(),
      roleResultTip: await roleResultTipOf(repo),
    };
  }
  const changed = await changedPaths(repo, pull.base, merge);
  const roles = deriveRequired({ contract: null, changed, config }).assignments.filter(
    (item) => item.qa,
  );
  if (!roles.length) {
    return {
      claims: [] as Claim[],
      order: null,
      qaDigests: new Set<string>(),
      roleResultTip: await roleResultTipOf(repo),
    };
  }
  const order =
    knownOrder !== undefined
      ? knownOrder
      : await orderDigest(
          host.github?.(gh) ?? ghCommand({ program: gh }),
          name,
          pull.number,
          githubHost,
        );
  const snapshot = await readRoleResultsSnapshot(repo, name, pull.number);
  if (!order || !snapshot) return null;
  const results = await qaResults(
    repo,
    { base: pull.base, head: pull.head },
    config,
    order,
    snapshot.results,
  );
  const claims: Claim[] = [];
  const qaDigests = new Set<string>();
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
    qaDigests.add(result.digest);
    claims.push(...demands(body));
  }
  return { claims, order, qaDigests, roleResultTip: snapshot.roleResultTip };
}

export interface ImageDeliveryPassed {
  readonly blocked: false;
  readonly binding: ImageBinding;
  readonly imageChecks?: {
    readonly claims: readonly {
      readonly id: string;
      readonly picture: string;
      readonly position: string;
    }[];
    readonly attempts: readonly VerifiedAttempt[];
  };
}

export interface ImageDeliveryBlocked {
  readonly blocked: true;
  readonly reason: string;
  readonly next: string;
  readonly picture?: string;
  readonly id?: string;
  readonly attempts?: readonly VerifiedAttempt[];
}

export type ImageDeliveryDecision = ImageDeliveryPassed | ImageDeliveryBlocked;

export async function imageDelivery(
  host: Host,
  target: Target,
  pull: Pull,
  verifyBase: string,
  config: EffectiveConfig,
  green: string,
  commands: boolean,
  options?: { readonly merge?: string; readonly order?: string | null },
): Promise<ImageDeliveryDecision> {
  const store = imageStore(placesOf(host.home).state, target.repo.repository, pull.head);
  const batch = commands ? store.current(green) : null;
  if (commands && (!batch || batch.base !== verifyBase))
    return { blocked: true, reason: 'image_batch_missing', next: 'temrax verify run' };
  let required;
  try {
    required = await requiredClaims(
      host,
      target,
      pull,
      config,
      options?.merge ?? pull.head,
      options?.order,
    );
  } catch (error) {
    if (error instanceof SyntaxError)
      return { blocked: true, reason: 'image_demand_invalid', next: 'temrax qa' };
    throw error;
  }
  if (!required) return { blocked: true, reason: 'image_demand_unreadable', next: 'temrax qa' };
  const binding: ImageBinding = {
    base: pull.base,
    order: required.order,
    qaDigests: required.qaDigests,
    roleResultTip: required.roleResultTip,
  };
  const setupNext = imageSetupNext(config);
  const missing = unmet(required.claims, batch?.requests ?? []);
  if (missing) {
    const next = !commands
      ? 'Configure a test command with temrax init --test-command ... so tests receive TEMRAX_IMAGE_REPORTS, or update the QA plan.'
      : (setupNext ??
        'Write the demanded picture and request JSON into TEMRAX_IMAGE_REPORTS in your tests, then run temrax verify run and temrax image check --from-tests.');
    return {
      blocked: true,
      reason: 'image_demand_missing',
      picture: missing.picture,
      id: missing.id,
      next,
    };
  }
  if (!batch?.requests.length) return { blocked: false, binding };
  const input = batchInput(batch);
  const answer = store.answer(batch, input, await keeperFor(host, target.repo, target.name));
  if (answer?.passed) {
    return {
      blocked: false,
      binding,
      imageChecks: {
        claims: input.claims,
        attempts: answer.attempts,
      },
    };
  }
  const failed =
    input.claims.find((c) => answer?.decisions[Number(c.position) - 1]?.decision !== 'yes') ??
    input.claims[0]!;
  if (answer?.exhausted) {
    return {
      blocked: true,
      reason: 'image_retries_exhausted',
      picture: failed.picture,
      id: failed.id,
      attempts: answer.attempts,
      next: 'Change the picture or claim, run temrax verify run, then run temrax image check --from-tests.',
    };
  }
  return {
    blocked: true,
    reason: 'image_check_required',
    picture: failed.picture,
    id: failed.id,
    ...(answer ? { attempts: answer.attempts } : {}),
    next: setupNext ?? 'temrax image check --from-tests',
  };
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
  const decision = await imageDelivery(host, target, pull, base, config, green, commands);
  if (!decision.blocked) return null;
  const { blocked: _blocked, ...stop } = decision;
  return stop;
}
