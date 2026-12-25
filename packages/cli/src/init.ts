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
import { projectOwnerAdvice } from './project-owner.ts';
import { checkDefaultBranch, project, installedProgram } from './deliver.ts';
import { procedure, previousProcedures } from './procedure.ts';
import { withDenied } from './claude-settings.ts';
import { skillFiles } from './skills.ts';
import { setupHint } from './setup-hint.ts';
import {
  applyLineEnding,
  detectProjectStyle,
  existingLineEnding,
  normalizeLines,
  stripLeadingLicenceHeader,
  type LineEnding,
} from './init-style.ts';
import {
  baseBranchMessage,
  diagnoseCheckoutRefusal,
  GENERAL_COMMAND_HINT,
  hintForTechnology,
  isBelowRepositoryRoot,
  isOutsideRepository,
  lowercaseFirst,
  NOT_A_REPOSITORY_ADVICE,
  runGit,
  SUBFOLDER_ADVICE,
  uncommittedPaths,
  unknownProject,
} from './init-advice.ts';
import {
  checkCommands,
  checkCommitted,
  COMMAND_OPTIONS,
  lonelyScripts,
  MAXIMUM_COMMANDS,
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
import {
  buildTeamWorkflow,
  commandsFromSettings,
  existingTeamSettings,
  parseTeamOptions,
  planCodeowners,
  readTeamRepository,
  TEAM_OPTIONS,
  teamEnforcementWarning,
  teamSetupNotes,
  withTeamSwitch,
  writeTeamRulesets,
} from './init-team.ts';
import { TEAM_WORKFLOW_PATH } from './init-team-template.ts';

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
// Markdown formatters want a blank line on both sides of a comment that stands alone.
const block = [start, '', procedure, '', end].join('\n');
const lines = normalizeLines;
/**
 * The words of a text. A formatter, or an earlier version of setup, sets blank lines and blanks at
 * the end of a line differently, and the section is still the one that setup wrote.
 */
const wordsOf = (text: string) =>
  lines(text)
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line !== '')
    .join('\n');
const earlier = previousProcedures.map(wordsOf);
const known = [wordsOf(procedure), ...earlier];
const edited = `the Temrax section (${start} ... ${end}) was edited. Restore it from Git, or delete it from the start mark to the end mark, and run temrax init again`;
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

interface Section {
  readonly from: number;
  readonly to: number;
  readonly words: string;
}

/** The one section between the two marks, each on a line of its own; `null` for any other form. */
function sectionOf(previous: string): Section | null {
  if (previous.split(start).length !== 2 || previous.split(end).length !== 2) return null;
  const from = previous.indexOf(start);
  const to = previous.indexOf(end) + end.length;
  const inner = lines(previous.slice(from + start.length, Math.max(from, to - end.length)));
  const startsLine =
    from === 0 || previous[from - 1] === '\n' || (from === 1 && previous[0] === '\uFEFF');
  const endsLine =
    to === previous.length ||
    previous[to] === '\n' ||
    (previous[to] === '\r' && previous[to + 1] === '\n');
  if (!startsLine || !endsLine || !inner.startsWith('\n') || !inner.endsWith('\n')) return null;
  return { from, to, words: wordsOf(inner) };
}

export function procedureState(previous: string) {
  if (!previous.includes(start) && !previous.includes(end)) return 'missing';
  const section = sectionOf(previous);
  return section !== null && known.includes(section.words) ? 'current' : 'changed';
}

/** The text with the section of an earlier version replaced by today's, in the line ends it has. */
function withRenewedProcedure(previous: string, { from, to }: Section): string {
  const next = previous.slice(from, to).includes('\r\n') ? block.replaceAll('\n', '\r\n') : block;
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
    if (state === 'changed') conflict(name, edited);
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
    if (!folder.isDirectory())
      conflict(
        name.slice(0, at),
        'remove or rename that file or link so Temrax can create the folder, then run temrax init again',
      );
  }
  const file = join(root, name);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1))
    conflict(name, 'replace it with a regular file or remove it, then run temrax init again');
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
      (name.endsWith('.md') && stripLeadingLicenceHeader(prevLines) === nextLines);
    if (!same) conflict(name, 'review, back up, or remove it, then run temrax init again');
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
  const section = previous === undefined ? null : sectionOf(previous);
  if (previous !== undefined && section !== null && earlier.includes(section.words)) {
    const write = withRenewedProcedure(previous, section);
    return { name, file, previous, stat, write, whole: true };
  }
  const write = addition(name, previous, block, eol, header);
  return { name, file, previous, stat, write, whole: false };
}

