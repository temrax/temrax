// The test projects that `temrax init` passes over: a project of its own in `test` or `tests`, such
// as browser tests with their own `package.json`. The same place can hold a fixture, so setup names
// it and leaves the choice to the caller.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestCommandConfig } from '@temrax/schema/config';
import { recognizedCommands } from './commands/setup.ts';
import { CliRefusal } from './outcome.ts';
import { findProjects, projectsInTests, type FoundProject } from './presets/index.ts';

export interface PassedOver {
  readonly technology: string;
  readonly folder: string;
  /** The options that name its test command. */
  readonly example: string;
}

type Commands = readonly TestCommandConfig[];

/** The commands of the preset, none without a test, or its text why it cannot run the tests. */
function answerOf(root: string, paths: readonly string[], project: FoundProject) {
  try {
    return recognizedCommands(root, paths, null, [project]).setup?.commands ?? [];
  } catch (error) {
    if (!(error instanceof CliRefusal)) throw error;
    return error.code === 'stack_unsupported' ? error.message : [];
  }
}

function optionsOf({ tool, args = [], format, reports }: TestCommandConfig): string {
  const words = [tool, ...args].map((word) => (/\s/u.test(word) ? `'${word}'` : word));
  return [
    `--test-command "${words.join(' ')}"`,
    ...(format === 'junit-xml' ? [] : [`--test-format ${format}`]),
    `--test-reports ${reports === 'stdout' ? reports : `"${reports[0]!.files}"`}`,
  ].join(' ');
}

// A preset without a command for the project gives an example to complete in its text.
const exampleIn = (text: string) =>
  /--test-command "[^"]+"(?: --test-[a-z]+ (?:"[^"]+"|[a-z-]+))*/u.exec(text)?.[0] ??
  '--test-command "..." --test-reports "..."';

/** Whether a package brings scripts or tools. One that only sets the module type does not. */
function hasOwnTools(root: string, folder: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(join(root, folder, 'package.json'), 'utf8'));
    return ['scripts', 'dependencies', 'devDependencies'].some((name) => name in manifest);
  } catch {
    return true;
  }
}

const runnerOf = ({ tool, args = [] }: TestCommandConfig) =>
  tool === 'npx' ? args.find((word) => !word.startsWith('-')) : tool;

/** Whether `outer` starts the same runner in the same way or for this folder. */
const runs = (outer: Commands, inner: TestCommandConfig, folder: string) =>
  outer.some(
    (command) =>
      runnerOf(command) === runnerOf(inner) &&
      (command.args?.join('\n') === inner.args?.join('\n') ||
        command.args?.some(
          (word) =>
            word === folder || word.startsWith(`${folder}/`) || word.includes(`=${folder}/`),
        )),
  );

/**
 * The passed-over projects that have tests. A project inside another one of the same technology
 * belongs to that one. A JavaScript package often has a runner of its own, so it belongs to an outer
 * package only when it brings no tools or when that one runs its tests.
 */
export function passedOverProjects(root: string, paths: readonly string[]): PassedOver[] {
  const known = [...findProjects(paths)];
  const passedOver: PassedOver[] = [];
  for (const project of projectsInTests(paths)) {
    const { preset, folder } = project;
    const around = known.filter(
      (other) =>
        other.preset === preset && (other.folder === '.' || folder.startsWith(`${other.folder}/`)),
    );
    if (around.length > 0 && (preset.title !== 'JavaScript' || !hasOwnTools(root, folder)))
      continue;
    const answer = answerOf(root, paths, project);
    if (answer.length === 0) continue;
    if (typeof answer !== 'string') {
      const outer = around
        .map((other) => answerOf(root, paths, other))
        .flatMap((other) => (typeof other === 'string' ? [] : other));
      if (answer.every((command) => runs(outer, command, folder))) continue;
    }
    known.push(project);
    const example = typeof answer === 'string' ? exampleIn(answer) : optionsOf(answer[0]!);
    passedOver.push({
      technology: preset.title,
      folder,
      example: `${example} --test-folder "${folder}"`,
    });
  }
  return passedOver;
}
