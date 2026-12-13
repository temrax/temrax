// REQ-BENCH-011. The evaluation owns one acquisition from preparation through measurement.
// Only an idle, unleased load hold can change entry without migrating a job or a lease.
import type { SlotBackend } from '@temrax/core/execution';
import { parseSlotState } from '@temrax/schema/slot-state';
import { openSlots, SlotRefusal, type Hold, type SlotsOptions } from '@temrax/slots';

async function upgrade(backend: SlotBackend, hold: Hold): Promise<void> {
  const text = await backend.read();
  if (text === null) throw new SlotRefusal('not_held');
  const state = parseSlotState(text);
  const own = state.load.find((entry) => entry.acquisition === hold.acquisition);
  if (!own) throw new SlotRefusal('not_held');
  // Never wait while holding load or jump ahead of an existing waiter.
  if (state.load.length !== 1 || state.waiting.length !== 0) throw new SlotRefusal('state_busy');
  if (own.job !== null || own.leases.length !== 0) throw new SlotRefusal('run_active');
  // The handle checks the process identity. CAS also covers cancellation during this check.
  await checkActive(hold);
  const { slots: _slots, ...window } = own;
  const next = JSON.stringify({ ...state, revision: state.revision + 1, load: [], window }) + '\n';
  parseSlotState(next);
  if (!(await backend.compareAndSet(text, next))) throw new SlotRefusal('state_conflict');
}

async function checkActive(hold: Hold): Promise<void> {
  if (await hold.cancelRequested()) throw new SlotRefusal('cancel_requested');
  if (Date.now() >= hold.deadline) throw new SlotRefusal('deadline_passed');
}

/** A shared evaluation with a final measurement. A refused upgrade ends it without measuring. */
export async function runMeasuredEvaluation<T, R>(
  options: SlotsOptions & { readonly backend: SlotBackend },
  prepare: () => Promise<T>,
  measure: (prepared: T) => Promise<R>,
): Promise<R> {
  if (!options.settings.slots.exclusive) throw new SlotRefusal('window_not_offered');
  const { backend } = options;
  const hold = await openSlots({ ...options, backend }).acquire(
    { request: 'load' },
    { label: 'evaluation' },
  );
  try {
    const prepared = await prepare();
    await upgrade(backend, hold);
    await checkActive(hold);
    return await measure(prepared);
  } finally {
    await hold.release();
  }
}