function prepareConfiguration(
  root: string,
  settings: string,
  stack: string,
  eol: LineEnding = '\n',
  allowTeamUpgrade = false,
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
    if (allowTeamUpgrade) {
      let existingMode: unknown;
      try {
        existingMode = (JSON.parse(previous) as { teamCheck?: unknown }).teamCheck;
      } catch {
        existingMode = 'invalid';
      }
      if (existingMode === undefined) {
        const write = applyLineEnding(settings, existingLineEnding(previous, eol));
        return { name: 'temrax.config.json', file, previous, stat, write, whole: true };
      }
      conflict(
        'temrax.config.json',
        'teamCheck is already set to another mode; edit "teamCheck" in temrax.config.json directly',
      );
    }
    conflict(
      'temrax.config.json',
      'to change the test commands, edit "evidence.stack" in it on the default branch, or delete the file and run temrax init again with --test-command and --test-reports',
    );
  }
  const write = previous === undefined ? applyLineEnding(settings, eol) : '';
  return { name: 'temrax.config.json', file, previous, stat, write, whole: false };
}

const CLAUDE_SETTINGS = '.claude/settings.json';
const CLAUDE_SKILLS = '.claude/skills';
const AGENTS_SKILLS = '.agents/skills';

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
 * `.claude/skills` or `.agents/skills` may be a tracked symlink in repositories that share skills
 * across clients. Follow it only when it resolves to an existing directory strictly inside the
 * repository that does not collide with the companion skills folder; otherwise skip installing
 * that folder's skills and report it.
 */
function resolveSkillsFolder(
  host: Host,
  root: string,
  skillsPath: string,
  otherSkillsPath: string,
): SkillsLinkResolution {
  const parent = dirname(skillsPath);
  if (!lstatSync(join(root, parent), { throwIfNoEntry: false })?.isDirectory())
    return { kind: 'default' };
  const full = join(root, skillsPath);
  const stat = lstatSync(full, { throwIfNoEntry: false });
  if (!stat || stat.isDirectory()) return { kind: 'default' };
  const target = readLinkTarget(host, root, skillsPath, stat);
  if (target === null) return { kind: 'conflict' };
  const realRoot = realpathSync.native(root);
  const candidate = resolve(dirname(full), target);
  let realTarget: string;
  try {
    realTarget = realpathSync.native(candidate);
  } catch {
    return {
      kind: 'skip',
      reason: `${skillsPath} is a link whose target "${target}" does not exist`,
    };
  }
  if (!realTarget.startsWith(realRoot + sep))
    return {
      kind: 'skip',
      reason: `${skillsPath} is a link that points outside the repository`,
    };
  if (!statSync(realTarget).isDirectory())
    return {
      kind: 'skip',
      reason: `${skillsPath} is a link that does not point to a folder`,
    };
  const folder = relative(realRoot, realTarget).split(sep).join('/');
  const lowered = folder.toLowerCase();
  if (lowered === '.git' || lowered.startsWith('.git/'))
    return {
      kind: 'skip',
      reason: `${skillsPath} is a link that points into .git`,
    };
  if (host.platform === 'win32' ? lowered === otherSkillsPath : folder === otherSkillsPath)
    return {
      kind: 'skip',
      reason: `${skillsPath} links directly to ${otherSkillsPath}, which already receives the shared skill files`,
    };
  return { kind: 'follow', folder };
}

