// The stack adapter process: `node <this file> <adapter>` in the bound tree's checkout. It reads
// one request from stdin, answers on stdout and exits 0; an adapter name it does not install
// exits 2 without an answer. Nothing of the request reaches its arguments.
import { readFileSync } from 'node:fs';
import { serveStackRequest } from '@temrax/stack-node';
import { composeStack, isInstalledStack } from './stacks.ts';

if (import.meta.main) {
  const name = process.argv[2];
  if (process.argv.length !== 3 || !isInstalledStack(name)) process.exitCode = 2;
  else {
    const request = readFileSync(0, 'utf8');
    process.stdout.write(serveStackRequest(request, composeStack(name, process.cwd())));
  }
}
