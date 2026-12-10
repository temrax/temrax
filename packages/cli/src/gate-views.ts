// The router's view of a record's pair, as both modes of `temrax gate` judge a record's validity:
// built from the repository's Git objects under today's release rules, with the router's job time
// limit of the base configuration.
import { ValidityFailureError, type GateInput, type PairView } from '@temrax/gate';
import { releasedPaths } from '@temrax/review';
import { routerLimits } from '@temrax/router';
import type { BaseConfiguration, GitRepository } from '@temrax/verify';
import type { Host } from './host.ts';
import { readJobView } from './job-run.ts';
import type { Places } from './places.ts';

/**
 * The router's view of a pair under today's release rules. A view that cannot be built throws
 * `ValidityFailureError` with its failure in closed fields, which the gate names in its answer.
 */
export function pairViews(
  host: Host,
  places: Places,
  repository: GitRepository,
  configuration: BaseConfiguration,
): GateInput['viewOf'] {
  const { config } = configuration;
  const limit = routerLimits(config.router).limits.jobTimeoutMs;
  return async ({ base, head }): Promise<PairView> => {
    const deadline = Date.now() + limit;
    const read = await readJobView(
      host,
      places,
      { repository: repository.repository, base, candidate: head, git: repository.git },
      config,
      deadline,
    );
    if ('cause' in read) throw new ValidityFailureError(read.failure);
    return { sha256: read.view.sha256, paths: releasedPaths(read.view) };
  };
}
