// The test projects that `temrax init` passes over: a project of its own in `test` or `tests`, such
// as browser tests with their own `package.json`. The same place can hold a fixture, so setup names
// it and leaves the choice to the caller.
import { recognizedCommands } from './commands/setup.ts';
import { CliRefusal } from './outcome.ts';
import { findProjects, projectsInTests, type FoundProject } from './presets/index.ts';

export interface PassedOver {
  readonly technology: string;
  readonly folder: string;
  /** The options that name its test command. */
  readonly example: string;
}

/** The options for the project's first command, or `null` when its preset finds no tests in it. */
function exampleOf(root: string, paths: readonly string[], project: FoundProject): string | null {
  let options: string | undefined;
  try {
    const command = recognizedCommands(root, paths, null, [project]).setup?.commands[0];
    if (command === undefined) return null;
    const words = [command.tool, ...(command.args ?? [])].map((word) =>
      /\s/u.test(word) ? `'${word}'` : word,
    );
    const { format, reports } = command;
    options = [
      `--test-command "${words.join(' ')}"`,
      ...(format === 'junit-xml' ? [] : [`--test-format ${format}`]),
      `--test-reports ${reports === 'stdout' ? reports : `"${reports[0]!.files}"`}`,
    ].join(' ');
  } catch (error) {
    if (!(error instanceof CliRefusal)) throw error;
    // Without a preset that can run them, the refusal holds an example to complete.
    if (error.code !== 'stack_unsupported') return null;
    options = /--test-command "[^"]+"(?: --test-[a-z]+ (?:"[^"]+"|[a-z-]+))*/u.exec(
      error.message,
    )?.[0];
  }
  return `${options ?? '--test-command "..." --test-reports "..."'} --test-folder "${project.folder}"`;
}

/**
 * The passed-over projects that have tests. A project inside another one of the same technology
 * belongs to that one. A JavaScript package often has a runner of its own, so it belongs to an outer
 * package only when that one has the same command or names the folder.
 */
export function passedOverProjects(root: string, paths: readonly string[]): PassedOver[] {
  const outer = [...findProjects(paths)];
  const passedOver: PassedOver[] = [];
  for (const project of projectsInTests(paths)) {
    const { preset, folder } = project;
    const around = outer.filter(
      (other) =>
        other.preset === preset && (other.folder === '.' || folder.startsWith(`${other.folder}/`)),
    );
    if (around.length > 0 && preset.title !== 'JavaScript') continue;
    const example = exampleOf(root, paths, project);
    if (example === null) continue;
    const command = (text: string | null) => text?.replace(/ --test-folder .*$/u, '') ?? '';
    const others = around.map((other) => command(exampleOf(root, paths, other)));
    if (others.some((other) => other === command(example) || other.includes(folder))) continue;
    outer.push(project);
    passedOver.push({ technology: preset.title, folder, example });
  }
  return passedOver;
}
