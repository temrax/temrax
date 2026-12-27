// The view of a stored verdict or role result, shared by every gate and both review commands.
import type { EffectiveConfig } from '@temrax/core/config';
import { ValidityFailureError, type GateInput, type RecordPair } from '@temrax/gate';
import { releasedPaths } from '@temrax/review';
import {
  providerDataOf,
  releasedSecurity,
  releaseFor,
  routerLimits,
  rulesDigest,
  type ReviewView,
  type SecurityRules,
} from '@temrax/router';
import type { GitRepository } from '@temrax/verify';
import type { Host } from './host.ts';
import { readView } from './job-run.ts';
import type { Places } from './places.ts';

/** Only a released operation has a view to compare, even when the global hash would match. */
export function recordViews(
  read: (pair: RecordPair, security: SecurityRules, config: EffectiveConfig) => Promise<ReviewView>,
): GateInput['viewOf'] {
  return async (pair, config) => {
    const answer = releaseFor(providerDataOf(config.security), pair.provider, pair.operation);
    if (!answer.released)
      throw new ValidityFailureError({
        cause: 'view_refused',
        class: 'other',
        operation: null,
        helper: null,
      });
    const view = await read(pair, releasedSecurity(config.security, answer.release), config);
    return { sha256: view.sha256, paths: releasedPaths(view), review: view };
  };
}

/** A review plan may already have read exactly this pair under exactly these rules. */
export function pairViews(
  host: Host,
  places: Places,
  repository: GitRepository,
  current?: { readonly view: ReviewView; readonly deadline: number },
): GateInput['viewOf'] {
  return recordViews(async ({ base, head, authored }, security, config) => {
    if (
      !authored &&
      current !== undefined &&
      current.view.base === base &&
      current.view.candidate === head &&
      current.view.rules === rulesDigest(security)
    )
      return current.view;
    const read = await readView(
      host,
      places,
      {
        repository: repository.repository,
        base,
        candidate: head,
        git: repository.git,
        authored: authored ?? null,
      },
      security,
      current?.deadline ?? Date.now() + routerLimits(config.router).limits.jobTimeoutMs,
    );
    if ('cause' in read) throw new ValidityFailureError(read.failure);
    return read.view;
  });
}
