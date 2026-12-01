import type { RouterConfig } from '@temrax/schema/config';

// The limits and budgets of one job, in the shape of the `router.limits.*`, `router.budgetUsd.*`
// and `router.imageLimit` settings. Configuration version 1 carries `router.timeoutMs` and
// `router.maxBudgetUsd` only; `routerLimits` maps them and takes the rest from the defaults.
export interface RouterLimits {
  readonly limits: {
    // The time limit of the whole job, every attempt and switch included.
    readonly jobTimeoutMs: number;
    // The largest request, in UTF-8 bytes, that may be sent.
    readonly promptBytes: number;
    // The largest answer, in UTF-8 bytes, that a result may rest on.
    readonly answerBytes: number;
  };
  readonly budgetUsd: {
    // The most one job may spend under API billing; zero allows no API attempt.
    readonly job: number;
  };
  // The most images one job may attach.
  readonly imageLimit: number;
}

// Every exceedance has its own cause in the result.
export type LimitCause =
  | 'prompt_limit_exceeded'
  | 'image_limit_exceeded'
  | 'answer_limit_exceeded'
  | 'budget_exceeded'
  | 'time_limit_exceeded';

export const ROUTER_LIMIT_DEFAULTS: RouterLimits = {
  limits: { jobTimeoutMs: 60_000, promptBytes: 1_048_576, answerBytes: 131_072 },
  budgetUsd: { job: 0 },
  imageLimit: 8,
};

const MAX_TIMEOUT_MS = 2_147_483_647;

function positiveInteger(value: unknown, maximum = Number.MAX_SAFE_INTEGER): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= maximum;
}

// Refuses a limit set that would make a check meaningless; a limit is never silently widened.
export function checkLimits(value: RouterLimits): RouterLimits {
  const invalid = (field: string) => new TypeError(`router limits: ${field}`);
  if (!value || typeof value !== 'object') throw invalid('object');
  const { limits, budgetUsd, imageLimit } = value;
  if (!positiveInteger(limits?.jobTimeoutMs, MAX_TIMEOUT_MS)) throw invalid('limits.jobTimeoutMs');
  if (!positiveInteger(limits.promptBytes)) throw invalid('limits.promptBytes');
  if (!positiveInteger(limits.answerBytes)) throw invalid('limits.answerBytes');
  if (!(typeof budgetUsd?.job === 'number' && Number.isFinite(budgetUsd.job) && budgetUsd.job >= 0))
    throw invalid('budgetUsd.job');
  if (!(typeof imageLimit === 'number' && Number.isSafeInteger(imageLimit) && imageLimit >= 0))
    throw invalid('imageLimit');
  return {
    limits: { ...limits },
    budgetUsd: { ...budgetUsd },
    imageLimit,
  };
}

export function routerLimits(
  router: Pick<RouterConfig, 'timeoutMs' | 'maxBudgetUsd'>,
  defaults: RouterLimits = ROUTER_LIMIT_DEFAULTS,
): RouterLimits {
  return checkLimits({
    limits: { ...defaults.limits, jobTimeoutMs: router.timeoutMs },
    budgetUsd: { ...defaults.budgetUsd, job: router.maxBudgetUsd },
    imageLimit: defaults.imageLimit,
  });
}
