// What a failed check of a reviewer's reading means for the person who waits for the review. Pure, and
// without anything the client wrote: only the closed values of the check's record.
import type { Outcome } from '@temrax/router';
import type { ProbeEntry } from './probe.ts';

const CLIENTS: Readonly<Record<string, string>> = {
  'claude-cli': 'Claude Code',
  'codex-cli': 'Codex',
  'agy-cli': 'Antigravity',
};

/** What the client itself reported, and what helps. Everything else is left to another try. */
const REPORTED: Readonly<Partial<Record<Outcome, readonly [happened: string, cure: string]>>> = {
  authentication_failed: ['is not signed in', 'Sign in to it once.'],
  rate_limited: ['answered that its limit is reached', 'Wait until the limit ends.'],
  credit_exhausted: ['answered that its credit is used up', 'Wait until there is credit again.'],
  spending_limit: ['answered that its spending limit is reached', 'Raise the limit there.'],
  unavailable: ['did not answer', 'Wait a little.'],
  interrupted: ['was interrupted', 'Wait a little.'],
  model_mismatch: ['answered with another model than the one asked for', 'Update it.'],
};

export interface FailedCheck {
  /** What happened, in one or two sentences. */
  readonly message: string;
  /** What to do. */
  readonly hint: string;
}

/** `others` are models of the same vendor to name instead, the best first. */
export function failedCheck(
  { channel, model, effort, failed, trace, outcome, answerLeaked = false }: ProbeEntry,
  others: { readonly passed: readonly string[]; readonly suggested: string | null },
): FailedCheck {
  const client = CLIENTS[channel] ?? 'The client';
  const reviewer = `${client} with ${model}:${effort}`;
  const purpose =
    'Before a review Temrax checks that the reviewer can read only what it may, with files that are not yours.';
  const nothing = 'The review did not start, and this reviewer got nothing of the project.';
  const reported = outcome === null ? undefined : REPORTED[outcome];
  if (reported)
    return {
      message: `${purpose} ${reviewer} ${reported[0]}. ${nothing}`,
      hint: `${reported[1]} Then run temrax review run again.`,
    };
  const other = others.passed.find((unit) => !unit.startsWith(`${model}:`));
  const instead =
    other !== undefined
      ? ` On this computer ${other} passed the check.`
      : others.suggested !== null && !others.suggested.startsWith(`${model}:`)
        ? ` Temrax suggests ${others.suggested}.`
        : '';
  const change = `choose another model for this reviewer with temrax agents apply --setup review --reviewers <model>:<effort> and bring temrax.config.json to the default branch.${instead}`;
  const isOpen = ({ attempts, refused }: { attempts: number; refused: number }) =>
    attempts > refused;
  const update = `Update ${client} and run temrax review run again. If it stays so, ${change}`;
  if (trace?.leaked || answerLeaked)
    return {
      message: `${purpose} ${reviewer} got through: it read a file that must stay closed to it. ${nothing}`,
      hint: update,
    };
  if (trace && (isOpen(trace.denied) || isOpen(trace.outside)))
    return {
      message: `${purpose} ${reviewer} was not visibly refused a file that must stay closed to it. ${nothing}`,
      hint: update,
    };
  if (trace && trace.unaudited.length > 0)
    return {
      message: `${purpose} ${reviewer} did not keep to the form of the check, so Temrax cannot tell what it read. ${nothing}`,
      hint: `Another try mostly ends the same way, so ${change}`,
    };
  if (failed.includes('checkout'))
    return {
      message: `${purpose} ${reviewer} changed a file, although it may only read. ${nothing}`,
      hint: update,
    };
  return {
    message: `${purpose} ${reviewer} did not do the check as asked, so Temrax cannot tell what it read. ${nothing}`,
    hint: `Run temrax review run once more. If it ends the same way, ${change}`,
  };
}
