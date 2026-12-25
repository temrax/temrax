# @temrax/slots

Concurrency slots and exclusive execution windows for [`temrax`](https://www.npmjs.com/package/temrax). **Install `temrax`, not this package directly.**

`@temrax/slots` coordinates parallel verification and tool runs on one host using `N` load slots and an optional exclusive window in strict arrival order. Every command runs through [`@temrax/supervisor`](https://www.npmjs.com/package/@temrax/supervisor), and crashed holders are released only after the operating system confirms the process has ended.

## Programmatic use

```ts
import { openSlots } from '@temrax/slots';
import { executionSettings } from '@temrax/core/execution';

const slots = openSlots({ stateRoot, settings: executionSettings(config) });
const hold = await slots.acquire({ request: 'load', lanes: 1 }, { label: 'verify' });
try {
  const outcome = await hold.run({ executable, cwd, args });
} finally {
  await hold.release();
}
```

## Operations

- `acquire(request, options)`: reserves `lanes` load slots or the exclusive window in arrival order, leasing any configured resources before returning a `Hold`.
- `hold.run(command, callbacks?)`: launches one supervised command within the hold's runtime limit and waits for its confirmed exit.
- `hold.release()`: releases leased resources and frees the hold once the active run has ended.
- `cancel(acquisition)`, `reap()`, `status()` and operator release: inspect active slots, cancel a running job or clean up after a terminated holder (`temrax slot status --state-dir <name>`).

How it works inside: [`docs/packages/slots.md`](https://github.com/temrax/temrax/blob/main/docs/packages/slots.md).

Documentation: [Slot contracts](https://github.com/temrax/temrax/blob/main/docs/design/slot-contracts.md) · [Job lifecycle](https://github.com/temrax/temrax/blob/main/docs/architecture/adr/0007-job-lifecycle-and-supervision.md) · [temrax on GitHub](https://github.com/temrax/temrax#readme) · License: Apache-2.0.
