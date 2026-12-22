// The test projects that `temrax init` passes over: a project of its own in `test` or `tests`, such
// as browser tests with their own `package.json`. The same place can hold a fixture, so setup names
// it and leaves the choice to the caller.
import { posix } from 'node:path';
import type { TestCommandConfig } from '@temrax/schema/config';
import { below } from './commands/patterns.ts';
import { reader, recognizedCommands } from './commands/setup.ts';
import { CliRefusal } from './outcome.ts';
import { findProjects, projectsInTests, type FoundProject } from './presets/index.ts';
import {
  dependenciesOf,
  readManifest,
  scriptsOf,
  splitFlag,
  workspaceFolders,
} from './presets/javascript-project.ts';
import { inspectScriptLink, splitAndChain } from './presets/javascript-scripts.ts';

export interface PassedOver {
  readonly technology: string;
  readonly folder: string;
  /** The options that name its test command. */
  readonly example: string;
}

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

// The text of the JavaScript preset always shows Jest.
const playwrightExample =
  '--test-command "npx --no-install playwright test --reporter=junit --retries=0 --forbid-only --update-snapshots=none --output={reports}/playwright" --test-reports stdout';

const manifestOf = (root: string, folder: string) =>
  readManifest(reader(root, folder), 'package.json');

/** Whether a package brings scripts or tools. One that only sets the module type does not. */
function hasOwnTools(root: string, folder: string): boolean {
  const manifest = manifestOf(root, folder);
  return (
    manifest === null ||
    ['scripts', 'dependencies', 'devDependencies'].some((name) => name in manifest)
  );
}

function usesPlaywright(root: string, folder: string): boolean {
  const tools = dependenciesOf(manifestOf(root, folder));
  return tools.has('@playwright/test') && !tools.has('jest');
}

const quoted = (word: string) => (/^[\w@%+=:,./{}*-]+$/u.test(word) ? word : `'${word}'`);

interface Started {
  readonly runner: string;
  readonly words: readonly string[];
}

/** The test tools that the commands start, with their words. A script stands for its own text. */
function startedBy(
  commands: readonly TestCommandConfig[],
  scripts: Readonly<Record<string, string>>,
): readonly Started[] {
  return commands.flatMap(({ tool, args = [] }) => {
    const [verb, key = ''] = args[0] === '--silent' ? args.slice(1) : args;
    const isScript = /^(?:npm|pnpm|yarn|bun)$/u.test(tool) && verb === 'run';
    const text = (isScript && scripts[key]) || [tool, ...args].map(quoted).join(' ');
    return (splitAndChain(text) ?? []).flatMap((link) => {
      const started = inspectScriptLink(link);
      if (started.kind !== 'runner') return [];
      return [{ runner: started.runner, words: [...started.args, ...args] }];
    });
  });
}

interface OuterPackage {
  readonly folder: string;
  readonly members: readonly string[];
  readonly started: readonly Started[];
}

function outerPackage(root: string, paths: readonly string[], project: FoundProject): OuterPackage {
  const { folder } = project;
  const manifest = manifestOf(root, folder);
  const answer = answerOf(root, paths, project);
  return {
    folder,
    members: workspaceFolders(below(folder, paths), reader(root, folder), manifest),
    started: typeof answer === 'string' ? [] : startedBy(answer, scriptsOf(manifest)),
  };
}

/** Whether the words name the folder or a file in it, and not to leave it out. */
function names(words: readonly string[], folder: string): boolean {
  let leavesOut = false;
  return words.some((word) => {
    const [flag, value] = word.startsWith('-') ? splitFlag(word) : [null, word];
    if (flag !== null) leavesOut = /exclude|ignore|skip/iu.test(flag);
    const path = value?.replace(/^\.\//u, '');
    return !leavesOut && (path === folder || path?.startsWith(`${folder}/`));
  });
}

/**
 * Whether the setup of an outer package takes care of the package in `folder`: as a member of its
 * workspace, or because its commands start the same test tool and name the folder.
 */
function caresFor(outer: OuterPackage, folder: string, own: readonly Started[]): boolean {
  const inner = posix.relative(outer.folder, folder);
  return (
    outer.members.includes(inner) ||
    (own.length > 0 &&
      own.every(({ runner }) =>
        outer.started.some((other) => other.runner === runner && names(other.words, inner)),
      ))
  );
}

/**
 * The passed-over projects that have tests. A project inside another one of the same technology
 * belongs to that one. A JavaScript package often has a runner of its own, so it belongs to an outer
 * package only when it brings no tools or when the setup of that one takes care of it.
 */
export function passedOverProjects(root: string, paths: readonly string[]): PassedOver[] {
  const known = [...findProjects(paths)];
  const outerPackages = new Map<FoundProject, OuterPackage>();
  const outerOf = (project: FoundProject) => {
    const outer = outerPackages.get(project) ?? outerPackage(root, paths, project);
    outerPackages.set(project, outer);
    return outer;
  };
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
    const commands = typeof answer === 'string' ? [] : answer;
    const started = startedBy(commands, scriptsOf(manifestOf(root, folder)));
    // A command whose test tool stays unknown is not taken for one that already runs.
    const own = started.length === commands.length ? started : [];
    if (around.some((outer) => caresFor(outerOf(outer), folder, own))) continue;
    known.push(project);
    const example =
      typeof answer !== 'string'
        ? optionsOf(answer[0]!)
        : preset.title === 'JavaScript' && usesPlaywright(root, folder)
          ? playwrightExample
          : exampleIn(answer);
    passedOver.push({
      technology: preset.title,
      folder,
      example: `${example} --test-folder "${folder}"`,
    });
  }
  return passedOver;
}
