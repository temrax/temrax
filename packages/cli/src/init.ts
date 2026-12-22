import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, delimiter, dirname, isAbsolute } from 'node:path';
import type { Host } from './host.ts';
import { hostPath, parseOptions, type ParsedOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import { checkLauncher } from './doctor.ts';
import { checkDefaultBranch, project, installedProgram } from './deliver.ts';
import { procedure, previousProcedures } from './procedure.ts';
import { skillFiles } from './skills.ts';
import { sha256 } from './qa-order.ts';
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
import { COMMAND_STACK } from './commands/settings.ts';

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
  if (name === 'AGENTS.md') {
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
  return { name, file, previous, stat, write };
}

function onPath(host: Host, name: string) {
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

/**
 * What setup writes as the configuration. A project with only Node or only Python keeps its own
 * adapter. Every other project gets test commands: the ones it already has, the ones the caller
 * names or the ones of the presets.
 */
async function stackSettings(host: Host, root: string, options: ParsedOptions) {
  const own = stackOf(root);
  const adapter = own === 'node' || own === 'python' ? own : null;
  const withStack = (stack: object) => ({
    ...configuration,
    evidence: { ...configuration.evidence, stack },
  });
  const standard = {
    stack: own,
    settings: json(own === 'python' ? withStack({ adapter: 'python' }) : configuration),
    commands: [],
    notCovered: [],
  };
  const files = await projectFiles(host, root);
  const { committed, paths } = files;
  const withCommands = ({ commands, environment }: CommandSetup) => {
    checkCommitted(commands, committed);
    const stack = {
      adapter: COMMAND_STACK,
      commands,
      ...(environment.length > 0 ? { environment } : {}),
    };
    const settings = json({ ...withStack(stack), schemaVersion: 10 });
    checkCommands(settings);
    return { stack: COMMAND_STACK, settings, commands, notCovered: [] };
  };

  const named = namedCommands(options, files);
  if (named) return withCommands(named);
  const kept = ownCommands(root);
  if (kept) return { ...standard, stack: COMMAND_STACK, settings: kept };
  const { setup, notCovered } = recognizedCommands(root, paths, adapter);
  const file = join(root, 'temrax.config.json');
  const isSetUp =
    adapter !== null &&
    lstatSync(file, { throwIfNoEntry: false })?.isFile() &&
    readFileSync(file, 'utf8') === standard.settings;
  if (setup && !isSetUp) return withCommands(setup);
  if (committed && own === 'unknown') throw noProject();
  return { ...standard, notCovered };
}

export async function init(argv: readonly string[], host: Host) {
  const options = parseOptions(argv, { '--repository': 'value', ...COMMAND_OPTIONS });
  const arg = options.value('--repository');
  const root = arg === undefined ? process.cwd() : hostPath(host, arg, '--repository');
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) conflict('repository');
  const { stack, settings, commands, notCovered } = await stackSettings(host, root, options);
  const clients = ['claude', 'codex', 'agy'].filter((name) => onPath(host, name));
  if (arg === undefined) {
    if (stack === 'unknown') throw noProject();
    const checkout = await project(host, root);
    await checkDefaultBranch(host, checkout);
    if (!(await checkLauncher(host)))
      throw new CliRefusal('launcher_failed', 'Run temrax doctor to diagnose host supervision.');
  }

  // Check all destinations before the first write. No existing file is ever truncated.
  const agents = prepare(root, 'AGENTS.md', block, true);
  const prepared = [
    prepare(root, 'temrax.config.json', settings),
    agents,
    prepare(root, 'CLAUDE.md', '@AGENTS.md', true),
    prepare(root, '.claude/settings.json', json({ permissions: { deny } })),
    ...skillFiles.map(({ name, text }) => prepare(root, name, text)),
  ];
  const changes = prepared.filter((change) => change.write);
  const outdated = holds(agents.previous ?? '', earlier);
  const older = prepared
    .filter(
      (f) => f.previous !== undefined && previousShip.get(f.name) === sha256(lines(f.previous)),
    )
    .map((f) => f.name);
  for (const { file, name, write, previous, stat } of changes) {
    if (previous === undefined) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, write, { flag: 'wx' });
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
  const scripts = lonelyScripts(commands);
  host.write(
    JSON.stringify({
      command: 'init',
      exit: EXIT.passed,
      stack,
      ...(commands.length > 0 ? { commands } : {}),
      ...(notCovered.length > 0 ? { notCovered } : {}),
      ...(scripts.length > 0 ? { scriptOnly: scripts } : {}),
      clients,
      hostChecked: arg === undefined,
      changed: changes.map((c) => c.name),
      ...(outdated || older.length
        ? { outdated: [...(outdated ? [agents.name] : []), ...older] }
        : {}),
    }),
  );
  // Keep stdout as a single JSON result, including when piped to another tool.
  const reports = reportsInCheckout(commands);
  const notes = [
    ...(older.length
      ? ['An earlier SHIP instruction was preserved. Review it before replacing it.']
      : []),
    ...(notCovered.length > 0
      ? [
          `Temrax does not test ${notCovered.map((other) => `${other.technology} in "${other.folder}"`).join(', ')}. To cover all, name every test command with --test-command and --test-reports.`,
        ]
      : []),
    ...(scripts.length > 0
      ? [
          `Only a change to ${scripts.join(', ')} itself needs its own pull request. If the script loads further files, add them under "wrapper" in temrax.config.json.`,
        ]
      : []),
    ...(changes.length > 0 && reports.length > 0
      ? [`Git has to ignore the test reports: ${reports.join(', ')}.`]
      : []),
    ...(outdated
      ? [
          `The Temrax section in AGENTS.md is from an earlier version. To renew it, delete it from ${start} to ${end} and run temrax init again.`,
        ]
      : []),
    changes.length
      ? 'Next, review the setup files with your client before committing them.'
      : 'Next, open the project in your client and ask it to deliver a change.',
  ];
  host.terminal?.()?.show(notes.join('\n'));
  return EXIT.passed;
}
