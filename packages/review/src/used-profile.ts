// After the job: eligibility again, against the profile the router actually used. A fallback to a
// profile the assignment would not have chosen blocks.
import type { Switch } from '@temrax/router';
import { blocked } from './types.ts';
import type { Assigned, SwitchChain, UsedProfile } from './types.ts';

const SWITCH_KINDS: readonly string[] = ['billing', 'model'];

// The chain starts at the requested profile, each switch starts where the one before ended, and a
// billing switch keeps the profile. Returns the index of the first switch that breaks it, or -1.
function brokenSwitch(chain: SwitchChain): number {
  let at = { profile: chain.requested, billing: null as string | null };
  return chain.switches.findIndex((step: Switch) => {
    const continues =
      step.from.profile === at.profile && (at.billing === null || step.from.billing === at.billing);
    const keepsProfile = step.kind !== 'billing' || step.from.profile === step.to.profile;
    at = { profile: step.to.profile, billing: step.to.billing };
    return !SWITCH_KINDS.includes(step.kind) || !continues || !keepsProfile;
  });
}

/** The profile the job ended on, when both it and the requested profile are eligible. */
export function checkUsedProfile(assigned: Assigned, chain: SwitchChain): UsedProfile {
  const broken = brokenSwitch(chain);
  if (broken >= 0) return blocked('switch_chain_invalid', { switch: broken });
  const eligible = (id: string) => assigned.eligible.find((entry) => entry.profile.id === id);
  if (!eligible(chain.requested))
    return blocked('requested_ineligible', { profile: chain.requested });
  const usedId = chain.switches.at(-1)?.to.profile ?? chain.requested;
  const entry = eligible(usedId);
  if (!entry) return blocked('fallback_ineligible', { profile: usedId });
  const { id, provider, family, model, effort } = entry.profile;
  return {
    status: 'eligible',
    used: { id, provider, family, model, effort },
    disclosure: entry.disclosure,
  };
}
