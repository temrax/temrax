// Read the Linux parts from the contract and check the separate Windows partition.
import { globSync } from 'node:fs';
import { readPlanOutput, type Contract } from './gate.ts';
import { partitionProblem } from './test-parts.ts';

/** The files of one job, after checking the whole plan against this checkout. */
export function linuxFiles(
  contract: Contract,
  part: number,
  checkout: readonly string[],
): readonly string[] {
  const problem = partitionProblem('linux', contract.linuxParts, checkout, contract.event);
  if (problem !== undefined) throw new Error(`the Linux parts are not a partition: ${problem}`);
  const own = contract.linuxParts?.[part - 1];
  if (own === undefined) throw new Error(`there is no part ${part}`);
  return own;
}

function main(): void {
  const [part, ...patterns] = process.argv.slice(2);
  const contract = readPlanOutput(process.env.TEST_PLAN ?? '', process.env.WINDOWS_PARTS);
  if (typeof contract === 'string') throw new Error(contract);
  const checkout = globSync(patterns).map((file) => file.replaceAll('\\', '/'));
  process.stdout.write(`${linuxFiles(contract, Number(part), checkout).join('\n')}\n`);
}

if (import.meta.main) main();
