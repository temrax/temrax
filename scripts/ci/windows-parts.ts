// Check the whole partition on this runner before printing the requested part for node --test.
import { globSync } from 'node:fs';
import { runnerSelection } from './windows-queue.ts';
import { partitionProblem } from './test-parts.ts';

function main(): void {
  const [command, number] = process.argv.slice(2);
  const part = Number(number);
  if (command !== 'part' || !Number.isSafeInteger(part) || part < 1)
    throw new Error('usage: node scripts/ci/windows-parts.ts part <n>');
  const parts: unknown = JSON.parse(process.env.WINDOWS_PARTS ?? '');
  const suite = globSync('packages/*/test/**/*.test.ts').map((file) => file.replaceAll('\\', '/'));
  const problem = partitionProblem(
    'windows',
    parts,
    runnerSelection(suite) ?? suite,
    process.env.GITHUB_EVENT_NAME,
  );
  if (problem !== undefined) throw new Error(`the Windows parts are not a partition: ${problem}`);
  const own = (parts as string[][])[part - 1];
  if (own === undefined) throw new Error(`there is no part ${part}`);
  process.stdout.write(`${own.join('\n')}\n`);
}

if (import.meta.main) main();
