import { readFileSync } from 'node:fs';
import { start, cancel, recover } from '../../packages/supervisor/src/windows/index.ts';
import type { Command } from '../../packages/supervisor/src/windows/index.ts';

const [verb, slot, input] = process.argv.slice(2) as [string, string, string];
try {
  if (verb === 'start') {
    console.log(
      JSON.stringify(await start(slot, JSON.parse(readFileSync(input, 'utf8')) as Command)),
    );
  } else if (verb === 'cancel') {
    const ticket = recover(slot);
    if (!ticket) throw new Error('missing-ticket');
    console.log(JSON.stringify({ ticket, observation: cancel(ticket) }));
  } else throw new Error('unknown-verb');
} catch (error) {
  console.error(error instanceof Error ? error.message : 'client-failed');
  process.exitCode = 1;
}
