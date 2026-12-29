import { SlotRefusal, type Slots } from '@temrax/slots';
import { runVerification, type VerificationInput } from '@temrax/verify';

// Verification holds at most one acquisition. It alone releases that hold after
// the supervisor confirms the end. A cancellation can itself wait for release.
export async function withGuardedSlots<T>(
  slots: Slots,
  run: (guarded: Slots, signal: AbortSignal) => Promise<T>,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let active: string | null = null;
  let cancellation: Promise<unknown> | undefined;
  let reaped = false;
  async function cancel(acquisition: string) {
    try {
      await slots.cancel(acquisition);
    } catch (error) {
      // The job reads the request from disk. If that write failed, aborting
      // the wait alone cannot stop it. Retry once while this hold is ours.
      if (
        active === acquisition &&
        error instanceof SlotRefusal &&
        error.code === 'state_unreadable'
      )
        await slots.cancel(acquisition).catch(() => undefined);
    }
  }
  function interrupt() {
    controller.abort();
    if (active !== null) cancellation ??= cancel(active);
  }
  const guarded: Slots = {
    ...slots,
    async acquire(request, options) {
      if (!reaped) {
        await slots.reap();
        reaped = true;
      }
      const hold = await slots.acquire(request, options);
      active = hold.acquisition;
      // Admission can complete just as the wait is aborted.
      if (signal.aborted) interrupt();
      return {
        ...hold,
        async run(command, runOptions) {
          if (signal.aborted) throw new SlotRefusal('cancelled');
          const outcome = await hold.run(command, runOptions);
          // A clean exit can race the cancellation write.
          if (signal.aborted && outcome.outcome === 'ended' && outcome.cancel === null)
            return { ...outcome, cancel: 'requested' as const };
          return outcome;
        },
        async release() {
          try {
            await hold.release();
          } finally {
            active = null;
          }
        },
      };
    },
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    const result = await run(guarded, signal);
    return { result, interrupted: signal.aborted };
  } finally {
    await cancellation;
    process.off('SIGTERM', interrupt);
    process.off('SIGINT', interrupt);
  }
}

export async function withVerificationSlots<T>(
  input: VerificationInput,
  run: (guarded: VerificationInput) => Promise<T>,
) {
  return withGuardedSlots(input.execution.slots, (guarded, signal) =>
    run({
      ...input,
      execution: { ...input.execution, slots: guarded, signal },
    }),
  );
}

export async function verifyWithSlots(input: VerificationInput) {
  const { result, interrupted } = await withVerificationSlots(input, runVerification);
  // An interrupt also stops an observing run, whose verdict alone would not block.
  return interrupted ? { ...result, blocks: true, green: null } : result;
}
