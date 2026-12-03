// The `none` resource provider (REQ-SLOTS-002): a resource that does not exist outside Temrax.
// A lease succeeds before its deadline and records nothing external; every end succeeds, because
// nothing of a lease can remain.
import type {
  EndOutcome,
  LeaseOutcome,
  LeaseRequest,
  ResourceAdapter,
  ResourceStatus,
} from '@temrax/core/execution';

/** The lease id the slot state records for every `none` lease. */
export const noneLease = 'none';

const ended: EndOutcome = Object.freeze({ outcome: 'ended' });
const status: ResourceStatus = Object.freeze({
  available: true,
  leases: Object.freeze([]),
  reason: null,
});

/** The adapter of provider `none`; `clock` gives epoch milliseconds (default `Date.now`). */
export function noneAdapter(clock: () => number = Date.now): ResourceAdapter {
  return {
    provider: 'none',
    adapterVersion: 1,
    async lease(request: LeaseRequest): Promise<LeaseOutcome> {
      if (request.resource.provider !== 'none')
        return { outcome: 'refused', reason: 'invalid_settings' };
      if (request.signal?.aborted === true) return { outcome: 'refused', reason: 'cancelled' };
      if (clock() >= request.deadline) return { outcome: 'refused', reason: 'deadline_passed' };
      return { outcome: 'leased', lease: noneLease, environment: {} };
    },
    async release() {
      return ended;
    },
    async status() {
      return status;
    },
    async cancel() {
      return ended;
    },
    async reap() {
      return ended;
    },
  };
}
