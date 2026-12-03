// One step of the real observer, run as a program: `node observer-step.ts <root> <outcome file>`.
// It emits two invented usage events into the inbox of the operational stream below `<root>` and
// collects them into the `file` journal, then does the same for the `git-ref` journal, and appends
// one line with every outcome to the outcome file. The claim 7 test runs it before a router job
// and lets the invented Claude CLI run it during each model call, so the observer writes into the
// namespace while the job holds its bound view. It never throws: an observer that fails is one of
// the states the test compares, and its outcome is recorded instead.
import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { observationDefaults } from '@temrax/core/observation';
import type { ObservationDestinationKind } from '@temrax/core/observation';
import { collect, createInbox, openDestination, streamLayout } from '@temrax/observer';

const DESTINATIONS: readonly ObservationDestinationKind[] = ['file', 'git-ref'];

interface StepOutcome {
  readonly destination: ObservationDestinationKind;
  readonly emitted: readonly string[];
  readonly collected: string;
}

const usage = () => ({
  schemaVersion: 1,
  kind: 'usage',
  eventId: randomBytes(32).toString('hex'),
  occurredAt: null,
  observedAt: '2030-01-01T00:00:00Z',
  stream: 'operational',
  source: { adapter: 'example-observer-step', adapterVersion: 1, formatVersion: '1' },
  context: {},
  payload: {
    provider: 'anthropic',
    model: 'example-model',
    billing: 'subscription',
    tokens: { input: 1, cachedInput: 0, cacheWrite: 0, output: 1, reasoning: null },
  },
});

async function step(root: string, destination: ObservationDestinationKind): Promise<StepOutcome> {
  const settings = { ...observationDefaults, destination };
  const inbox = createInbox({ root, settings });
  const emitted = [inbox.emit(usage()).status, inbox.emit(usage()).status];
  let collected: string;
  try {
    const result = await collect({
      root,
      settings,
      stream: 'operational',
      destination: openDestination(streamLayout(root, settings, 'operational'), destination),
    });
    collected = result.status;
  } catch {
    collected = 'threw';
  }
  return { destination, emitted, collected };
}

const [root, outcomeFile] = process.argv.slice(2);
if (root !== undefined && outcomeFile !== undefined) {
  const outcomes: StepOutcome[] = [];
  for (const destination of DESTINATIONS) outcomes.push(await step(root, destination));
  appendFileSync(outcomeFile, `${JSON.stringify(outcomes)}\n`);
}
