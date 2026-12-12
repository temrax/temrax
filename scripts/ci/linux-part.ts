// Read the parts from the contract itself so the gate's NEEDS environment variable
// does not carry a second copy of every Linux path.
import { globSync } from 'node:fs';
import { linuxPartCount, readContract, type Contract } from './gate.ts';
import { partitionProblem } from './test-parts.ts';

/** Arguments for one job, after checking the whole plan against this checkout. */
export function linuxArguments(
  contract: Contract,
  part: number,
  count: number,
  checkout: readonly string[],
): string[] {
  if (
    !contract.jobs['test-part'] ||
    count !== linuxPartCount(contract) ||
    !Number.isSafeInteger(part) ||
    part < 1 ||
    part > count
  )
    throw new Error('the Linux part is outside the planned matrix');

  const present = new Set(checkout);
  const files = contract.linuxTests ?? [...present].sort();
  if (files.length === 0) throw new Error('the Linux suite is empty');
  for (const file of files)
    if (!present.has(file) || /[\r\n]/.test(file))
      throw new Error(`expected a test file on this checkout: ${file}`);

  const parts = contract.linuxParts;
  if (parts === null) return [`--test-shard=${part}/${count}`, ...files];
  const problem = partitionProblem('linux', parts, files);
  if (problem !== undefined) throw new Error(`the Linux parts are not a partition: ${problem}`);
  return [...parts[part - 1]!];
}

function main(): void {
  const [part, count, ...patterns] = process.argv.slice(2);
  const contract = readContract(process.env.TEST_PLAN ?? '');
  if (typeof contract === 'string') throw new Error(contract);
  const args = linuxArguments(contract, Number(part), Number(count), globSync(patterns));
  process.stdout.write(`${args.join('\n')}\n`);
}

if (import.meta.main) main();
