// Stop this holder immediately after the reservation reaches disk, while the
// slot still holds proof that launch has not begun. No timing assumptions.
import { executionDefaults, slotStateLocation } from '@temrax/core/execution';
import { parseSlotState } from '@temrax/schema/slot-state';
import { identityProbe } from '@temrax/supervisor/host';
import { fileSlotBackend, openSlots } from '../../../slots/src/index.ts';

const [stateRoot, label, script] = process.argv.slice(2);
if (!stateRoot || !label || !script) throw new Error('Missing start request');
const settings = { ...executionDefaults, slots: { ...executionDefaults.slots, load: 1 } };
const store = fileSlotBackend(
  slotStateLocation(stateRoot, settings.slots.stateDir),
  identityProbe(),
);
const slots = openSlots({
  settings,
  stateRoot,
  backend: {
    ...store,
    async compareAndSet(expected, next) {
      const saved = await store.compareAndSet(expected, next);
      if (saved && parseSlotState(next).load[0]?.job) process.exit(23);
      return saved;
    },
  },
});
const hold = await slots.acquire({ request: 'load' }, { label });
await hold.run({ executable: process.execPath, cwd: stateRoot, args: ['-e', script, label] });
throw new Error('Missed the reserved start');
