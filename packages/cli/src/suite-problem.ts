// Why the adapter of a language finds no tests to plan, for the user: the protocol answers only
// `unavailable`. It reads the files as the adapter reads them and decides nothing.
import { cures } from './cures.ts';
import { languageRunners, type LanguageStack } from './stacks.ts';

export interface SuiteProblem {
  /** The runners that cannot read the project; none when all of them read it and found no test. */
  readonly runners: readonly { readonly runner: string; readonly reason: string | null }[];
  readonly hint: string;
}

/** `null` when the runners read the project and found a test. */
export function suiteProblem(adapter: LanguageStack, root: string): SuiteProblem | null {
  const found = languageRunners(adapter, root).map((runner) => ({
    runner: runner.runner,
    tests: runner.tests(),
  }));
  const runners = found.flatMap(({ runner, tests }) =>
    tests.outcome === 'found' ? [] : [{ runner, reason: tests.reason ?? null }],
  );
  if (runners.length > 0) {
    const script = runners.some(({ reason }) => reason === 'script_unread');
    return { runners, hint: script ? cures.scriptUnread : cures.testsUnread };
  }
  if (found.some(({ tests }) => tests.outcome === 'found' && tests.files.length > 0)) return null;
  return { runners, hint: adapter === 'node' ? cures.noNodeTest : cures.noPythonTest };
}
