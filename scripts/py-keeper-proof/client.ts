// A supervisor process of its own for the proof: it starts a job, or recovers the slot's latest job
// and cancels or inspects it, through the unchanged adapter driving keeper.py.
import { readFileSync } from 'node:fs';
import { pythonAdapter } from './adapter.ts';

const [verb, slot, input] = process.argv.slice(2) as [string, string, string | undefined];
try {
  const { cancel, inspect, recover, start } = await pythonAdapter();
  if (verb === 'start') {
    console.log(JSON.stringify(await start(slot, JSON.parse(readFileSync(input!, 'utf8')))));
  } else if (verb === 'cancel' || verb === 'inspect') {
    const ticket = recover(slot);
    if (!ticket) throw new Error('missing-ticket');
    const observation = verb === 'cancel' ? cancel(ticket) : inspect(ticket);
    console.log(JSON.stringify({ ticket, observation }));
  } else throw new Error('unknown-verb');
} catch (error) {
  console.error(error instanceof Error ? error.message : 'client-failed');
  process.exitCode = 1;
}
