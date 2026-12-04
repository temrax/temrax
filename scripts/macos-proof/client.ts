// A client that starts one job, prints its ticket and waits to be killed: the restart case.
//   node client.ts <tools JSON> <slot> <mode> <program> <cwd> <timeout ms> [args]
import { start } from './supervision.ts';
import type { Mode, Tools } from './supervision.ts';

const [tools, slot, mode, program, cwd, timeout, ...args] = process.argv.slice(2) as [
  string,
  string,
  Mode,
  string,
  string,
  string,
  ...string[],
];
const ticket = await start(JSON.parse(tools) as Tools, slot, mode, {
  program,
  args,
  cwd,
  timeoutMs: Number(timeout),
});
process.stdout.write(JSON.stringify(ticket) + '\n');
setInterval(() => {}, 60000);
