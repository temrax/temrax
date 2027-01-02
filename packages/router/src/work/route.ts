import { attemptCost, bundledCatalog, priceEntry } from '@temrax/pricing';
import type {
  EffectiveConfigV7,
  EffectiveConfigV8,
  EffectiveConfigV9,
  EffectiveConfigV10,
  EffectiveConfigV11,
  EffectiveConfigV12,
} from '@temrax/schema/config';
import { RouterRefusal } from '../refusal.ts';
import { workResult } from '../result.ts';
import type { Outcome } from '../types.ts';
import { agyWorker } from './agy.ts';
import { codexWorker } from './codex.ts';
import type { WorkAttempt } from './stream.ts';
import { runWorkTurn, type WorkRequest } from './turn.ts';

export interface WorkCommand extends Omit<
  WorkRequest,
  'model' | 'effort' | 'adapter' | 'deadline' | 'maxConcurrentTurns' | 'security'
> {
  readonly project:
    | EffectiveConfigV7
    | EffectiveConfigV8
    | EffectiveConfigV9
    | EffectiveConfigV10
    | EffectiveConfigV11
    | EffectiveConfigV12;
  readonly role: string;
  readonly executable: string;
  readonly home: string;
  readonly priceCatalog: string;
}

function outcome(cause: WorkAttempt['cause']): Outcome {
  switch (cause) {
    case null:
      return 'completed';
    case 'deadline':
      return 'limit_exceeded';
    case 'aborted':
    case 'end_unconfirmed':
      return 'interrupted';
    case 'state_missing':
      return 'invalid_response';
    default:
      return cause;
  }
}

// One subscription attempt. The trusted base supplies every policy value, including
// the first profile. A later profile can never rescue a refused or failed launch.
export function runCodexWork(command: WorkCommand) {
  return runWork(command, 'codex-cli');
}

export async function runWork(command: WorkCommand, channel: 'codex-cli' | 'agy-cli') {
  const { project, role, base, delivery, job } = command;
  const assignment = project.router.assignments.find((entry) => entry.role === role);
  const profile = project.models.find((model) => model.id === assignment?.profiles[0]);
  if (!project.work.roles.includes(role) || !profile)
    throw new RouterRefusal('role_unassigned', 'the project has not assigned this work role');
  const provider = channel === 'agy-cli' ? 'google' : 'openai';
  if (profile.provider !== provider || profile.endpoint !== undefined)
    throw new RouterRefusal('route_unsupported', 'no native writer for the assigned profile');
  const { model, effort } = profile;
  const turn = await runWorkTurn({
    ...command,
    model,
    effort,
    security: project.security,
    maxConcurrentTurns: project.work.maxConcurrentTurns,
    deadline: Date.now() + project.work.timeoutMs,
    adapter: channel === 'agy-cli' ? agyWorker(command) : codexWorker(command),
  });
  const { attempt, head, clean, cause, directory } = turn;
  const cost = attemptCost(attempt.usage, priceEntry(bundledCatalog, model), 'subscription');
  const result = workResult({
    job,
    binding: { delivery, base, head },
    worktreeClean: clean,
    conversation: attempt.conversation,
    text: attempt.text,
    priceCatalog: command.priceCatalog,
    attempt: {
      model,
      effort,
      channel,
      billing: 'subscription',
      usage: attempt.usage,
      cost,
      outcome: outcome(attempt.cause),
    },
    ...(cause === null ? {} : { cause }),
  });
  const reason = cause === 'invalid_response' ? attempt.reason : undefined;
  return { result, text: attempt.text, directory, profile: profile.id, reason };
}
