// What a user does next when Temrax stops: one sentence for each stop a new project meets first.
// `temrax init`, `temrax verify` and `temrax deliver` say the same (`docs/design/verify-command.md`,
// "What a stopped run says"). A sentence decides nothing.
import type { CommandAnswer } from './commands/answer.ts';

const AGAIN = 'repair the cause, commit and run Temrax again.';

export const cures = {
  scriptUnread:
    'Temrax cannot read the "test" script in package.json: use "node --test" without options, "vitest run" or "playwright test", or name your own test command in temrax.config.json.',
  testsUnread:
    'Temrax cannot read which tests this project has: check the project file and the configuration of its test tool, or name your own test command in temrax.config.json.',
  noNodeTest:
    'Temrax found no test: add a test file and run it with "node --test" without options, "vitest run" or "playwright test" as the "test" script in package.json.',
  noPythonTest:
    'Temrax found no test: add a test file that pytest finds, such as tests/test_example.py.',
  notInstalled: (tools: readonly string[]) =>
    `The test tool ${tools.join(', ')} is not installed in this checkout: install the locked dependencies of the project, such as with "npm ci".`,
  notOnPath: (tool: string) => `Install "${tool}" and make sure that PATH names its folder.`,
  notListed:
    'Temrax could not list the tests: install the dependencies of the project, then run its test command in this checkout to see the error.',
  noReport:
    'A test command gave no usable report: read "problems", then correct the command or its "reports" in temrax.config.json.',
  noResult:
    'The run gave no test result: make sure that at least one test runs and is not skipped.',
  redTest: `A test failed: read the file this answer names, ${AGAIN}`,
  redCommand: `A test command failed and reported no failed test: read the end of the file under "output", ${AGAIN}`,
} as const;

/** The sentence for a run that ended without a green result, or `null` when there is none. */
export function runCure(
  reason: string | null,
  uninstalled: readonly string[],
  commands: readonly CommandAnswer[] | undefined,
): string | null {
  switch (reason) {
    case 'inventory_missing':
    case 'runner_unqualified':
      if (uninstalled.length > 0) return cures.notInstalled(uninstalled);
      return reason === 'inventory_missing' ? cures.notListed : null;
    case 'no_results':
      return commands === undefined ? cures.noResult : cures.noReport;
    case 'red_evidence':
      return commands === undefined || commands.some(({ failed }) => failed.length > 0)
        ? cures.redTest
        : cures.redCommand;
    default:
      return null;
  }
}
