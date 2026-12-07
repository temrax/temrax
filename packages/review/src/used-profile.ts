// After the job: eligibility again, against the profile the router actually used. A fallback to a
// profile the assignment would not have chosen blocks.
import { copyFields, copyList } from './input.ts';
import { blocked } from './types.ts';
import type { Assigned, SwitchChain, UsedProfile } from './types.ts';

const SWITCH_KINDS: readonly string[] = ['billing', 'model'];
/** The most switches the verdict record holds. */
export const MAX_SWITCHES = 64;

interface End {
  readonly profile: string;
  readonly billing: string;
}
interface Step {
  readonly kind: string;
  readonly from: End;
  readonly to: End;
}

function copyEnd(value: unknown): End | null {
  const end = copyFields(value, ['profile', 'billing']);
  return end !== null && typeof end.profile === 'string' && typeof end.billing === 'string'
    ? { profile: end.profile, billing: end.billing }
    : null;
}

// A switch in the router's form, read once; a hole reads as `undefined` and is none.
function copyStep(value: unknown): Step | null {
  const step = copyFields(value, ['kind', 'from', 'to']);
  if (step === null || typeof step.kind !== 'string' || !SWITCH_KINDS.includes(step.kind))
    return null;
  const from = copyEnd(step.from);
  const to = copyEnd(step.to);
  return from !== null && to !== null ? { kind: step.kind, from, to } : null;
}

// The chain starts at the requested profile, each switch starts where the one before ended, and a
// billing switch keeps the profile. Returns the index of the first switch that breaks it, or -1.
function brokenSwitch(requested: unknown, steps: readonly (Step | null)[]): number {
  let at: { profile: unknown; billing: string | null } = { profile: requested, billing: null };
  return steps.findIndex((step) => {
    if (step === null) return true;
    const continues =
      step.from.profile === at.profile && (at.billing === null || step.from.billing === at.billing);
    const keepsProfile = step.kind !== 'billing' || step.from.profile === step.to.profile;
    at = step.to;
    return !continues || !keepsProfile;
  });
}

/** The profile the job ended on, when both it and the requested profile are eligible. */
export function checkUsedProfile(assigned: Assigned, chain: SwitchChain): UsedProfile {
  const read = copyFields(chain, ['requested', 'switches']);
  const listed = read === null ? null : copyList(read.switches, MAX_SWITCHES);
  if (read === null || listed === null)
    return blocked('switch_chain_invalid', { switches: 'not a list of at most 64' });
  const steps = listed.map(copyStep);
  const broken = brokenSwitch(read.requested, steps);
  if (broken >= 0) return blocked('switch_chain_invalid', { switch: broken });
  const eligible = (id: unknown) => assigned.eligible.find((entry) => entry.profile.id === id);
  if (!eligible(read.requested))
    return blocked('requested_ineligible', { profile: read.requested });
  const usedId = steps.at(-1)?.to.profile ?? read.requested;
  const entry = eligible(usedId);
  if (!entry) return blocked('fallback_ineligible', { profile: usedId });
  const { id, provider, family, model, effort } = entry.profile;
  return {
    status: 'eligible',
    used: { id, provider, family, model, effort },
    disclosure: entry.disclosure,
  };
}
