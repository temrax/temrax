// Why the adapter of a language finds no tests to plan, for the user: the protocol answers only
// `unavailable`. It reads the files as the adapter reads them and decides nothing.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigRefusal, resolveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import { checkSteps, projectLockfile, projectWorkspaces, type CheckKind } from '@temrax/stack-node';
import { COMMAND_STACK } from './commands/settings.ts';
import { cures } from './cures.ts';
import { isUntouchedDefault } from './default-settings.ts';
import {
  classifyPackageManager,
  pnpmConfigArgsOf,
  readManifest,
  scriptsOf,
} from './presets/javascript-project.ts';
import { nodeBuildLines } from './presets/javascript-advice.ts';
import { languageRunners, type LanguageStack } from './stacks.ts';

export interface SuiteProblem {
  /** The runners that cannot read the project; none when all of them read it and found no test. */
  readonly runners: readonly { readonly runner: string; readonly reason: string | null }[];
  readonly hint: string;
}

const readIn = (root: string) => (path: string) => {
  try {
    return readFileSync(join(root, path), 'utf8');
  } catch {
    return null;
  }
};

/** What the Node adapter checks beside the tests, as commands a script can run. */
function fixedChecks(root: string, required: readonly CheckKind[]) {
  const answer = checkSteps({ root, required, workspaces: projectWorkspaces(root) });
  if (answer.outcome === 'refused') {
    const { reason, target } = answer;
    return { unread: target === null ? reason : `${reason} at "${target}"`, names: [], runs: [] };
  }
  const checks = answer.steps.map(({ class: kind, command: { args } }) => {
    const file = args.at(-1)!;
    if (kind === 'build') return { name: 'build', run: `tsc --noEmitOnError -p ${file}` };
    if (args[0] === '--noEmit') return { name: 'type check', run: `tsc --noEmit -p ${file}` };
    if (args[0] === '--check') return { name: 'format check', run: 'prettier --check .' };
    return { name: 'lint', run: 'eslint --max-warnings 0 .' };
  });
  return {
    unread: null,
    names: checks.map(({ name, run }) => `the ${name} (${run})`),
    runs: checks.map(({ run }) => run),
  };
}

/**
 * Why no command that switches this repository to test commands may be printed, with what to do by
 * hand, or `null`. The command replaces the whole saved setup, so it is safe only when the built-in
 * adapter runs nothing but the tests of `folder`, and setup accepts it only for its own defaults.
 */
export function switchStop(
  root: string,
  folder = '.',
  saved = readIn(root)('temrax.config.json'),
): string | null {
  // Without a setup nothing is checked yet.
  if (saved === null) return null;
  const say = (why: string, hand: string) =>
    `Temrax prints no setup command here, because ${why}. By hand on the default branch, ${hand}`;
  let stack;
  try {
    ({ stack } = evidenceSettings(resolveConfig({ project: saved })));
  } catch (error) {
    if (!(error instanceof ConfigRefusal)) throw error;
    return say('it cannot read temrax.config.json', 'correct that file first.');
  }
  if (stack.adapter === COMMAND_STACK)
    return say(
      'temrax.config.json already names your test commands',
      'see whether one of them runs this build and these tests.',
    );
  const isNode = stack.adapter === 'node';
  const checks = isNode
    ? fixedChecks(root, stack.checks ?? [])
    : { unread: null, names: [], runs: [] };
  if (checks.unread !== null)
    return say(
      `it cannot tell which checks the command would end (${checks.unread})`,
      'correct what is named there first.',
    );
  // The Node adapter also runs the tests of Vitest and Playwright beside "node --test".
  const otherTests =
    isNode && folder === '.'
      ? languageRunners('node', root).flatMap(({ runner, tests }) => {
          if (runner === 'node') return [];
          const found = tests();
          return found.outcome === 'found' && found.files.length === 0
            ? []
            : [`the ${runner} tests`];
        })
      : ['the other tests of this repository'];
  const lost = [...otherTests, ...checks.names];
  if (lost.length === 0 && isUntouchedDefault(saved)) return null;
  return say(
    lost.length > 0
      ? `the command would end what Temrax checks today: ${lost.join(', ')}`
      : 'temrax.config.json has settings of its own, which setup does not replace',
    `add a script that runs ${[...checks.runs, 'any build'].join(', ')} and then "node --test" with --test-reporter=junit and --test-reporter-destination=temrax-report.xml (ignored by Git), and replace "evidence.stack" in temrax.config.json with the "command" adapter that starts this script${otherTests.length > 0 ? ' and the commands of all other tests' : ''} (schemaVersion 10 or later, all other settings unchanged).`,
  );
}

// A build inside "test" makes it unreadable. A pretest build can leave the glob with no matches.
// The default branch still has the old script, so `init` there would not show these lines.
function nodeSetupHint(root: string, fallback: string): string {
  const read = readIn(root);
  const manifest = readManifest(read, 'package.json');
  // The Node adapter reads projects of npm and pnpm only.
  const found = classifyPackageManager(readdirSync(root), read, manifest, []);
  const manager =
    typeof found !== 'string' && found.pm === 'pnpm'
      ? [
          'pnpm',
          ...pnpmConfigArgsOf(
            'pnpm',
            Boolean(found.disablePnpmVersionManage),
            Boolean(found.disablePnpmDepsVerify),
          ),
        ].join(' ')
      : 'npm';
  const lines = nodeBuildLines(scriptsOf(manifest), manager);
  if (lines === null) return fallback;
  const reason = 'Temrax reads no build step before "node --test".';
  const stop = switchStop(root);
  return stop === null
    ? `${reason} ${lines}\nThe default branch decides how a change is tested, so land this setup there first, with "test:temrax" running the tests it has today. Then use the entry above in this branch.`
    : `${reason} ${stop}`;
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
    const hint =
      missing.length > 0 ? cures.notFound(missing.map(({ runner }) => runner)) : cures.testsUnread;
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