export function resolveClaudeSkillsFolder(host: Host, root: string): SkillsLinkResolution {
  return resolveSkillsFolder(host, root, '.claude/skills', '.agents/skills');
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

const GEMINI_FILE = 'GEMINI.md';
const GEMINI_FOLDER = '.gemini';

/** Whether the project's own Gemini CLI settings name `AGENTS.md` as a file to read. */
function geminiReadsAgents(root: string): boolean {
  try {
    const settings: unknown = JSON.parse(
      readFileSync(join(root, GEMINI_FOLDER, 'settings.json'), 'utf8'),
    );
    const names = (settings as { context?: { fileName?: unknown } } | null)?.context?.fileName;
    return [names].flat().includes('AGENTS.md');
  } catch {
    return false;
  }
}

/**
 * Gemini CLI reads `GEMINI.md` and not `AGENTS.md`. Only a project where somebody uses it gets the
 * import: it has the file or the folder of that client, or the client is installed here. A link in
 * the place of the file already leads somewhere, and settings that name `AGENTS.md` need no file.
 */
function needsGeminiImport(root: string, clients: readonly string[], agents: string): boolean {
  const entry = (name: string) => lstatSync(join(root, name), { throwIfNoEntry: false });
  const used =
    clients.includes('gemini') ||
    entry(GEMINI_FILE) !== undefined ||
    entry(GEMINI_FOLDER) !== undefined;
  if (!used || agents !== 'AGENTS.md') return false;
  return !entry(GEMINI_FILE)?.isSymbolicLink() && !geminiReadsAgents(root);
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
    const result = recognizedCommands(root, paths, adapter, tracked);
    const extraNotRun = result.notRun ?? [];
    const extraKeys = new Set(extraNotRun.map((item) => `${item.technology}\0${item.folder}`));
    return {
      setup: result.setup,
      notCovered: result.notCovered,
      notes: result.notes,
      notRun: [
        ...notRun.filter((item) => !extraKeys.has(`${item.technology}\0${item.folder}`)),
        ...extraNotRun,
      ],
    };
  } catch (error) {
    if (error instanceof CliRefusal && error.code === 'stack_unsupported') {
      const refused = observed.filter(
        (item): item is { readonly project: FoundProject; readonly answer: string } =>
          typeof item.answer === 'string',
      );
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
async function stackSettings(
  host: Host,
  root: string,
  options: ParsedOptions,
  recognize: typeof recognized = recognized,
) {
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
    presetNotes: [] as readonly string[],
  };
  const files = await projectFiles(host, root);
  const { committed, paths } = files;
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
  const { setup, notCovered, notes: presetNotes, notRun } = recognize(root, paths, adapter);
  const file = join(root, 'temrax.config.json');
  const isSetUp =
    adapter !== null &&
    lstatSync(file, { throwIfNoEntry: false })?.isFile() &&
    lines(readFileSync(file, 'utf8')) === lines(standard.settings);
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
    };
  }
  if (committed && own === 'unknown') throw unknownProject(paths);
  const upgradeSetupNote =
    setup && isSetUp
      ? 'Temrax kept your existing temrax.config.json, though it can now configure this project with explicit test commands. To switch to the new setup, delete temrax.config.json and run temrax init again.'
      : null;
  return { ...standard, notCovered, presetNotes, notRun, files, upgradeSetupNote };
}

/** Writes one prepared change. A file that changed since it was read stops the write. */
function writeChange({ file, name, write, previous, stat, whole }: PreparedChange): void {
  const changedDuringWrite =
    'the file changed while Temrax was writing it. Check git status and run temrax init again';
  if (previous === undefined) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, write, { flag: 'wx' });
    return;
  }
  if (whole) {
    const draft = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(draft, write, { flag: 'wx', mode: stat!.mode & 0o777 });
      const current = lstatSync(file);
      if (current.ino !== stat!.ino || readFileSync(file, 'utf8') !== previous)
        conflict(name, changedDuringWrite);
      renameSync(draft, file);
    } finally {
      rmSync(draft, { force: true });
    }
    return;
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
      conflict(name, changedDuringWrite);
    writeFileSync(fd, write);
  } finally {
    closeSync(fd);
  }
}

