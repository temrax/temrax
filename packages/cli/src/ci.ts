import { noneCi, type CiAdapter } from '@temrax/core/ci';
import { operationSettings, type EffectiveConfig } from '@temrax/core/config';
import { choice, type ParsedOptions } from './options.ts';
import { CliRefusal } from './outcome.ts';

export const CI_OPTIONS = { '--ci': 'value' } as const;
export type CiChoice = CiAdapter['provider'];

// Choosing a provider never starts it. Only the command that needs CI binds a repository.
export function ciChoice(options: ParsedOptions): CiChoice {
  return choice(options, '--ci', ['github-actions', noneCi.provider], 'github-actions');
}

export function teamCiRequired(ci: CiChoice, config: EffectiveConfig): boolean {
  return ci === 'none' && operationSettings(config).mode === 'team';
}

export function checkCi(ci: CiChoice, config: EffectiveConfig): void {
  if (teamCiRequired(ci, config))
    throw new CliRefusal('team_ci_required', 'team mode requires the server workflow');
}
