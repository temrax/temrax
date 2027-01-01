// Why the adapter of a language finds no tests to plan, for the user: the protocol answers only
// `unavailable`. It reads the files as the adapter reads them and decides nothing.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkSteps, projectLockfile, projectWorkspaces, type CheckKind } from '@temrax/stack-node';
import { cures } from './cures.ts';
import { readManifest, scriptsOf } from './presets/javascript-project.ts';
import { NODE_BUILD_ADVICE } from './presets/javascript-advice.ts';
import { hasStepsBesideNodeTest } from './presets/javascript-scripts.ts';
import { languageRunners, type LanguageStack } from './stacks.ts';

export interface SuiteProblem {
  /** The runners that cannot read the project; none when all of them read it and found no test. */
  readonly runners: readonly { readonly runner: string; readonly reason: string | null }[];
  readonly hint: string;
}

// Another step inside "test" makes it unreadable. A pretest build can leave the glob with no matches.
function nodeSetupHint(root: string, fallback: string): string {
  const scripts = (folder: string) =>
    scriptsOf(
      readManifest((path) => readFileSync(join(root, folder, path), 'utf8'), 'package.json'),
    );
  const workspaces = projectWorkspaces(root);
  const members = workspaces.outcome === 'found' ? workspaces.folders : [];
  return hasStepsBesideNodeTest(scripts('.'), members.map(scripts))
    ? `Temrax reads only a plain "node --test" script, without a build or another step. ${NODE_BUILD_ADVICE}`
    : fallback;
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
    if (runners.some(({ reason }) => reason === 'script_unread'))
      return { runners, hint: nodeSetupHint(root, cures.scriptUnread) };
    const missing = runners.filter(({ reason }) => reason === 'launcher_missing');
    const unread = () =>
      adapter === 'node' ? nodeSetupHint(root, cures.testsUnread) : cures.testsUnread;
    const hint =
      missing.length > 0 ? cures.notFound(missing.map(({ runner }) => runner)) : unread();
    return { runners, hint };
  }
  if (found.some(({ tests }) => tests.outcome === 'found' && tests.files.length > 0)) return null;
  return {
    runners,
    hint: adapter === 'node' ? nodeSetupHint(root, cures.noNodeTest) : cures.noPythonTest,
  };
}

/** Why the Node adapter cannot name the type check and the other checks, with the cure. */
export function checkProblem(root: string, required: readonly CheckKind[]) {
  const answer = checkSteps({ root, required, workspaces: projectWorkspaces(root) });
  if (answer.outcome !== 'refused') return null;
  const { reason, target } = answer;
  if (reason === 'launcher_unknown') {
    const lock = projectLockfile(root);
    if (lock.outcome === 'unknown' && lock.gap === 'mixed_lockfiles') {
      const files =
        lock.file === 'npm-shrinkwrap.json'
          ? 'package-lock.json and npm-shrinkwrap.json'
          : 'package-lock.json and pnpm-lock.yaml or pnpm-workspace.yaml';
      return {
        checks: { reason, target },
        hint: `Node verification cannot choose between ${files} (launcher_unknown). Remove the obsolete package manager files, commit the change and run temrax init again.`,
      };
    }
  }
  return { checks: { reason, target }, hint: cures.checksUnread(reason, target) };
}