/** A file system error as a refusal with its code and the file; anything else as it is. */
function unwritten(name: string, error: unknown): unknown {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  if (error instanceof CliRefusal || typeof code !== 'string') return error;
  return new CliRefusal(
    'init_unwritten',
    `Temrax could not write ${name} (${code}). What setup wrote before it stays. Correct the cause and run temrax init again.`,
  );
}

export async function init(
  argv: readonly string[],
  host: Host,
  recognize: typeof recognized = recognized,
) {
  const options = parseOptions(argv, {
    '--repository': 'value',
    ...COMMAND_OPTIONS,
    ...TEAM_OPTIONS,
  });
  const team = parseTeamOptions(options);
  const arg = options.value('--repository');
  const root = arg === undefined ? process.cwd() : hostPath(host, arg, '--repository');
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory())
    conflict(
      'repository',
      'pass an existing project folder to --repository and run temrax init again',
    );
  // A folder outside Git or below the root holds another project than the repository, so check first.
  if (arg === undefined && isOutsideRepository(host, root))
    throw new CliRefusal('checkout_refused', NOT_A_REPOSITORY_ADVICE);
  if (arg === undefined && isBelowRepositoryRoot(host, root))
    throw new CliRefusal('checkout_refused', SUBFOLDER_ADVICE);
  const existingTeam = team ? existingTeamSettings(root, team.mode) : null;
  const hasExplicitCommands = options.values('--test-command').length > 0;
  const selected =
    existingTeam && existingTeam.commands.length > 0 && !hasExplicitCommands
      ? {
          stack: COMMAND_STACK,
          settings: existingTeam.settings,
          commands: existingTeam.commands,
          notCovered: [],
          presetNotes: [] as readonly string[],
          files: await projectFiles(host, root),
          profiles: [] as readonly { readonly name: string; readonly text: string }[],
          externalNote: null as string | null,
          rustNote: null as string | null,
          notRun: [] as readonly TestsNotRun[],
        }
      : await stackSettings(host, root, options, recognize);
  const { stack, notCovered, presetNotes, files } = selected;
  const baseSettings = existingTeam ? existingTeam.settings : selected.settings;
  const settings = team ? withTeamSwitch(baseSettings, team.mode) : baseSettings;
  const commands =
    selected.commands.length > 0
      ? selected.commands
      : existingTeam && existingTeam.commands.length > 0
        ? existingTeam.commands
        : commandsFromSettings(settings);
  const profiles: readonly { readonly name: string; readonly text: string }[] =
    'profiles' in selected ? selected.profiles : [];
  const externalNote = 'externalNote' in selected ? selected.externalNote : null;
  const rustNote = 'rustNote' in selected ? selected.rustNote : null;
  const upgradeSetupNote = 'upgradeSetupNote' in selected ? selected.upgradeSetupNote : null;
  const notRun: readonly TestsNotRun[] = 'notRun' in selected ? selected.notRun : [];
  const style = detectProjectStyle(host, root, files);
  const clients = ['claude', 'codex', 'agy', 'gemini'].filter((name) => onPath(host, name));
  let knownRepoName: string | undefined;
  let knownGh: string | undefined;
  if (arg === undefined) {
    if (stack === 'unknown') throw unknownProject(files.paths);
    let checkout;
    try {
      checkout = await project(host, root);
    } catch (error) {
      if (error instanceof CliRefusal && error.code === 'checkout_refused')
        throw new CliRefusal(
          'checkout_refused',
          projectOwnerAdvice(host.platform, root) ??
            diagnoseCheckoutRefusal(host, root, error.message),
        );
      throw error;
    }
    knownRepoName = checkout.name;
    knownGh = checkout.gh;
    try {
      await checkDefaultBranch(host, checkout);
    } catch (error) {
      if (error instanceof CliRefusal && error.code === 'base_changed')
        throw new CliRefusal('base_changed', baseBranchMessage(checkout.branch));
      throw error;
    }
    const steps: string[] = [];
    if (!(await checkLauncher(host, steps)))
      throw new CliRefusal(
        'launcher_failed',
        [...steps, 'Run temrax doctor to diagnose host supervision.'].join('\n'),
      );
  }

  const teamRepo = team ? await readTeamRepository(host, root, knownRepoName, knownGh) : null;
  const teamWarning = team && teamRepo ? teamEnforcementWarning(teamRepo, team.mode) : null;
  const teamWorkflow = team
    ? prepare(
        root,
        TEAM_WORKFLOW_PATH,
        buildTeamWorkflow(stack, commands, files.paths),
        false,
        style.eol,
      )
    : null;
  const codeownersPlan = team ? planCodeowners(root, team.owners, commands, style.eol) : null;
  const codeownersChange: PreparedChange | null =
    codeownersPlan && codeownersPlan.kind === 'write'
      ? {
          name: codeownersPlan.name,
          file: codeownersPlan.file,
          previous: codeownersPlan.previous,
          stat: codeownersPlan.stat,
          write: codeownersPlan.write,
          whole: false,
        }
      : null;

  // Check all destinations before the first write. No existing file is ever truncated.
  const agents = prepareProcedure(
    root,
    instructionFile(host.platform, root, 'AGENTS.md'),
    style.eol,
    style.licenceHeader,
  );
  const claude = instructionFile(host.platform, root, 'CLAUDE.md');
  const restrictions = prepareSettings(root, style.eol);
  const claudeSkills = resolveSkillsFolder(host, root, CLAUDE_SKILLS, AGENTS_SKILLS);
  if (claudeSkills.kind === 'conflict')
    conflict(
      CLAUDE_SKILLS,
      'check or remove it so Temrax can link .claude/skills to .agents/skills, then run temrax init again',
    );
  const agentsSkills = resolveSkillsFolder(host, root, AGENTS_SKILLS, CLAUDE_SKILLS);
  if (agentsSkills.kind === 'conflict') conflict(AGENTS_SKILLS);
  const notInstalled: string[] = [];
  const skippedClaude: string[] = [];
  const skippedAgents: string[] = [];
  const preparedSkills: PreparedChange[] = [];
  for (const { name, text } of skillFiles) {
    if (name.startsWith(`${CLAUDE_SKILLS}/`)) {
      if (claudeSkills.kind === 'skip') {
        notInstalled.push(name);
        skippedClaude.push(name);
        continue;
      }
      if (claudeSkills.kind === 'follow') {
        const targetName = posix.join(claudeSkills.folder, name.slice(CLAUDE_SKILLS.length + 1));
        preparedSkills.push(prepare(root, targetName, text, false, style.eol));
        continue;
      }
    } else if (name.startsWith(`${AGENTS_SKILLS}/`)) {
      if (agentsSkills.kind === 'skip') {
        notInstalled.push(name);
        skippedAgents.push(name);
        continue;
      }
      if (agentsSkills.kind === 'follow') {
        const targetName = posix.join(agentsSkills.folder, name.slice(AGENTS_SKILLS.length + 1));
        preparedSkills.push(prepare(root, targetName, text, false, style.eol));
        continue;
      }
    }
    preparedSkills.push(prepare(root, name, text, false, style.eol));
  }
  const planned = [
    prepareConfiguration(root, settings, stack, style.eol, team !== null),
    agents,
    // One text for all clients needs no import.
    ...(claude === agents.name
      ? []
      : [prepare(root, claude, '@AGENTS.md', true, style.eol, style.licenceHeader)]),
    ...(needsGeminiImport(root, clients, agents.name)
      ? [prepare(root, GEMINI_FILE, '@./AGENTS.md', true, style.eol, style.licenceHeader)]
      : []),
    ...(restrictions ? [restrictions] : []),
    ...preparedSkills,
    ...profiles.map(({ name, text }) => prepare(root, name, text, false, style.eol)),
    ...(teamWorkflow ? [teamWorkflow] : []),
    ...(codeownersChange ? [codeownersChange] : []),
  ].filter((change) => change.write);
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
        // A file that is not there has nothing uncommitted to lose, also when it was deleted.
        if (previous === undefined) return false;
        const key = norm(name);
        if (dirty.files.has(key)) return true;
        for (const dir of dirty.dirs) if (key.startsWith(dir)) return true;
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

  for (const change of changes) {
    try {
      writeChange(change);
    } catch (error) {
      throw unwritten(change.name, error);
    }
  }
  const teamRulesets = team && teamRepo ? writeTeamRulesets(host, root, teamRepo, team.mode) : null;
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
  const teamNotes =
    team && teamRepo && codeownersPlan && teamRulesets
      ? teamSetupNotes({
          warning: teamWarning,
          root,
          team,
          repo: teamRepo,
          commands,
          paths: files.paths,
          codeowners: codeownersPlan,
          rulesets: teamRulesets,
        })
      : [];
  host.write(
    JSON.stringify({
      command: 'init',
      exit: EXIT.passed,
      stack,
      ...(team ? { teamCheck: team.mode } : {}),
      ...(teamWarning ? { warning: teamWarning } : {}),
      ...(commands.length > 0 ? { commands } : {}),
      ...(notCovered.length > 0 ? { notCovered } : {}),
      ...(notRun.length > 0 ? { notRun } : {}),
      ...(scripts.length > 0 ? { scriptOnly: scripts } : {}),
      ...(hint === null ? {} : { hint }),
      clients,
      hostChecked: arg === undefined,
      changed,
      ...(changes.length === 0 ? { message: 'Already set up.' } : {}),
      ...(extended.length > 0 ? { extended } : {}),
      ...(notInstalled.length > 0 ? { notInstalled } : {}),
      ...(restrictions ? {} : { addByHand: { file: CLAUDE_SETTINGS, permissions: { deny } } }),
      ...(teamRulesets ? { rulesets: { check: teamRulesets.check, main: teamRulesets.main } } : {}),
      ...(codeownersPlan?.kind === 'proposal'
        ? {
            codeownersProposal: {
              reason: codeownersPlan.reason,
              lines: codeownersPlan.lines,
            },
          }
        : {}),
      ...(codeownersPlan?.kind === 'write' && codeownersPlan.appended.length > 0
        ? { codeownersAppended: codeownersPlan.appended }
        : {}),
      ...(otherChangesNote ? { note: otherChangesNote } : {}),
    }),
  );
  // Keep stdout as a single JSON result, including when piped to another tool.
  const reports = reportsInCheckout(commands);
  const notes = [
    ...(hint === null ? [] : [`Temrax cannot verify this project yet. ${hint}`]),
    ...presetNotes,
    ...(commands.length > 1
      ? [
          'To limit a test command to changes in its folders, add "paths" to it in temrax.config.json, including shared folders.',
        ]
      : []),
    ...teamNotes,
    ...(stack === COMMAND_STACK
      ? notCovered.map(
          ({ technology, folder }) =>
            `${technology} in "${folder}": Temrax found no test file and no test script.`,
        )
      : notCovered.length > 0
        ? [
            `Temrax does not test ${notCovered.map((other) => `${other.technology} in "${other.folder}"`).join(', ')}. To cover all, delete temrax.config.json and run temrax init again with every test command of the project in --test-command and --test-reports.`,
          ]
        : []),
    ...notRun.map(notRunText),
    ...(skippedClaude.length > 0 && claudeSkills.kind === 'skip'
      ? [`Temrax did not install ${skippedClaude.join(', ')}: ${claudeSkills.reason}.`]
      : []),
    ...(skippedAgents.length > 0 && agentsSkills.kind === 'skip'
      ? [`Temrax did not install ${skippedAgents.join(', ')}: ${agentsSkills.reason}.`]
      : []),
    ...(externalNote ? [externalNote] : []),
    ...(rustNote ? [rustNote] : []),
    ...(upgradeSetupNote ? [upgradeSetupNote] : []),
    ...(scripts.length > 0
      ? [
          `Only a change to ${scripts.join(', ')} itself needs its own pull request. If the script loads further files, add them under "wrapper" in temrax.config.json.`,
        ]
      : []),
    ...(changes.length > 0 && reports.length > 0
      ? [`Git has to ignore the test reports: ${reports.join(', ')}.`]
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
    ...(changed.includes(agents.name)
      ? [
          `The section in ${agents.name} holds for every agent that works in this repository, also for a colleague's: there too a delivery request merges without another question.`,
        ]
      : []),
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
