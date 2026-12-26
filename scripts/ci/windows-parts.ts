// Check the whole partition on this runner before printing the requested part for node --test.
// WINDOWS_SELECTED is `true` when a merge group runs only the tests that read its change: such a
// list is checked as a pull request's selection is (every file exists, none runs twice). The plan
// decides that and `ci-gate` holds the run to it; any other value demands the whole suite.
import { globSync } from 'node:fs';
import { partitionProblem } from './test-parts.ts';

function main(): void {
  const [command, number] = process.argv.slice(2);
  const part = Number(number);
  if (command !== 'part' || !Number.isSafeInteger(part) || part < 1)
    throw new Error('usage: node scripts/ci/windows-parts.ts part <n>');
  const parts: unknown = JSON.parse(process.env.WINDOWS_PARTS ?? '');
  const suite = globSync('packages/*/test/**/*.test.ts').map((file) => file.replaceAll('\\', '/'));
  const event = process.env.GITHUB_EVENT_NAME;
  const selection = event === 'merge_group' && process.env.WINDOWS_SELECTED === 'true';
  const problem = partitionProblem('windows', parts, suite, selection ? 'pull_request' : event);
  if (problem !== undefined) throw new Error(`the Windows parts are not a partition: ${problem}`);
  const own = (parts as string[][])[part - 1];
  if (own === undefined) throw new Error(`there is no part ${part}`);
  process.stdout.write(`${own.join('\n')}\n`);
}

if (import.meta.main) main();
