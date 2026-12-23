import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  type Stats,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, delimiter, dirname, isAbsolute, posix, relative, resolve, sep } from 'node:path';
import { resolveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import type { PresetAnswer } from './presets/types.ts';
import type { FoundProject } from './presets/index.ts';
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
  applyLineEnding,
  detectProjectStyle,
  existingLineEnding,
  normalizeLines,
  stripLeadingLicenceHeader,
  type LineEnding,
} from './init-style.ts';
import {
  diagnoseCheckoutRefusal,
  GENERAL_COMMAND_HINT,
  hintForTechnology,
  lowercaseFirst,
  runGit,
  uncommittedPaths,
  unknownProject,
} from './init-advice.ts';
import {
  checkCommands,
  checkCommitted,
  COMMAND_OPTIONS,
  lonelyScripts,
  namedCommands,
  ownCommands,
  projectFiles,
  recognizedCommands,
  reportsInCheckout,
  type CommandSetup,
} from './commands/setup.ts';
import { COMMAND_STACK, commandsOf } from './commands/settings.ts';
import { cmakeScripts } from './presets/cpp.ts';
import { findProjects, notingNotRun, type TestsNotRun } from './presets/index.ts';
import { javascriptExternalNote } from './presets/javascript.ts';
import { nextestNote, nextestProfiles } from './presets/rust.ts';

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
const lines = normalizeLines;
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
const nodeDefaultSettings = json(configuration);
const pythonDefaultSettings = json({
  ...configuration,
  evidence: { ...configuration.evidence, stack: { adapter: 'python' } },
});

