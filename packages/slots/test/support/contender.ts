// A contender process of the claim 10 cases. It acquires through the slot API, then takes tokens
// of the test's own counter: one of N token folders for a load hold, all N for the window, each by
// exclusive folder creation. The counter never reads the slot state; a token it cannot take while
// the slot API says it holds is a violation. Commands arrive as lines on standard input.
import '../../../supervisor/test/support/helper-store.ts';
import { mkdirSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { executionDefaults } from '@temrax/core/execution';
import { openSlotsWith, type Hold } from '../../src/slots.ts';
import { SlotRefusal } from '../../src/refusal.ts';

interface Plan {
  readonly stateRoot: string;
  readonly witness: string;
  readonly slots: Partial<(typeof executionDefaults)['slots']>;
  readonly request: 'load' | 'exclusive';
  readonly lanes?: number;
  /** Hold this long, then release by itself; without it the contender waits for `release`. */
  readonly holdMs?: number;
  /** Token count of the counter; N by default. A smaller count is the counter's positive control. */
  readonly tokens?: number;
}

const plan = JSON.parse(process.argv[2]!) as Plan;
const settings = { ...executionDefaults, slots: { ...executionDefaults.slots, ...plan.slots } };
const api = openSlotsWith({ stateRoot: plan.stateRoot, settings }, { pollMs: 25 });
const say = (line: string) => process.stdout.write(line + '\n');
const code = (error: unknown) => (error instanceof SlotRefusal ? error.code : 'error');
const taken: string[] = [];

function takeTokens(): boolean {
  const tokens = Array.from(
    { length: plan.tokens ?? settings.slots.load },
    (_, n) => `token-${n + 1}`,
  );
  const take = (name: string) => {
    try {
      mkdirSync(join(plan.witness, name));
      taken.push(name);
      return true;
    } catch {
      return false;
    }
  };
  if (plan.request === 'exclusive') return tokens.every(take);
  const lanes = plan.lanes ?? 1;
  for (const name of tokens) if (taken.length < lanes) take(name);
  return taken.length === lanes;
}
function returnTokens() {
  for (const name of taken.splice(0)) rmdirSync(join(plan.witness, name));
}

let hold: Hold;
try {
  hold = await api.acquire(
    plan.request === 'load'
      ? { request: 'load', lanes: plan.lanes ?? 1 }
      : { request: 'exclusive' },
    { label: 'contender' },
  );
} catch (error) {
  say(`refused ${code(error)}`);
  process.exit(2);
}
if (!takeTokens()) say('violation');
say(`held ${hold.acquisition} ${hold.slots.join(',')} ${taken.join(',')}`);

async function release() {
  returnTokens();
  say('releasing');
  await hold.release();
  say('released');
}
if (plan.holdMs !== undefined) {
  await new Promise((resolve) => setTimeout(resolve, plan.holdMs));
  await release();
  process.exit(0);
}
for await (const line of createInterface({ input: process.stdin })) {
  const [command, ...rest] = line.split(' ');
  if (command === 'release') {
    await release();
    process.exit(0);
  }
  if (command === 'try-release') {
    try {
      await hold.release();
      say('released');
      process.exit(0);
    } catch (error) {
      say(`release-refused ${code(error)}`);
    }
  }
  if (command === 'run' || command === 'run-until') {
    // A protected run that sleeps the given milliseconds, or (`run-until <file>`) first creates
    // `<file>.started`, proof that the job launched, and lasts until the test creates the file; its
    // outcome is reported when it ends.
    const args =
      command === 'run'
        ? ['-e', `setTimeout(() => {}, ${Number(rest[0])})`]
        : [
            '-e',
            "const fs = require('node:fs'); const f = process.argv[1]; fs.writeFileSync(f + '.started', ''); setInterval(() => fs.existsSync(f) && process.exit(0), 50);",
            rest.join(' '),
          ];
    void hold.run({ executable: process.execPath, cwd: plan.witness, args }).then(
      (outcome) => say(`run ${JSON.stringify(outcome)}`),
      (error) => say(`run-refused ${code(error)}`),
    );
    // The record shows the run once its start is reserved, which may be before the job launched.
    for (;;) {
      const status = await api.status();
      if (status.holds.some((item) => item.acquisition === hold.acquisition && item.running)) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    say('running');
  }
  if (command === 'try-run') {
    try {
      await hold.run({ executable: process.execPath, cwd: plan.witness, args: ['-e', ''] });
      say('second-run-started');
    } catch (error) {
      say(`run-refused ${code(error)}`);
    }
  }
}
