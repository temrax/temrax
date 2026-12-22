import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, delimiter, dirname, isAbsolute } from 'node:path';
import { resolveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import type { Host } from './host.ts';
import { hostPath, parseOptions, type ParsedOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import { checkLauncher } from './doctor.ts';
import { checkDefaultBranch, project, installedProgram } from './deliver.ts';
import { procedure, previousProcedures } from './procedure.ts';
import { withDenied } from './claude-settings.ts';
import { skillFiles } from './skills.ts';
import { setupHint } from './setup-hint.ts';
import { gitExecutable } from './settings.ts';
import { passedOverProjects } from './passed-over.ts';
import { sha256 } from './qa-order.ts';
import { unignoredReports } from './report-advice.ts';
import {
  checkCommands,
  checkCommitted,
  COMMAND_OPTIONS,
  lonelyScripts,
  namedCommands,
  noProject,
  ownCommands,
  projectFiles,
  recognizedCommands,
  reportsInCheckout,
  type CommandSetup,
} from './commands/setup.ts';
import { COMMAND_STACK, commandsOf } from './commands/settings.ts';
import { findProjects, notingNotRun, type TestsNotRun } from './presets/index.ts';
import { javascriptExternalNote } from './presets/javascript.ts';
import { nextestProfiles } from './presets/rust.ts';

const configuration = {
  schemaVersion: 7,
  operation: { mode: 'single-user' },
  evidence: { verify: { effectLevel: 'required' } },
  mergeGovernance: { gate: { effectLevel: 'required' } },
};

const deny = [
  'Read(./.env*)',
  'Read(**/.env*)',
  'Read(**/*.pem)',
  'Read(**/*.key)',
  'Read(**/*.p12)',
  'Read(**/*.pfx)',
  'Read(**/id_rsa*)',
  'Read(**/id_ecdsa*)',
  'Read(**/id_ed25519*)',
  'Read(**/auth.json)',
  'Read(./.local/**)',
  'Read(**/.local/**)',
];

const start = '<!-- temrax:start -->';
const end = '<!-- temrax:end -->';
const block = [start, '', procedure, end].join('\n');
const layouts = (texts: readonly string[]) =>
  texts.flatMap((text) => [[start, text, end].join('\n'), [start, '', text, end].join('\n')]);
const earlier = layouts(previousProcedures);
const known = [...layouts([procedure]), ...earlier];
const lines = (text: string) => text.replaceAll('\r\n', '\n');
const previousShip = new Map([
  [
    '.claude/skills/temrax-ship/SKILL.md',
    'a06783f6e46fc34065a8130ca7d0ec4145c5ca7a896215fa6a085dc4b158b782',
  ],
  [
    '.agents/skills/temrax-ship/SKILL.md',
    '8fb2b7e13c82619874a7833d2b5c637dacfaf45cea48fbb5983202b6e12a0c56',
  ],
]);
const holds = (text: string, blocks: readonly string[]) =>
  blocks.some((layout) => ('\n' + lines(text) + '\n').includes('\n' + layout + '\n'));
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';

function conflict(name: string): never {
  throw new CliRefusal(
    'init_conflict',
    `cannot install without changing existing content in ${name}`,
  );
}

export function procedureState(previous: string) {
  if (!previous.includes(start) && !previous.includes(end)) return 'missing';
  if (
    previous.split(start).length !== 2 ||
    previous.split(end).length !== 2 ||
    !holds(previous, known)
  )
    return 'changed';
  return 'current';
}

// Only append to project instructions. A partial or edited block needs a human decision.
function addition(name: string, previous: string | undefined, content: string) {
  if (previous === undefined) return content + '\n';
  if (content === block) {
    const state = procedureState(previous);
    if (state === 'changed') conflict(name);
    if (state === 'current') return '';
  } else if (/^@(?:\.\/)?AGENTS\.md$/mu.test(previous)) return '';
  return (previous.length === 0 ? '' : previous.endsWith('\n') ? '\n' : '\n\n') + content + '\n';
}

function prepare(root: string, name: string, content: string, append = false) {
  // A link or a file in place of a folder would lead the new file somewhere else.
  for (let at = name.indexOf('/'); at > 0; at = name.indexOf('/', at + 1)) {
    const folder = lstatSync(join(root, name.slice(0, at)), { throwIfNoEntry: false });
    if (!folder) break;
    if (!folder.isDirectory()) conflict(name.slice(0, at));
  }
  const file = join(root, name);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) conflict(name);
  const previous = stat ? readFileSync(file, 'utf8') : undefined;
  // Git can check the same file out with other line ends.
  if (
    !append &&
    previous !== undefined &&
    lines(previous) !== lines(content) &&
    previousShip.get(name) !== sha256(lines(previous))
  )
    conflict(name);
  const write = append ? addition(name, previous, content) : previous === undefined ? content : '';
  return { name, file, previous, stat, write, whole: false };
}

const CLAUDE_SETTINGS = '.claude/settings.json';

/** The settings with our restrictions, or `null` when somebody has to add them by hand. */
function prepareSettings(root: string) {
  const stat = lstatSync(join(root, CLAUDE_SETTINGS), { throwIfNoEntry: false });
  if (!stat) return prepare(root, CLAUDE_SETTINGS, json({ permissions: { deny } }));
  if (!stat.isFile() || stat.nlink !== 1) return null;
  const file = join(root, CLAUDE_SETTINGS);
  const bytes = readFileSync(file);
  const previous = bytes.toString('utf8');
  const text = Buffer.from(previous).equals(bytes) ? withDenied(previous, deny) : null;
  if (text === null) return null;
  const write = text === previous ? '' : text;
  return { name: CLAUDE_SETTINGS, file, previous, stat, write, whole: true };
}

/**
 * The file behind `AGENTS.md` or `CLAUDE.md`. Many projects keep one text for all clients and make
 * the other name a link to it. Git writes such a link as a file with the target's name on Windows.
 */
export function instructionFile(
  platform: NodeJS.Platform,
  root: string,
  name: 'AGENTS.md' | 'CLAUDE.md',
) {
  const other = name === 'AGENTS.md' ? 'CLAUDE.md' : 'AGENTS.md';
  const stat = lstatSync(join(root, name), { throwIfNoEntry: false });
  const target = stat?.isSymbolicLink()
    ? readlinkSync(join(root, name))
    : stat?.isFile() && stat.size < 20 && platform === 'win32'
      ? readFileSync(join(root, name), 'utf8')
      : null;
  const linked = target?.replace(/^\.[\\/]/u, '') === other;
  return linked && lstatSync(join(root, other), { throwIfNoEntry: false })?.isFile() ? other : name;
}

export function onPath(host: Host, name: string) {
  const dirs = (host.environment.PATH ?? '')
    .split(delimiter)
    .filter((p) => isAbsolute(p) && !/(?:^|[\\/])node_modules(?:[\\/]|$)/iu.test(p));
  const names = host.platform === 'win32' ? [name + '.exe', name + '.cmd'] : [name];
  return Boolean(installedProgram(dirs.flatMap((dir) => names.map((file) => join(dir, file)))));
}

function stackOf(root: string) {
  const has = (file: string) => lstatSync(join(root, file), { throwIfNoEntry: false })?.isFile();
  const node = has('package.json');
  const python = has('pyproject.toml') || has('pytest.ini') || has('requirements.txt');
  return node && python ? 'mixed' : python ? 'python' : node ? 'node' : 'unknown';
}

const notRunText = ({ technology, folder, file, reason }: TestsNotRun) =>
  `${technology} tests in "${folder}" do not run: "${file}" ${reason}.`;

/** The commands of the presets, and the tests they see but do not start. */
function recognized(root: string, paths: readonly string[], adapter: 'node' | 'python' | null) {
  const notRun: TestsNotRun[] = [];
  try {
    const projects = notingNotRun(findProjects(paths), notRun);
    return { ...recognizedCommands(root, paths, adapter, projects), notRun };
  } catch (error) {
    // Without any other test the reason is what helps.
    if (!(error instanceof CliRefusal) || error.code !== 'stack_unknown' || notRun.length === 0)
      throw error;
    throw new CliRefusal(error.code, [error.message, ...notRun.map(notRunText)].join(' '));
  }
}

/**
 * What setup writes as the configuration. A project with only Node or only Python keeps its own
 * adapter. Every other project gets test commands: the ones it already has, the ones the caller
 * names or the ones of the presets.
 */
async function stackSettings(host: Host, root: string, options: ParsedOptions) {
  const own = stackOf(root);
  const adapter = own === 'node' || own === 'python' ? own : null;
  const files = await projectFiles(host, root);
  const { committed, paths } = files;
  const withStack = (stack: object) => ({
    ...configuration,
    evidence: { ...configuration.evidence, stack },
  });
  const standard = {
    stack: own,
    settings: json(own === 'python' ? withStack({ adapter: 'python' }) : configuration),
    commands: [],
    notCovered: [],
    passedOver: [],
    presetNotes: [] as readonly string[],
    paths,
  };
  const withCommands = (
    { commands, environment, withoutTests = [] }: CommandSetup,
    presetNotes: readonly string[] = [],
  ) => {
    checkCommitted(commands, committed);
    const stack = {
      adapter: COMMAND_STACK,
      commands,
      ...(environment.length > 0 ? { environment } : {}),
    };
    const settings = json({ ...withStack(stack), schemaVersion: 10 });
    checkCommands(settings);
    return {
      ...standard,
      stack: COMMAND_STACK,
      settings,
      commands,
      notCovered: withoutTests,
      presetNotes,
    };
  };

  const named = namedCommands(options, files);
  if (named) return withCommands(named);
  const kept = ownCommands(root);
  if (kept) return { ...standard, stack: COMMAND_STACK, settings: kept };
  const { setup, notCovered, notes: presetNotes, notRun } = recognized(root, paths, adapter);
  const file = join(root, 'temrax.config.json');
  const isSetUp =
    adapter !== null &&
    lstatSync(file, { throwIfNoEntry: false })?.isFile() &&
    readFileSync(file, 'utf8') === standard.settings;
  const passedOver = passedOverProjects(root, paths);
  if (setup && !isSetUp) {
    const readFile = (relative: string) => {
      const full = join(root, relative);
      return lstatSync(full, { throwIfNoEntry: false })?.isFile()
        ? readFileSync(full, 'utf8')
        : null;
    };
    return {
      ...withCommands(setup, presetNotes),
      profiles: nextestProfiles(setup.commands, paths),
      externalNote: javascriptExternalNote(setup.commands, paths, readFile),
      notRun,
      passedOver,
    };
  }
  if (committed && own === 'unknown') throw noProject();
  return { ...standard, notCovered, notRun, passedOver, presetNotes };
}

export async function init(argv: readonly string[], host: Host) {
  const options = parseOptions(argv, { '--repository': 'value', ...COMMAND_OPTIONS });
  const arg = options.value('--repository');
  const root = arg === undefined ? process.cwd() : hostPath(host, arg, '--repository');
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) conflict('repository');
  const selected = await stackSettings(host, root, options);
  const { stack, settings, commands, notCovered, presetNotes, paths } = selected;
  const profiles = 'profiles' in selected ? selected.profiles : [];
  const externalNote = 'externalNote' in selected ? selected.externalNote : null;
  const notRun = 'notRun' in selected ? selected.notRun : [];
  const passedOver = selected.passedOver.slice(0, 5);
  const morePassedOver = selected.passedOver.length - passedOver.length;
  const clients = ['claude', 'codex', 'agy'].filter((name) => onPath(host, name));
  if (arg === undefined) {
    if (stack === 'unknown') throw noProject();
    const checkout = await project(host, root);
    await checkDefaultBranch(host, checkout);
    if (!(await checkLauncher(host)))
      throw new CliRefusal('launcher_failed', 'Run temrax doctor to diagnose host supervision.');
  }

  // Check all destinations before the first write. No existing file is ever truncated.
  const agents = prepare(root, instructionFile(host.platform, root, 'AGENTS.md'), block, true);
  const claude = instructionFile(host.platform, root, 'CLAUDE.md');
  const restrictions = prepareSettings(root);
  const prepared = [
    prepare(root, 'temrax.config.json', settings),
    agents,
    // One text for all clients needs no import.
    ...(claude === agents.name ? [] : [prepare(root, claude, '@AGENTS.md', true)]),
    ...(restrictions ? [restrictions] : []),
    ...skillFiles.map(({ name, text }) => prepare(root, name, text)),
    ...profiles.map(({ name, text }) => prepare(root, name, text)),
  ];
  const changes = prepared.filter((change) => change.write);
  const outdated = holds(agents.previous ?? '', earlier);
  const older = prepared
    .filter(
      (f) => f.previous !== undefined && previousShip.get(f.name) === sha256(lines(f.previous)),
    )
    .map((f) => f.name);
  for (const { file, name, write, previous, stat, whole } of changes) {
    if (previous === undefined) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, write, { flag: 'wx' });
      continue;
    }
    if (whole) {
      const draft = `${file}.${randomUUID()}.tmp`;
      try {
        writeFileSync(draft, write, { flag: 'wx', mode: stat!.mode & 0o777 });
        const current = lstatSync(file);
        if (current.ino !== stat!.ino || readFileSync(file, 'utf8') !== previous) conflict(name);
        renameSync(draft, file);
      } finally {
        rmSync(draft, { force: true });
      }
      continue;
    }
    const fd = openSync(file, constants.O_RDWR | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0));
    try {
      const current = fstatSync(fd);
      if (
        !stat ||
        current.dev !== stat.dev ||
        current.ino !== stat.ino ||
        current.nlink !== 1 ||
        readFileSync(fd, 'utf8') !== previous
      )
        conflict(name);
      writeFileSync(fd, write);
    } finally {
      closeSync(fd);
    }
  }
  const extended = changes.filter(({ previous }) => previous !== undefined).map((c) => c.name);
  const scripts = lonelyScripts(commands);
  // Commands that are there already stay out of the answer, but their programs count.
  const planned = commandsOf(evidenceSettings(resolveConfig({ project: settings })).stack);
  const hint = setupHint(host, root, stack, planned);
  host.write(
    JSON.stringify({
      command: 'init',
      exit: EXIT.passed,
      stack,
      ...(commands.length > 0 ? { commands } : {}),
      ...(notCovered.length > 0 ? { notCovered } : {}),
      ...(notRun.length > 0 ? { notRun } : {}),
      ...(passedOver.length > 0 ? { passedOver } : {}),
      ...(morePassedOver > 0 ? { morePassedOver } : {}),
      ...(scripts.length > 0 ? { scriptOnly: scripts } : {}),
      ...(hint === null ? {} : { hint }),
      clients,
      hostChecked: arg === undefined,
      changed: changes.map((c) => c.name),
      ...(extended.length > 0 ? { extended } : {}),
      ...(restrictions ? {} : { addByHand: { file: CLAUDE_SETTINGS, permissions: { deny } } }),
      ...(outdated || older.length
        ? { outdated: [...(outdated ? [agents.name] : []), ...older] }
        : {}),
    }),
  );
  // Keep stdout as a single JSON result, including when piped to another tool.
  const repository = lstatSync(join(root, '.git'), { throwIfNoEntry: false })
    ? { repository: root, git: gitExecutable(host, parseOptions([], {})) }
    : null;
  const reports =
    changes.length > 0 && reportsInCheckout(commands).length > 0
      ? await unignoredReports(repository, commands, paths)
      : [];
  const notes = [
    ...(older.length
      ? ['An earlier SHIP instruction was preserved. Review it before replacing it.']
      : []),
    ...(hint === null ? [] : [`Temrax cannot verify this project yet. ${hint}`]),
    ...presetNotes,
    ...(stack === COMMAND_STACK
      ? notCovered.map(({ technology, folder }) => `${technology} in "${folder}" has no tests.`)
      : notCovered.length > 0
        ? [
            `Temrax does not test ${notCovered.map((other) => `${other.technology} in "${other.folder}"`).join(', ')}. To cover all, delete temrax.config.json and run temrax init again with every test command of the project in --test-command and --test-reports.`,
          ]
        : []),
    ...notRun.map(notRunText),
    ...(passedOver.length > 0
      ? [
          `Setup gives no test command to a project of its own in a test folder: ${passedOver.map((other) => `${other.technology} in "${other.folder}"`).join(', ')}${morePassedOver > 0 ? ` and ${morePassedOver} more` : ''}. If no other command runs its tests, delete temrax.config.json and run temrax init again with every test command of the project, for example ${passedOver[0]!.example}`,
        ]
      : []),
    ...(externalNote ? [externalNote] : []),
    ...(scripts.length > 0
      ? [
          `Only a change to ${scripts.join(', ')} itself needs its own pull request. If the script loads further files, add them under "wrapper" in temrax.config.json.`,
        ]
      : []),
    ...(reports.length > 0
      ? [
          `Git does not ignore the test reports yet: ${reports.join(', ')}. Add them to .gitignore. Temrax refuses a checkout with files that are neither committed nor ignored.`,
        ]
      : []),
    ...(extended.length > 0
      ? [`Temrax added its part to ${extended.join(', ')}. Everything else in there stays.`]
      : []),
    ...(restrictions
      ? []
      : [
          `Temrax left ${CLAUDE_SETTINGS} as it is, because it cannot read a list in permissions.deny there. Add these entries to that list: ${deny.map((entry) => JSON.stringify(entry)).join(', ')}.`,
        ]),
    ...(outdated
      ? [
          `The Temrax section in ${agents.name} is from an earlier version. To renew it, delete it from ${start} to ${end} and run temrax init again.`,
        ]
      : []),
    ...(changes.length > 0
      ? [
          `After each delivery Temrax records its cost and time on this computer in the background. To switch that off, set ${JSON.parse(settings).schemaVersion < 10 ? '"schemaVersion" to 10 and ' : ''}"observation" to { "collectAfterDelivery": false } in temrax.config.json.`,
        ]
      : []),
    changes.length
      ? 'Next, review the setup files with your client before committing them.'
      : 'Next, open the project in your client and ask it to deliver a change.',
  ];
  host.terminal?.()?.show(notes.join('\n'));
  return EXIT.passed;
}
