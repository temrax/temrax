// After the job: eligibility again, against the profile the router actually used. A fallback to a
// profile the assignment would not have chosen blocks.
import type { Switch } from '@temrax/router';
import { blocked } from './types.ts';
import type { Assigned, SwitchChain, UsedProfile } from './types.ts';

const SWITCH_KINDS: readonly string[] = ['billing', 'model'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isEnd = (value: unknown): boolean =>
  isRecord(value) && typeof value.profile === 'string' && typeof value.billing === 'string';

// A switch in the router's form; a hole of a sparse list reads as `undefined` and is none.
function isSwitch(value: unknown): value is Switch {
  return (
    isRecord(value) &&
    typeof value.kind === 'string' &&
    SWITCH_KINDS.includes(value.kind) &&
    isEnd(value.from) &&
    isEnd(value.to)
  );
}

// The chain starts at the requested profile, each switch starts where the one before ended, and a
// billing switch keeps the profile. Returns the index of the first switch that breaks it, or -1.
function brokenSwitch(requested: string, switches: readonly unknown[]): number {
  let at = { profile: requested, billing: null as string | null };
  return switches.findIndex((step) => {
    if (!isSwitch(step)) return true;
    const continues =
      step.from.profile === at.profile && (at.billing === null || step.from.billing === at.billing);
    const keepsProfile = step.kind !== 'billing' || step.from.profile === step.to.profile;
    at = { profile: step.to.profile, billing: step.to.billing };
    return !continues || !keepsProfile;
  });
}

/** The profile the job ended on, when both it and the requested profile are eligible. */
export function checkUsedProfile(assigned: Assigned, chain: SwitchChain): UsedProfile {
  if (!isRecord(chain) || !Array.isArray(chain.switches))
    return blocked('switch_chain_invalid', { switches: 'not a list' });
  // Copied once, so every hole reads as `undefined` and every later read sees the same list.
  const switches: readonly unknown[] = [...chain.switches];
  const broken = brokenSwitch(chain.requested, switches);
  if (broken >= 0) return blocked('switch_chain_invalid', { switch: broken });
  const eligible = (id: unknown) => assigned.eligible.find((entry) => entry.profile.id === id);
  if (!eligible(chain.requested))
    return blocked('requested_ineligible', { profile: chain.requested });
  const last = switches.at(-1) as Switch | undefined;
  const usedId = last?.to.profile ?? chain.requested;
  const entry = eligible(usedId);
  if (!entry) return blocked('fallback_ineligible', { profile: usedId });
  const { id, provider, family, model, effort } = entry.profile;
  return {
    status: 'eligible',
    used: { id, provider, family, model, effort },
    disclosure: entry.disclosure,
  };
}