function conflict(name: string, detail?: string): never {
  throw new CliRefusal(
    'init_conflict',
    detail
      ? `cannot install without changing existing content in ${name}: ${detail}`
      : `cannot install without changing existing content in ${name}`,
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

function replaceEarlierProcedure(previous: string): string | null {
  const from = previous.indexOf(start);
  const endAt = previous.indexOf(end);
  if (from < 0 || endAt < from) return null;
  const to = endAt + end.length;
  const startsLine =
    from === 0 || previous[from - 1] === '\n' || (from === 1 && previous[0] === '\uFEFF');
  const endsLine =
    to === previous.length ||
    previous[to] === '\n' ||
    (previous[to] === '\r' && previous[to + 1] === '\n');
  if (!startsLine || !endsLine) return null;
  const current = previous.slice(from, to);
  if (!earlier.includes(lines(current))) return null;
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  const next = eol === '\r\n' ? block.replaceAll('\n', '\r\n') : block;
  return previous.slice(0, from) + next + previous.slice(to);
}

function withHeader(content: string, header: string | null): string {
  return header ? `${header}\n\n${content}` : content;
}

// Only append to project instructions. A partial or edited block needs a human decision.
function addition(
  name: string,
  previous: string | undefined,
  content: string,
  eol: LineEnding = '\n',
  header: string | null = null,
) {
  if (previous === undefined) return applyLineEnding(withHeader(content, header) + '\n', eol);
  if (content === block) {
    const state = procedureState(previous);
    if (state === 'changed') conflict(name, `the Temrax section (${start} ... ${end}) was edited`);
    if (state === 'current') return '';
  } else if (/^@(?:\.\/)?AGENTS\.md$/mu.test(lines(previous))) return '';
  const targetEol = existingLineEnding(previous, eol);
  const gap =
    previous.length === 0 ? '' : previous.endsWith('\n') ? targetEol : targetEol + targetEol;
  return gap + applyLineEnding(content + '\n', targetEol);
}

interface PreparedChange {
  readonly name: string;
  readonly file: string;
  readonly previous: string | undefined;
  readonly stat: Stats | undefined;
  readonly write: string;
  readonly whole: boolean;
}

function checkDestination(root: string, name: string) {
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
  return { file, stat, previous };
}

function prepare(
  root: string,
  name: string,
  content: string,
  append = false,
  eol: LineEnding = '\n',
  header: string | null = null,
): PreparedChange {
  const { file, stat, previous } = checkDestination(root, name);
  // Git can check the same file out with other line ends, and root Markdown may carry a licence header.
  if (!append && previous !== undefined) {
    const prevLines = lines(previous);
    const nextLines = lines(content);
    const same =
      prevLines === nextLines ||
      (name.endsWith('.md') && stripLeadingLicenceHeader(prevLines) === nextLines) ||
      previousShip.get(name) === sha256(prevLines);
    if (!same) conflict(name);
  }
  const write = append
    ? addition(name, previous, content, eol, header)
    : previous === undefined
      ? applyLineEnding(content, eol)
      : '';
  return { name, file, previous, stat, write, whole: false };
}

function prepareProcedure(
  root: string,
  name: string,
  eol: LineEnding = '\n',
  header: string | null = null,
): PreparedChange {
  const { file, stat, previous } = checkDestination(root, name);
  if (
    previous !== undefined &&
    procedureState(previous) === 'current' &&
    holds(previous, earlier)
  ) {
    const renewed = replaceEarlierProcedure(previous);
    if (renewed === null) conflict(name, `the Temrax section (${start} ... ${end}) was edited`);
    return { name, file, previous, stat, write: renewed, whole: true };
  }
  const write = addition(name, previous, block, eol, header);
  return { name, file, previous, stat, write, whole: false };
}

function prepareConfiguration(
  root: string,
  settings: string,
  stack: string,
  eol: LineEnding = '\n',
): PreparedChange {
  const { file, stat, previous } = checkDestination(root, 'temrax.config.json');
  if (previous !== undefined && lines(previous) !== lines(settings)) {
    const untouchedDefault =
      lines(previous) === lines(nodeDefaultSettings) ||
      lines(previous) === lines(pythonDefaultSettings);
    if (stack === COMMAND_STACK && untouchedDefault) {
      const write = applyLineEnding(settings, existingLineEnding(previous, eol));
      return { name: 'temrax.config.json', file, previous, stat, write, whole: true };
    }
    conflict('temrax.config.json');
  }
  const write = previous === undefined ? applyLineEnding(settings, eol) : '';
  return { name: 'temrax.config.json', file, previous, stat, write, whole: false };
}

const CLAUDE_SETTINGS = '.claude/settings.json';
const CLAUDE_SKILLS = '.claude/skills';
const AGENTS_SKILLS = '.agents/skills';
const MAXIMUM_REFUSALS = 3;
const MAXIMUM_COMMANDS = 32;

type SkillsLinkResolution =
  | { readonly kind: 'default' }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'follow'; readonly folder: string }
  | { readonly kind: 'skip'; readonly reason: string };

function isTrackedSymlink(host: Host, root: string, path: string): boolean {
  if (!lstatSync(join(root, '.git'), { throwIfNoEntry: false })) return false;
  const output = runGit(host, root, ['ls-tree', 'HEAD', '--', path]);
  return output !== null && output.startsWith('120000 ');
}

function readLinkTarget(host: Host, root: string, name: string, stat: Stats): string | null {
  const full = join(root, name);
  if (stat.isSymbolicLink()) return readlinkSync(full);
  if (host.platform === 'win32' && stat.isFile() && isTrackedSymlink(host, root, name)) {
    const text = readFileSync(full, 'utf8');
    if (text.length > 0 && !/[\r\n\0]/u.test(text)) return text;
  }
  return null;
}

/**
 * `.claude/skills` may be a tracked symlink in repositories that share skills across clients.
 * Follow it only when it resolves to an existing directory strictly inside the repository that
 * does not collide with `.agents/skills`; otherwise skip Claude skill installation and report it.
 */
export function resolveClaudeSkillsFolder(host: Host, root: string): SkillsLinkResolution {
  if (!lstatSync(join(root, '.claude'), { throwIfNoEntry: false })?.isDirectory())
    return { kind: 'default' };
  const full = join(root, CLAUDE_SKILLS);
  const stat = lstatSync(full, { throwIfNoEntry: false });
  if (!stat || stat.isDirectory()) return { kind: 'default' };
  const target = readLinkTarget(host, root, CLAUDE_SKILLS, stat);
  if (target === null) return { kind: 'conflict' };
  const realRoot = realpathSync.native(root);
  const candidate = resolve(dirname(full), target);
  let realTarget: string;
  try {
    realTarget = realpathSync.native(candidate);
  } catch {
    return {
      kind: 'skip',
      reason: `${CLAUDE_SKILLS} is a link whose target "${target}" does not exist`,
    };
  }
  if (!realTarget.startsWith(realRoot + sep))
    return {
      kind: 'skip',
      reason: `${CLAUDE_SKILLS} is a link that points outside the repository`,
    };
  if (!statSync(realTarget).isDirectory())
    return {
      kind: 'skip',
      reason: `${CLAUDE_SKILLS} is a link that does not point to a folder`,
    };
  const folder = relative(realRoot, realTarget).split(sep).join('/');
  const lowered = folder.toLowerCase();
  if (lowered === '.git' || lowered.startsWith('.git/'))
    return {
      kind: 'skip',
      reason: `${CLAUDE_SKILLS} is a link that points into .git`,
    };
  if (host.platform === 'win32' ? lowered === AGENTS_SKILLS : folder === AGENTS_SKILLS)
    return {
      kind: 'skip',
      reason: `${CLAUDE_SKILLS} links directly to ${AGENTS_SKILLS}, which already receives the shared skill files`,
    };
  return { kind: 'follow', folder };
}

/** The settings with our restrictions, or `null` when somebody has to add them by hand. */
function prepareSettings(root: string, eol: LineEnding = '\n') {
  const stat = lstatSync(join(root, CLAUDE_SETTINGS), { throwIfNoEntry: false });
  if (!stat) return prepare(root, CLAUDE_SETTINGS, json({ permissions: { deny } }), false, eol);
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

const placeOf = ({ preset, folder }: FoundProject) =>
  `${preset.title} in ${folder === '.' ? 'the repository root' : `"${folder}"`}`;

/** The commands of the presets, and the tests they see but do not start. */
function recognized(root: string, paths: readonly string[], adapter: 'node' | 'python' | null) {
  const notRun: TestsNotRun[] = [];
  const observed: { readonly project: FoundProject; readonly answer: PresetAnswer }[] = [];
  const tracked = notingNotRun(findProjects(paths), notRun).map((entry): FoundProject => ({
    folder: entry.folder,
    preset: {
      ...entry.preset,
      commands: (project) => {
        const answer = entry.preset.commands(project);
        observed.push({ project: entry, answer });
        return answer;
      },
    },
  }));
  try {
    return { ...recognizedCommands(root, paths, adapter, tracked), notRun };
  } catch (error) {
    if (error instanceof CliRefusal && error.code === 'stack_unsupported') {
      const refused = observed.filter(
        (item): item is { readonly project: FoundProject; readonly answer: string } =>
          typeof item.answer === 'string',
      );
      if (refused.length > MAXIMUM_REFUSALS) {
        const shown = refused
          .slice(0, MAXIMUM_REFUSALS)
          .map(({ project, answer }) => `Found ${placeOf(project)}. ${answer}`)
          .join(' ');
        const rest = refused.length - MAXIMUM_REFUSALS;
        throw new CliRefusal(
          'stack_unsupported',
          `${shown} And ${rest} more ${rest === 1 ? 'project' : 'projects'} could not be configured automatically.`,
        );
      }
      if (refused.length === 0) {
        const covered = observed.filter(
          (
            item,
          ): item is {
            readonly project: FoundProject;
            readonly answer: Exclude<PresetAnswer, string>;
          } => typeof item.answer !== 'string' && item.answer.commands.length > 0,
        );
        const total = covered.reduce((sum, item) => sum + item.answer.commands.length, 0);
        if (total > MAXIMUM_COMMANDS) {
          const titles = [...new Set(covered.map(({ project }) => project.preset.title))];
          const primary = titles[0]!;
          const sample = covered[0]?.answer.commands[0];
          const label = titles.length === 1 ? `${primary} ` : '';
          throw new CliRefusal(
            'stack_unsupported',
            `Found ${total} ${label}test commands, and Temrax runs at most ${MAXIMUM_COMMANDS} test commands. ${hintForTechnology(primary, sample)}`,
          );
        }
      }
    }
    // Without any other test, tailor the guidance to the recognized technology rather than another language.
    if (!(error instanceof CliRefusal) || error.code !== 'stack_unknown') throw error;
    if (observed.length > 0) {
      const places = observed.map(({ project }) => placeOf(project)).join(', ');
      const withoutTests = observed.flatMap(({ project, answer }) =>
        typeof answer === 'string'
          ? []
          : (answer.withoutTests ?? []).map((folder) => posix.join(project.folder, folder)),
      );
      const folders = withoutTests.map((folder) => `"${folder}"`).join(', ');
      const titles = [...new Set(observed.map(({ project }) => project.preset.title))];
      const commandHint =
        titles.length === 1 ? hintForTechnology(titles[0]!) : GENERAL_COMMAND_HINT;
      const base = `Found ${places}, but no test${folders ? ' in ' + folders : ''}. Add a test and run "temrax init" again, or ${lowercaseFirst(commandHint)}`;
      const parts = notRun.length > 0 ? [base, ...notRun.map(notRunText)] : [base];
      throw new CliRefusal(error.code, parts.join(' '));
    }
    if (notRun.length === 0) throw error;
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
  if (named) return { ...withCommands(named), files };
  const kept = ownCommands(root);
  if (kept) return { ...standard, stack: COMMAND_STACK, settings: kept, files };
  const { setup, notCovered, notes: presetNotes, notRun } = recognized(root, paths, adapter);
  const file = join(root, 'temrax.config.json');
  const isSetUp =
    adapter !== null &&
    lstatSync(file, { throwIfNoEntry: false })?.isFile() &&
    lines(readFileSync(file, 'utf8')) === lines(standard.settings);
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
      profiles: [...nextestProfiles(setup.commands, paths), ...cmakeScripts(setup.commands)],
      externalNote: javascriptExternalNote(setup.commands, paths, readFile),
      rustNote: nextestNote(setup.commands),
      notRun,
      files,
      passedOver,
    };
  }
  if (committed && own === 'unknown') throw unknownProject();
  return { ...standard, notCovered, notRun, passedOver, presetNotes, files };
}

export async function init(argv: readonly string[], host: Host) {
  const options = parseOptions(argv, { '--repository': 'value', ...COMMAND_OPTIONS });
  const arg = options.value('--repository');
  const root = arg === undefined ? process.cwd() : hostPath(host, arg, '--repository');
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) conflict('repository');
  const selected = await stackSettings(host, root, options);
  const { stack, settings, commands, notCovered, presetNotes, paths, files } = selected;
  const profiles = 'profiles' in selected ? selected.profiles : [];
  const externalNote = 'externalNote' in selected ? selected.externalNote : null;
  const rustNote = 'rustNote' in selected ? selected.rustNote : null;
  const notRun = 'notRun' in selected ? selected.notRun : [];
  const passedOver = selected.passedOver.slice(0, 5);
  const morePassedOver = selected.passedOver.length - passedOver.length;
  const style = detectProjectStyle(host, root, files);
  const clients = ['claude', 'codex', 'agy'].filter((name) => onPath(host, name));
  if (arg === undefined) {
    if (stack === 'unknown') throw unknownProject();
    let checkout;
    try {
      checkout = await project(host, root);
    } catch (error) {
      if (error instanceof CliRefusal && error.code === 'checkout_refused')
        throw new CliRefusal(
          'checkout_refused',
          diagnoseCheckoutRefusal(host, root, error.message),
        );
      throw error;
    }
    await checkDefaultBranch(host, checkout);
    if (!(await checkLauncher(host)))
      throw new CliRefusal('launcher_failed', 'Run temrax doctor to diagnose host supervision.');
  }

  // Check all destinations before the first write. No existing file is ever truncated.
  const agents = prepareProcedure(
    root,
    instructionFile(host.platform, root, 'AGENTS.md'),
    style.eol,
    style.licenceHeader,
  );
  const claude = instructionFile(host.platform, root, 'CLAUDE.md');
  const restrictions = prepareSettings(root, style.eol);
  const claudeSkills = resolveClaudeSkillsFolder(host, root);
  if (claudeSkills.kind === 'conflict') conflict(CLAUDE_SKILLS);
  const notInstalled: string[] = [];
  const preparedSkills: PreparedChange[] = [];
  for (const { name, text } of skillFiles) {
    if (name.startsWith(`${CLAUDE_SKILLS}/`)) {
      if (claudeSkills.kind === 'skip') {
        notInstalled.push(name);
        continue;
      }
      if (claudeSkills.kind === 'follow') {
        const targetName = posix.join(claudeSkills.folder, name.slice(CLAUDE_SKILLS.length + 1));
        preparedSkills.push(prepare(root, targetName, text, false, style.eol));
        continue;
      }
    }
    preparedSkills.push(prepare(root, name, text, false, style.eol));
  }
  const prepared = [
    prepareConfiguration(root, settings, stack, style.eol),
    agents,
    // One text for all clients needs no import.
    ...(claude === agents.name
      ? []
      : [prepare(root, claude, '@AGENTS.md', true, style.eol, style.licenceHeader)]),
    ...(restrictions ? [restrictions] : []),
    ...preparedSkills,
    ...profiles.map(({ name, text }) => prepare(root, name, text, false, style.eol)),
  ];
  const older = prepared
    .filter(
      (f) => f.previous !== undefined && previousShip.get(f.name) === sha256(lines(f.previous)),
    )
    .map((f) => f.name);
  const planned = prepared.filter((change) => change.write);
  const norm = (path: string) => (host.platform === 'win32' ? path.toLowerCase() : path);
  const seen = new Set<string>();
  const changes: PreparedChange[] = [];
  for (const change of planned) {
    const key = norm(change.name);
    if (seen.has(key)) continue;
    seen.add(key);
    changes.push(change);
  }

  const dirty = uncommittedPaths(host, root);
  if (dirty !== null && changes.length > 0) {
    const dirtyTargets = changes
      .filter(({ name, previous }) => {
        const key = norm(name);
        if (dirty.files.has(key)) return true;
        if (previous !== undefined) {
          for (const dir of dirty.dirs) if (key.startsWith(dir)) return true;
        }
        return false;
      })
      .map((change) => change.name);
    if (dirtyTargets.length > 0)
      throw new CliRefusal(
        'init_conflict',
        `Uncommitted changes exist in ${dirtyTargets.join(', ')}. Commit or revert them before running temrax init.`,
      );
  }
  const hasOtherUncommitted =
    dirty !== null && changes.length > 0 && (dirty.files.size > 0 || dirty.dirs.size > 0);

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
  const changed = changes.map((c) => c.name);
  const created = changes.filter(({ previous }) => previous === undefined).map((c) => c.name);
  const extended = changes.filter(({ previous }) => previous !== undefined).map((c) => c.name);
  const scripts = lonelyScripts(commands);
  // Commands that are there already stay out of the answer, but their programs count.
  const configured = commandsOf(evidenceSettings(resolveConfig({ project: settings })).stack);
  const hint = setupHint(host, root, stack, configured);
  const otherChangesNote = hasOtherUncommitted
    ? `Other uncommitted changes are in this folder; commit only these setup files: ${changed.join(', ')}.`
    : null;
  const licenceGateNote =
    style.hasLicenceOrFormatPlugin && created.length > 0
      ? `This project configures a licence or format check and has no root Markdown licence header to copy; check these new files before running verification: ${created.join(', ')}.`
      : null;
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
      changed,
      ...(changes.length === 0 ? { message: 'Already set up.' } : {}),
      ...(extended.length > 0 ? { extended } : {}),
      ...(notInstalled.length > 0 ? { notInstalled } : {}),
      ...(restrictions ? {} : { addByHand: { file: CLAUDE_SETTINGS, permissions: { deny } } }),
      ...(older.length > 0 ? { outdated: older } : {}),
      ...(otherChangesNote ? { note: otherChangesNote } : {}),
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
    ...(notInstalled.length > 0 && claudeSkills.kind === 'skip'
      ? [`Temrax did not install ${notInstalled.join(', ')}: ${claudeSkills.reason}.`]
      : []),
    ...(externalNote ? [externalNote] : []),
    ...(rustNote ? [rustNote] : []),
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
    ...(otherChangesNote ? [otherChangesNote] : []),
    ...(licenceGateNote ? [licenceGateNote] : []),
    ...(changes.length > 0
      ? [
          `After each delivery Temrax records its cost and time on this computer in the background. To switch that off, set ${JSON.parse(settings).schemaVersion < 10 ? '"schemaVersion" to 10 and ' : ''}"observation" to { "collectAfterDelivery": false } in temrax.config.json.`,
        ]
      : []),
    changes.length
      ? 'Next, review the setup files with your client before committing them.'
      : 'Already set up. Next, open the project in your client and ask it to deliver a change.',
  ];
  host.terminal?.()?.show(notes.join('\n'));
  return EXIT.passed;
}
