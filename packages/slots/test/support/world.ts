import '../../../supervisor/test/support/helper-store.ts';
import { rmSync } from 'node:fs';
import type { TestContext } from 'node:test';
import { executionDefaults, type ExecutionSettings } from '@temrax/core/execution';
import { emptyState } from '../../src/admission.ts';
import type { SlotState } from '@temrax/schema/slot-state';
import { ownedFolder } from './folder.ts';

type SlotSettings = ExecutionSettings['slots'];

/** A fresh state root below the test's own temporary folder, in its long path form. */
export function stateRoot(t: TestContext): string {
  const folder = ownedFolder('temrax-slots-');
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  return folder;
}

export function settings(slots: Partial<SlotSettings> = {}): ExecutionSettings {
  return { ...executionDefaults, slots: { ...executionDefaults.slots, ...slots } };
}

/** An invented process identity of the Windows or Linux form, for records only. */
export function invented(pid: number, linux = false) {
  return {
    pid,
    created: linux
      ? ['0123abcd', '0000', '4000', '8000', '00000000beef'].join('-') + ':12345'
      : '133000000000000000',
  };
}

export function record(change: Partial<SlotState>): SlotState {
  return { ...emptyState, ...change };
}

export function acquisition(n: number): string {
  return n.toString(16).padStart(32, 'a');
}
