// The stack adapter process: `node <this file> <adapter> [--checks=<kinds>]`, or
// `node <this file> python --pytest-marker` or the command adapter with --commands in the bound tree's
// checkout. It reads one request from stdin, answers on stdout and exits 0; an argument vector
// outside that fixed form (an adapter it does not install, kinds it does not know, unsorted or
// repeated, or kinds for an adapter without build and static parts) exits 2 without an answer.
// Nothing of the request reaches its arguments.
import { readFileSync } from 'node:fs';
import { readAdapterArguments, serveStack } from './stacks.ts';

if (import.meta.main) {
  const started = readAdapterArguments(process.argv.slice(2));
  if (started === null) process.exitCode = 2;
  else {
    const request = readFileSync(0, 'utf8');
    process.stdout.write(
      serveStack(
        started.adapter,
        process.cwd(),
        request,
        started.checks,
        process.env['TEMRAX_ADAPTER_REPORTS'],
        started.commands,
        started.pytestMarker,
      ),
    );
  }
}
