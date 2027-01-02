import { isUtf8 } from 'node:buffer';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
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
import { isDeepStrictEqual } from 'node:util';
import { tmpdir } from 'node:os';
import { join, delimiter, dirname, isAbsolute, posix, relative, resolve, sep } from 'node:path';
import {
  ConfigRefusal,
  mergeGovernanceSettings,
  operationSettings,
  resolveConfig,
} from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import { parseConfig, type TestCommandConfig } from '@temrax/schema/config';
import { checkSteps, projectLockfile, projectTools, projectWorkspaces } from '@temrax/stack-node';
import type { PresetAnswer } from './presets/types.ts';
import type { FoundProject } from './presets/index.ts';
import type { Host } from './host.ts';
import { shellWord } from './shell-word.ts';
import { hostPath, parseOptions, type ParsedOptions } from './options.ts';
import {
  type ClientHost,
  clientAdvice,
  deniedAccess,
  hasReadOnlyEmptyParent,
  macAdvice,
  partialSetupSandboxAdvice,
} from './mac-advice.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import { temraxCommand } from './cli-name.ts';
import { checkLauncher } from './doctor.ts';
import { githubSite, initSite, publicHost, refuseTeamHost } from './github-site.ts';
import { gitExecutable } from './settings.ts';
import { checkDefaultBranch, project, installedProgram } from './deliver.ts';
import { procedure, previousProcedures } from './procedure.ts';
import { withDenied } from './claude-settings.ts';
import { isEarlierSkill, skillFilesFor } from './skills.ts';
import { isInstalledStack, languageRunners } from './stacks.ts';
import { checkProblem, suiteProblem } from './suite-problem.ts';
import { otherSetup } from './init-origin.ts';
import { setupHint } from './setup-hint.ts';
import { cures } from './cures.ts';
import { sha256 } from './qa-order.ts';
import { GITIGNORE, ignoreChange, newToolLines, toolFolders, toolNotes } from './tool-folders.ts';
import { createInitPythonLookup, pythonInProjectVenvNote } from './python-init-note.ts';
import { nonExecutableWrapperNotes } from './wrapper-mode-note.ts';
import {
  applyLineEnding,
  detectProjectStyle,
  existingLineEnding,
  formatProjectJson,
  normalizeLines,
  stripLeadingLicenceHeader,
  type LineEnding,
} from './init-style.ts';
import {
  checkRepositoryRoot,
  diagnoseCheckoutRefusal,
  dotnetMtpHint,
  generalCommandHint,
  hintForTechnology,
  holdsOnlyDocuments,
  ignoredDetails,
  ignoredFiles,
  ignoredNote,
  submoduleAdvice,
  submodulesOf,
  lowercaseFirst,
  personalIgnoreNote,
  planningAdvice,
  runGit,
  uncommittedPaths,
  unknownProject,
} from './init-advice.ts';
import {
  checkCommands,
  checkCommitted,
  COMMAND_OPTIONS,
  lonelyScripts,
  MARKERLESS_COMBINED_NOTE_PREFIX,
  MAXIMUM_COMMANDS,
  namedCommands,
  ownCommands,
  projectFiles,
  recognizedCommands,
  reportsInCheckout,
  type CommandSetup,
  type NotCovered,
  unused,
} from './commands/setup.ts';
import { COMMAND_STACK, commandsOf, settingsProblem } from './commands/settings.ts';
import { cmakeScripts, CTEST_SCRIPT } from './presets/cpp.ts';
import {
  asAddition,
  examplesIn,
  findProjects,
  inFolder,
  keepPlannedChecks,
  notingNotRun,
  type TestsNotRun,
} from './presets/index.ts';
import { goSetupNotes } from './presets/go.ts';
import { javascriptExternalNote } from './presets/javascript.ts';
import { WORKSPACE_BUILD_NOTE } from './presets/javascript-build.ts';
import { PYTHON_FILES_NOTE } from './presets/python.ts';
import { unittestScripts, UNITTEST_SCRIPT } from './presets/python-unittest.ts';
import {
  NO_COMMAND_OF_ITS_OWN,
  onlyNames,
  readManifest,
  scriptsOf,
} from './presets/javascript-project.ts';
import { profile as NEXTEST_PROFILE, nextestNote, nextestProfiles } from './presets/rust.ts';
import {
  buildTeamWorkflow,
  checkExistingTeamCompatibility,
  commandsFromSettings,
  parseTeamOptions,
  planCodeowners,
  readTeamRepository,
  TEAM_OPTIONS,
  teamEnforcementWarning,
  teamSetupNotes,
  withTeamSwitch,
  writeTeamRulesets,
} from './init-team.ts';
import type { TeamCheckMode } from './init-team-rulesets.ts';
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
const currentProcedureWords = wordsOf(procedure);
const earlier = previousProcedures.map(wordsOf);
const markdownSkillFiles = skillFilesFor().filter(({ name }) => name.endsWith('.md'));
const editedAdvice = () =>
  `the Temrax section (${start} ... ${end}) was edited. Restore it from Git, or delete it from the start mark to the end mark, and run ${temraxCommand('init')} again`;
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
const json = (value: unknown, indent = '  ') => JSON.stringify(value, null, indent) + '\n';
const nodeDefaultSettings = json(configuration);
const pythonDefaultSettings = json({
  ...configuration,
  evidence: { ...configuration.evidence, stack: { adapter: 'python' } },
});

function sameConfiguration(left: string, right: string): boolean {
  try {
    return isDeepStrictEqual(parseConfig(left), parseConfig(right));
  } catch (error) {
    if (error instanceof ConfigRefusal) return false;
    throw error;
  }
}

function normalizeYamlText(text: string): string {
  return lines(text)
    .split('\n')
    .map((line) => line.replace(/^ +/u, '  ').trimEnd())
    .filter((line) => line !== '')
    .join('\n');
}

function conflict(name: string, detail?: string, issue?: ConfigRefusal['issue']): never {
  throw new CliRefusal(
    'init_conflict',
    detail
      ? `cannot install without changing existing content in ${name}: ${detail}`
      : `cannot install without changing existing content in ${name}`,
    issue,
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
  if (section === null) return 'changed';
  if (section.words === currentProcedureWords) return 'current';
  return earlier.includes(section.words) ? 'earlier' : 'changed';
}

function readRegularProjectFile(root: string, name: string): string | null | undefined {
  for (let at = name.indexOf('/'); at > 0; at = name.indexOf('/', at + 1)) {
    const folder = lstatSync(join(root, name.slice(0, at)), { throwIfNoEntry: false });
    if (!folder) return undefined;
    if (!folder.isDirectory()) return null;
  }
  const file = join(root, name);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.nlink !== 1) return null;
  try {
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const current = fstatSync(fd);
      if (stat.dev !== current.dev || stat.ino !== current.ino || current.nlink !== 1) return null;
      return readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * One sentence when this project carries untouched instructions or skill files from an earlier
 * Temrax version; null when current, absent, or edited by the user (whose changes stay untouched).
 */
export function earlierProjectTextsNotice(
  directory: string,
  procedureStatus: ReturnType<typeof procedureState> | 'unreadable',
): string | null {
  if (procedureStatus === 'changed') return null;
  let hasEarlier = procedureStatus === 'earlier';
  for (const { name, text, previous } of markdownSkillFiles) {
    const existing = readRegularProjectFile(directory, name);
    if (existing === undefined || existing === null) continue;
    const prevLines = lines(existing);
    const strippedPrev = stripLeadingLicenceHeader(prevLines);
    const nextLines = lines(text);
    if (
      prevLines === nextLines ||
      strippedPrev === nextLines ||
      previousShip.get(name) === sha256(prevLines)
    )
      continue;
    const matchesEarlier =
      previous.some((old) => {
        const oldLines = lines(old);
        return prevLines === oldLines || strippedPrev === oldLines;
      }) || isEarlierSkill(name, existing);
    if (!matchesEarlier) return null;
    hasEarlier = true;
  }
  return hasEarlier
    ? `The Temrax instructions or skill files in this project are from an older version. Run "${temraxCommand('init')}" on the default branch to renew them.`
    : null;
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
    if (state === 'changed') conflict(name, editedAdvice());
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

function readInstruction(file: string, name: string): string {
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (typeof code !== 'string') throw error;
    const action = code === 'EBUSY' ? 'Close the program using' : 'Check read access to';
    throw new CliRefusal(
      'init_unwritten',
      `${action} ${name} (${code}) and run temrax init again.`,
    );
  }
  if (bytes.includes(0) || !isUtf8(bytes))
    throw new CliRefusal('init_conflict', `Save ${name} as UTF-8 before running temrax init.`);
  return bytes.toString('utf8');
}

export function checkDestination(
  root: string,
  name: string,
  host: ClientHost = { platform: process.platform, environment: process.env },
) {
  // A link or a file in place of a folder would lead the new file somewhere else.
  for (let at = name.indexOf('/'); at > 0; at = name.indexOf('/', at + 1)) {
    const folder = lstatSync(join(root, name.slice(0, at)), { throwIfNoEntry: false });
    if (!folder) break;
    if (!folder.isDirectory()) {
      if (host.platform === 'linux' && folder.isCharacterDevice())
        throw new CliRefusal('init_conflict', macAdvice(host, 'setup'));
      conflict(
        name.slice(0, at),
        `remove or rename that file or link so Temrax can create the folder, then run ${temraxCommand('init')} again`,
      );
    }
  }
  const file = join(root, name);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) {
    if (host.platform === 'linux' && stat.isCharacterDevice())
      throw new CliRefusal('init_conflict', macAdvice(host, 'setup'));
    conflict(
      name,
      `replace it with a regular file or remove it, then run ${temraxCommand('init')} again`,
    );
  }
  const previous = !stat
    ? undefined
    : name === 'AGENTS.md' || name === 'CLAUDE.md' || name === GEMINI_FILE
      ? readInstruction(file, name)
      : readFileSync(file, 'utf8');
  return { file, stat, previous };
}

function prepare(
  root: string,
  name: string,
  content: string,
  append = false,
  eol: LineEnding = '\n',
  header: string | null = null,
  previousContents: readonly string[] = [],
): PreparedChange {
  const { file, stat, previous } = checkDestination(root, name);
  // Git can check the same file out with other line ends, and root Markdown may carry a licence header.
  if (!append && previous !== undefined) {
    const prevLines = lines(previous);
    const strippedPrev = name.endsWith('.md') ? stripLeadingLicenceHeader(prevLines) : prevLines;
    const nextLines = lines(content);
    const same =
      prevLines === nextLines ||
      previousShip.get(name) === sha256(prevLines) ||
      (name.endsWith('.md') && stripLeadingLicenceHeader(prevLines) === nextLines) ||
      (name.endsWith('/agents/openai.yaml') &&
        normalizeYamlText(prevLines) === normalizeYamlText(nextLines));
    if (!same) {
      const matchesEarlier =
        previousContents.some((old) => {
          const oldLines = lines(old);
          return prevLines === oldLines || strippedPrev === oldLines;
        }) || isEarlierSkill(name, previous);
      if (matchesEarlier) {
        const prefix =
          prevLines !== strippedPrev
            ? prevLines.slice(0, prevLines.length - strippedPrev.length)
            : '';
        const write = applyLineEnding(prefix + content, existingLineEnding(previous, eol));
        return { name, file, previous, stat, write, whole: true };
      }
      conflict(name, `review, back up, or remove it, then run ${temraxCommand('init')} again`);
    }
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

function hasSavedRequirements(text: string): boolean {
  try {
    const settings = parseConfig(text);
    return (
      'review' in settings ||
      'qa' in settings ||
      ('evidence' in settings && (settings.evidence?.stack?.checks?.length ?? 0) > 0)
    );
  } catch {
    return true;
  }
}

function prepareConfiguration(
  root: string,
  settings: string,
  stack: string,
  eol: LineEnding = '\n',
  teamMode: TeamCheckMode | null = null,
  extendsSaved = false,
): PreparedChange {
  const { file, stat, previous } = checkDestination(root, 'temrax.config.json');
  if (previous !== undefined && !sameConfiguration(previous, settings)) {
    if (extendsSaved) {
      const write = applyLineEnding(settings, existingLineEnding(previous, eol));
      return { name: 'temrax.config.json', file, previous, stat, write, whole: true };
    }
    const untouchedDefault =
      sameConfiguration(previous, nodeDefaultSettings) ||
      sameConfiguration(previous, pythonDefaultSettings);
    if (stack === COMMAND_STACK && untouchedDefault) {
      const write = applyLineEnding(settings, existingLineEnding(previous, eol));
      return { name: 'temrax.config.json', file, previous, stat, write, whole: true };
    }
    if (teamMode !== null) {
      let existingMode: unknown;
      try {
        existingMode = (JSON.parse(previous) as { teamCheck?: unknown }).teamCheck;
      } catch {
        existingMode = 'invalid';
      }
      if (existingMode !== undefined && existingMode !== teamMode) {
        conflict(
          'temrax.config.json',
          'teamCheck is already set to another mode; edit "teamCheck" in temrax.config.json directly',
        );
      }
      if (
        existingMode === undefined &&
        sameConfiguration(withTeamSwitch(previous, teamMode), settings)
      ) {
        const write = applyLineEnding(settings, existingLineEnding(previous, eol));
        return { name: 'temrax.config.json', file, previous, stat, write, whole: true };
      }
    }
    conflict(
      'temrax.config.json',
      'to change test commands, edit "evidence.stack" on the default branch and keep all other settings.' +
        (hasSavedRequirements(previous)
          ? ''
          : ` Only if you intend to discard all existing settings, delete the file and run ${temraxCommand('init')} again with --test-command and --test-reports.`),
    );
  }
  const write = previous === undefined ? applyLineEnding(settings, eol) : '';
  return { name: 'temrax.config.json', file, previous, stat, write, whole: false };
}

const CONFIGURATION = 'temrax.config.json';
export const CLAUDE_SETTINGS = '.claude/settings.json';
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

/**
 * The files of the skills and where each of them belongs: below its usual folder, or below what a link there
 * leads to. `target` is `null` where the link takes none.
 */
function skillsIn(host: Host, root: string, yamlIndent = '  ') {
  const folders = {
    [CLAUDE_SKILLS]: resolveSkillsFolder(host, root, CLAUDE_SKILLS, AGENTS_SKILLS),
    [AGENTS_SKILLS]: resolveSkillsFolder(host, root, AGENTS_SKILLS, CLAUDE_SKILLS),
  } as const;
  const files = skillFilesFor(yamlIndent).map(({ name, text, previous }) => {
    const usual = name.startsWith(`${CLAUDE_SKILLS}/`) ? CLAUDE_SKILLS : AGENTS_SKILLS;
    const found = folders[usual];
    const target =
      found.kind === 'default'
        ? name
        : found.kind === 'follow'
          ? posix.join(found.folder, name.slice(usual.length + 1))
          : null;
    return { name, text, previous, usual, target };
  });
  return { folders, files };
}

/** The settings with our restrictions, or `null` when somebody has to add them by hand. */
function prepareSettings(
  root: string,
  eol: LineEnding = '\n',
  jsonIndent = '  ',
  jsonPrintWidth: number | null = null,
  tabWidth = 2,
) {
  const stat = lstatSync(join(root, CLAUDE_SETTINGS), { throwIfNoEntry: false });
  if (!stat)
    return prepare(
      root,
      CLAUDE_SETTINGS,
      formatProjectJson({ permissions: { deny } }, jsonIndent, jsonPrintWidth, tabWidth),
      false,
      eol,
    );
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
      ? readInstruction(join(root, name), name)
      : null;
  const linked = target?.replace(/^\.[\\/]/u, '') === other;
  return linked && lstatSync(join(root, other), { throwIfNoEntry: false })?.isFile() ? other : name;
}

export function onPath(host: Pick<Host, 'environment' | 'platform'>, name: string) {
  return programOnPath(host, name) !== undefined;
}

/** For discovery and diagnostics only. A project can supply this program. */
export function programOnPath(host: Pick<Host, 'environment' | 'platform'>, name: string) {
  const dirs = (host.environment.PATH ?? '')
    .split(delimiter)
    .filter((p) => isAbsolute(p) && !/(?:^|[\\/])node_modules(?:[\\/]|$)/iu.test(p));
  const names = host.platform === 'win32' ? [name + '.exe', name + '.cmd'] : [name];
  return installedProgram(dirs.flatMap((dir) => names.map((file) => join(dir, file))));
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

/** The file that holds the procedure, and those that import it for a client that reads another one. */
function instructionsIn(host: Host, root: string, clients: readonly string[]) {
  const agents = instructionFile(host.platform, root, 'AGENTS.md');
  const claude = instructionFile(host.platform, root, 'CLAUDE.md');
  // An import in a fenced example does not lead back to CLAUDE.md.
  let fence = '';
  const importsClaude = lines(checkDestination(root, agents).previous ?? '')
    .split('\n')
    .some((line) => {
      const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
      if (marker) {
        if (!fence) fence = marker;
        else if (marker.startsWith(fence) && line.trim() === marker) fence = '';
      }
      return !fence && /^[ \t]*@(?:\.[\\/])?CLAUDE\.md[ \t]*$/u.test(line);
    });
  const imports = [
    ...(claude === agents || importsClaude ? [] : [{ name: claude, text: '@AGENTS.md' }]),
    ...(needsGeminiImport(root, clients, agents)
      ? [{ name: GEMINI_FILE, text: '@./AGENTS.md' }]
      : []),
  ];
  return { agents, imports };
}

const installedClients = (host: Host) =>
  ['claude', 'codex', 'agy', 'gemini'].filter((name) => onPath(host, name));

/**
 * Every file of the setup in this project, whoever wrote it first. Setup and each command that names its files
 * read them here, so none of them can miss one.
 */
export function setupFilesIn(
  host: Host,
  root: string,
  paths: readonly string[],
  commands: readonly TestCommandConfig[],
): readonly string[] {
  return setupCandidates(host, root, commands).filter(
    (name) => name !== GITIGNORE || newToolLines(host, root, paths, textIn(root)).length > 0,
  );
}

function setupCandidates(
  host: Host,
  root: string,
  commands: readonly TestCommandConfig[],
): readonly string[] {
  const { agents, imports } = instructionsIn(host, root, installedClients(host));
  const names = [
    ...['temrax.config.json', agents, ...imports.map(({ name }) => name)],
    CLAUDE_SETTINGS,
    ...skillsIn(host, root).files.flatMap(({ target }) => target ?? []),
    ...helpersOf(commands),
    GITIGNORE,
  ];
  const isThere = (name: string) => lstatSync(join(root, name), { throwIfNoEntry: false });
  return [...new Set(names)].filter(
    // Settings that setup cannot read stay as somebody else has them.
    (name) => isThere(name) && (name !== CLAUDE_SETTINGS || prepareSettings(root) !== null),
  );
}

/**
 * Those of `names` with a change that setup did not make, by what Git would commit. A file is none of them only when the
 * working copy is the committed version or exactly what setup makes of it, and nothing else is staged. Setup itself
 * does the work, in a folder of its own. Where it cannot, the file is one of them. The configuration is judged as the
 * calling command leaves it: `edited`, which has to be what `edit` makes of the version of setup or of the last commit.
 */
export async function foreignChangesIn(
  host: Host,
  root: string,
  files: Parameters<typeof detectProjectStyle>[2],
  names: readonly string[],
  commands: readonly TestCommandConfig[],
  { edited, edit }: { readonly edited: string; readonly edit: (text: string) => string | null },
): Promise<readonly string[]> {
  const own = names.includes(CONFIGURATION) ? await ownSettings(host, root) : null;
  const style = detectProjectStyle(host, root, files);
  const { eol, licenceHeader } = style;
  const formattedOwn =
    own === null
      ? null
      : formatProjectJson(
          JSON.parse(own.settings),
          style.jsonIndent,
          style.jsonPrintWidth,
          style.yamlIndent.length,
        );
  const { agents, imports } = instructionsIn(host, root, installedClients(host));
  const work = mkdtempSync(join(tmpdir(), 'temrax-init-'));
  // The project has a folder of its own there, since a file of it can have any name.
  const trial = join(work, 'project');
  mkdirSync(trial);
  const git = (...args: string[]) => runGit(host, root, args);
  const toolLines = newToolLines(host, root, files.paths, textIn(root)).toSorted();
  const makes = new Map<string, () => PreparedChange | string | null>([
    [CONFIGURATION, () => own && prepareConfiguration(trial, formattedOwn!, own.stack, eol)],
    [agents, () => prepareProcedure(trial, agents, eol, licenceHeader)],
    [
      CLAUDE_SETTINGS,
      () =>
        prepareSettings(
          trial,
          eol,
          style.jsonIndent,
          style.jsonPrintWidth,
          style.yamlIndent.length,
        ),
    ],
    [GITIGNORE, () => ignoreChange(trial, toolLines, eol, false)],
    ...imports.map(
      ({ name, text }) =>
        [name, () => prepare(trial, name, text, true, eol, licenceHeader)] as const,
    ),
    ...[
      ...skillsIn(host, root, style.yamlIndent).files.map(({ target, text }) => ({
        name: target,
        text,
      })),
      ...cmakeScripts(commands),
      ...unittestScripts(commands),
      ...nextestProfiles(commands, []),
    ].flatMap(({ name, text }) =>
      name === null ? [] : [[name, () => prepare(trial, name, text, false, eol)] as const],
    ),
  ]);
  /** Each file by its name with `<mode> <what Git stores>`, once more for every version that waits to be joined. */
  const entriesOf = (list: string | null) =>
    (list ?? '').split('\0').flatMap((entry) => {
      const [, mode, id, name] =
        /^(\d+) (?:\w+ )?([0-9a-f]{40,64})(?: \d)?\t([\s\S]+)$/u.exec(entry) ?? [];
      return name === undefined ? [] : [{ name, mode: mode!, id: id! }];
    });
  // A folder above a file can be a file in the last commit or in the index, and a file a folder.
  const above = [...new Set(names.flatMap((name) => foldersAbove(name)))];
  const committed = entriesOf(git('ls-tree', '-z', 'HEAD', '--', ...names, ...above));
  const isLoose = git('config', '--type=bool', 'core.ignoreCase')?.trim() === 'true';
  const staged = entriesOf(
    git(
      ...(isLoose ? ['--icase-pathspecs'] : []),
      'ls-files',
      '--stage',
      '-z',
      '--',
      ...names,
      ...above,
    ),
  );
  const isNamed = (entry: { name: string }, name: string) =>
    isLoose ? entry.name.toLowerCase() === name.toLowerCase() : entry.name === name;
  const regular = names.filter((name) =>
    lstatSync(join(root, name), { throwIfNoEntry: false })?.isFile(),
  );
  // The same as `git add` would store, with the line ends that it sets.
  const stored =
    regular.length === 0 ? [] : (git('hash-object', '--', ...regular) ?? '').split('\n');
  const prefix = git('rev-parse', '--show-prefix')?.trim() ?? '';
  const hasModes =
    host.platform !== 'win32' && git('config', '--type=bool', 'core.fileMode')?.trim() !== 'false';
  const storedAs = (name: string, file: string) =>
    git('hash-object', `--path=${name}`, '--', file)?.trim() ?? null;
  /** Lets setup work on the committed version, and gives the file, or `null` where setup stops. */
  const madeOf = (name: string, isCommitted: boolean) => {
    const file = join(trial, name);
    if (isCommitted) {
      const text = git('cat-file', '--filters', `HEAD:${prefix}${name}`);
      if (text === null) return null;
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
      // A committed configuration belongs to the project. Setup never changes it.
      if (name === CONFIGURATION) return file;
    }
    try {
      const change = makes.get(name)?.() ?? null;
      if (change === null || typeof change === 'string') return null;
      if (change.write) writeChange(change);
      return file;
    } catch (error) {
      if (error instanceof CliRefusal) return null;
      throw error;
    }
  };
  /** Whether Git stores the same for two files under this name. */
  const isSame = (name: string, one: string, other: string) =>
    readFileSync(one).equals(readFileSync(other)) || storedAs(name, one) === storedAs(name, other);
  const isForeign = (name: string) => {
    const now = stored[regular.indexOf(name)];
    if (!now) return true;
    const isAbove = (entry: { name: string }) => foldersAbove(name).includes(entry.name);
    if (committed.some((entry) => isAbove(entry) && entry.mode !== '040000')) return true;
    if (staged.some((entry) => isAbove(entry) || entry.name.startsWith(`${name}/`))) return true;
    const old = committed.find((entry) => entry.name === name);
    const waiting = staged.filter((entry) => isNamed(entry, name));
    // The same file under a name in other letters.
    if (waiting.some((entry) => entry.name !== name)) return true;
    const mode = old?.mode ?? '100644';
    const inWork = hasModes
      ? lstatSync(join(root, name)).mode & 0o100
        ? '100755'
        : '100644'
      : mode;
    // `git add` would replace another version that somebody staged, or bring back a file taken out of the index.
    if (waiting.length > 1 || (old && waiting.length === 0)) return true;
    if ([inWork, waiting[0]?.mode ?? mode].some((other) => other !== mode)) return true;
    if (name !== CONFIGURATION) {
      if (waiting.some(({ id }) => id !== old?.id && id !== now)) return true;
      if (now === old?.id) return false;
      const made = madeOf(name, old !== undefined);
      return made === null || !isSame(name, join(root, name), made);
    }
    const made = madeOf(name, old !== undefined);
    const text = made === null ? null : edit(readFileSync(made, 'utf8'));
    if (made === null || text === null) return true;
    const [left, right] = [join(work, 'edited'), join(work, 'expected')];
    writeFileSync(left, edited);
    writeFileSync(right, text);
    // The command writes the file anew, so `git add` replaces what is staged, the version in the folder included.
    const known = [old?.id, storedAs(name, made), storedAs(name, left)];
    if (waiting.some(({ id }) => !known.includes(id))) return true;
    return !isSame(name, left, right);
  };
  try {
    return names.filter(isForeign);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** The configuration that setup writes here without options, or `null` where it stops. */
async function ownSettings(host: Host, root: string) {
  try {
    return await stackSettings(host, root, parseOptions([], COMMAND_OPTIONS), true);
  } catch (error) {
    if (error instanceof CliRefusal) return null;
    throw error;
  }
}

/** `a` and `a/b` for `a/b/c`. */
const foldersAbove = (name: string) =>
  name
    .split('/')
    .slice(0, -1)
    .map((_, at, parts) => parts.slice(0, at + 1).join('/'));

function stackOf(root: string) {
  const has = (file: string) => lstatSync(join(root, file), { throwIfNoEntry: false })?.isFile();
  const node = has('package.json');
  const python = has('pyproject.toml') || has('pytest.ini') || has('requirements.txt');
  return node && python ? 'mixed' : python ? 'python' : node ? 'node' : 'unknown';
}

function phpAndNodeChoice(
  paths: readonly string[],
  stack: string,
  commands: readonly TestCommandConfig[],
) {
  if (!paths.includes('composer.json') || !paths.includes('package.json')) return null;
  const php = commands.some(({ tool }) => tool === 'php' || tool === 'composer');
  const node =
    stack === 'node' || commands.some(({ tool }) => /^(?:node|npm|npx|pnpm|yarn|bun)$/u.test(tool));
  const found = 'Found package.json and composer.json.';
  if (php && node) return found + ' Setup includes both Node and PHP commands.';
  if (!php && !node) return null;
  const sample = php
    ? '{"name":"node","tool":"npx","args":["--no-install","jest","--ci","--json","--outputFile={reports}/jest.json"],"format":"jest-json","reports":[{"files":"{reports}/jest.json"}]}'
    : '{"name":"phpunit","tool":"php","args":["vendor/bin/phpunit","--do-not-cache-result","--log-junit","{reports}/phpunit.xml"],"format":"junit-xml","reports":[{"files":"{reports}/phpunit.xml"}]}';
  const where =
    stack === 'node'
      ? 'use schemaVersion 10 or later, set evidence.stack.adapter to "command" in temrax.config.json, list each suite under evidence.stack.commands, and move any evidence.stack.checks entries into evidence.stack.commands because command setup does not accept it'
      : 'add an entry for your runner under evidence.stack.commands in temrax.config.json';
  const choice = php
    ? `Setup selected PHP. To include Node tests as well, ${where}, for example: ${sample}.`
    : `Setup selected Node. To include PHP tests as well, ${where}, for example: ${sample}.`;
  return [found, choice, 'Include every suite you need and keep all other settings.'].join(' ');
}

/** The text of an ordinary file of the project, or `null`. */
const textIn = (root: string) => (path: string) => {
  const file = join(root, path);
  return lstatSync(file, { throwIfNoEntry: false })?.isFile() ? readFileSync(file, 'utf8') : null;
};

// A competing lockfile says which package manager was chosen, not that a suite was skipped.
const isLockNotice = ({ technology, reason }: TestsNotRun) =>
  technology === 'JavaScript' && /^is a competing (?:member )?lockfile\b/u.test(reason);

const SECONDARY_NOT_RUN =
  /^(?:runs the same tests with other settings|runs interactive or debug mode|runs browser or end-to-end tests|has (?:a )?separate |defines Python tests outside pytest collection patterns|has its own pytest configuration|shows no execution for )/u;

function notRunTier({ reason }: TestsNotRun): 0 | 1 | 2 {
  if (reason.startsWith('could not be configured automatically:')) return 0;
  if (SECONDARY_NOT_RUN.test(reason)) return 2;
  return 1;
}

/**
 * When the default twenty-entry summary will omit entries, show one entry per distinct
 * technology across all tiers first (keeping explicit refusals at the front) before repeating
 * any technology, then fill remaining slots tier by tier round-robin across technologies.
 */
function prioritizeNotRun(items: readonly TestsNotRun[]): readonly TestsNotRun[] {
  const locks = items.filter(isLockNotice);
  const suites = items.filter((item) => !isLockNotice(item));
  const tiers: [TestsNotRun[], TestsNotRun[], TestsNotRun[]] = [[], [], []];
  for (const item of suites) tiers[notRunTier(item)].push(item);
  const ordered: TestsNotRun[] = [...locks];
  const seenTech = new Set<string>();
  const remaining: [TestsNotRun[], TestsNotRun[], TestsNotRun[]] = [[], [], []];
  for (let tierIndex = 0; tierIndex < tiers.length; tierIndex += 1) {
    for (const item of tiers[tierIndex]!) {
      if (!seenTech.has(item.technology)) {
        seenTech.add(item.technology);
        ordered.push(item);
      } else {
        remaining[tierIndex]!.push(item);
      }
    }
  }
  for (const tier of remaining) {
    const queues = new Map<string, TestsNotRun[]>();
    for (const item of tier) {
      const list = queues.get(item.technology) ?? [];
      list.push(item);
      queues.set(item.technology, list);
    }
    const lists = [...queues.values()];
    for (let index = 0; ; index += 1) {
      let pushed = false;
      for (const list of lists) {
        const entry = list[index];
        if (entry === undefined) continue;
        ordered.push(entry);
        pushed = true;
      }
      if (!pushed) break;
    }
  }
  return ordered;
}

class SetupRefusal extends CliRefusal {
  readonly notRun: readonly TestsNotRun[];
  constructor(code: string, message: string, notRun: readonly TestsNotRun[]) {
    super(code, message);
    this.notRun = notRun;
  }
}

function notRunLines(items: readonly TestsNotRun[], refused = false) {
  const locks = items.filter(isLockNotice);
  const lines = items
    .filter((item) => !isLockNotice(item))
    .map(
      ({ technology, folder, file, reason }) =>
        `${technology} ${reason.endsWith(NO_COMMAND_OF_ITS_OWN) ? `in "${folder}":` : `tests in "${folder}" do not run:`} "${file}" ${reason}${reason.endsWith('.') ? '' : '.'}`,
    );
  if (refused && locks.length > 1) lines.push(`Found ${locks.length} competing lockfiles.`);
  else if (locks.length === 1)
    lines.push(
      `Ignored competing lockfile "${locks[0]!.file}". Keep only the lockfile for the package manager you use.`,
    );
  else if (locks.length > 1)
    lines.push(
      `Ignored ${locks.length} competing lockfiles. Run temrax init --json for the paths.`,
    );
  return lines;
}

const placeOf = ({ preset, folder }: FoundProject) =>
  `${preset.title} in ${folder === '.' ? 'the repository root' : `"${folder}"`}`;

interface Observation {
  readonly project: FoundProject;
  readonly answer: PresetAnswer;
}

/** Compare what runs, independently of the owner's names, ordering and extra commands. */
function unconfiguredCommands(
  observed: readonly Observation[],
  configured: readonly TestCommandConfig[],
) {
  const invocation = ({ tool, cwd = '.', args = [] }: TestCommandConfig) =>
    JSON.stringify([cwd, tool, args]);
  const existing = new Set(configured.map(invocation));
  const missing: string[] = [];
  for (const { project, answer } of observed) {
    if (typeof answer === 'string' || !['Python', 'Ruby'].includes(project.preset.title)) continue;
    for (const command of answer.commands) {
      const cwd = command.cwd ?? project.folder;
      if (existing.has(invocation({ ...command, cwd }))) continue;
      const selection =
        command.args?.at(-2) === UNITTEST_SCRIPT ? ' with default test discovery' : '';
      missing.push(`"${command.name}" (${command.tool}) in "${cwd}"${selection}`);
    }
  }
  return missing.length
    ? [
        `The existing settings leave these commands unconfigured: ${missing.join(', ')}. Review "evidence.stack.commands" in temrax.config.json.`,
      ]
    : [];
}

/** A previously installed Python adapter still runs root pytest, without the proposed commands. */
function retainedPython(observed: readonly Observation[], setup: CommandSetup) {
  let standard = false;
  const notCovered = new Map<string, NotCovered>();
  const add = (item: NotCovered) => notCovered.set(`${item.technology}\0${item.folder}`, item);
  for (const { project, answer } of observed) {
    if (typeof answer === 'string') continue;
    const technology = project.preset.title;
    if (technology === 'Python' && project.folder === '.' && answer.keepAdapter !== false)
      standard = true;
    for (const command of answer.commands) {
      const folder = command.cwd ?? project.folder;
      if (technology !== 'Python' || folder !== '.') add({ technology, folder });
    }
    if (answer.commands.length === 0 || technology === 'Python') {
      for (const path of answer.withoutTests ?? [])
        add({ technology, folder: posix.join(project.folder, path) });
    }
  }
  if (standard) return { notCovered: [...notCovered.values()], presetNotes: [] };
  const unused = setup.commands.map(
    ({ name, tool, cwd = '.' }) => `"${name}" (${tool}) in "${cwd}"`,
  );
  return {
    notCovered: [...notCovered.values()],
    presetNotes: [
      `The existing Python adapter runs pytest at the repository root. It leaves these commands unconfigured: ${unused.join(', ')}.`,
    ],
  };
}

/** The commands of the presets, and the tests they see but do not start. */
function recognized(
  root: string,
  paths: readonly string[],
  adapter: 'node' | 'python' | null,
  host: Host,
  /** What the presets answer. A caller that gets a refusal still sees what was found. */
  observed: Observation[] = [],
) {
  const notRun: TestsNotRun[] = [];
  const realRoot = realpathSync.native(root);
  const readMarker = (path: string): string | null => {
    try {
      const file = join(realRoot, ...path.split('/'));
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > 256 * 1024) return null;
      const between = relative(realRoot, realpathSync.native(file));
      if (between.startsWith('..') || isAbsolute(between)) return null;
      return readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  };
  const inferred = new Set<TestsNotRun>();
  const rules = new Set(paths.filter((path) => posix.basename(path) === '.gitignore'));
  const ignored = new Map<string, boolean>();
  const isIgnored = (folder: string, name: string, candidates: () => readonly string[]) => {
    const path = posix.join(folder, name);
    if (!ignored.has(path)) {
      const pending = new Set(candidates().map((file) => posix.join(folder, file)));
      const names = [...pending].filter((file) => !ignored.has(file));
      for (const file of names) ignored.set(file, false);
      for (const file of ignoredFiles(host, root, names, rules)) ignored.set(file.name, true);
    }
    return ignored.get(path)!;
  };
  const tracked = notingNotRun(findProjects(paths, readMarker), notRun, inferred).map(
    (entry): FoundProject => ({
      folder: entry.folder,
      preset: {
        ...entry.preset,
        commands: (project) => {
          const answer = entry.preset.commands(
            rules.size
              ? {
                  ...project,
                  ignored: (path, candidates) => isIgnored(entry.folder, path, candidates),
                }
              : project,
          );
          observed.push({ project: entry, answer });
          return answer;
        },
      },
    }),
  );
  try {
    const result = recognizedCommands(root, paths, adapter, tracked);
    const extraNotRun = result.notRun ?? [];
    const coveredByExtra = (item: TestsNotRun) =>
      extraNotRun.some(
        (extra) =>
          extra.technology === item.technology &&
          (extra.folder === '.' ||
            item.folder === extra.folder ||
            item.folder.startsWith(`${extra.folder}/`)),
      );
    return {
      setup: result.setup,
      ...(result.setup ? { observed } : {}),
      notCovered: result.notCovered,
      notes: result.notes,
      // A refusal can explain an inferred gap, but a selected suite still needs its own filter notice.
      notRun: [
        ...notRun.filter((item) => !inferred.has(item) || !coveredByExtra(item)),
        ...extraNotRun,
      ],
      ...(adapter === 'python' && result.setup
        ? { retained: retainedPython(observed, result.setup) }
        : {}),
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
      const targetFolder = observed.length === 1 ? observed[0]!.project.folder : '.';
      const hint =
        titles.length === 1
          ? titles[0] === '.NET'
            ? (dotnetMtpHint(root, targetFolder, paths, notRun) ?? hintForTechnology('.NET'))
            : hintForTechnology(titles[0]!)
          : generalCommandHint();
      const commandHint = inFolder(hint, targetFolder);
      // The preset found tests. Keep its setup instructions, without a second command
      // that omits the converter or suggests swift test for an Xcode target.
      if (notRun.length > 0 && withoutTests.length === 0) {
        const steps = notRunLines(notRun, true);
        const hasSetup = notRun.some(
          ({ technology }) => technology === 'Dart or Flutter' || technology === 'Elixir',
        );
        if (!hasSetup)
          steps.unshift(
            titles[0] === 'Swift'
              ? 'Give the Xcode test command with --test-command and its JUnit XML report with --test-reports. If your build writes an Xcode result bundle, convert it to JUnit XML first.'
              : commandHint,
          );
        throw new SetupRefusal(error.code, steps.join(' '), notRun);
      }
      const base = `Found ${places}, but no test${folders ? ' in ' + folders : ''}. Add a test and run "${temraxCommand('init')}" again, or ${lowercaseFirst(commandHint)}`;
      const parts = notRun.length > 0 ? [base, ...notRunLines(notRun, true)] : [base];
      throw new SetupRefusal(error.code, parts.join(' '), notRun);
    }
    if (notRun.length === 0) throw error;
    throw new SetupRefusal(
      error.code,
      [error.message, ...notRunLines(notRun, true)].join(' '),
      notRun,
    );
  }
}

/**
 * Check the saved project before discovery or explicit commands can select a replacement.
 * Keep the upgrade advice for colleagues whose Temrax cannot read the team's version.
 */
function checkExistingConfiguration(root: string): void {
  const { previous } = checkDestination(root, CONFIGURATION);
  if (previous === undefined) return;
  let config;
  try {
    config = resolveConfig({ project: previous });
  } catch (error) {
    if (!(error instanceof ConfigRefusal)) throw error;
    if (error.code === 'unsupported_version') {
      conflict(
        CONFIGURATION,
        'this version of Temrax does not support its schemaVersion; upgrade Temrax to the version this repository uses instead of editing or deleting the file',
      );
    }
    const advice =
      !error.issue && error.code === 'invalid_document' ? ' Check for duplicate JSON keys.' : '';
    conflict(
      CONFIGURATION,
      `Correct the configuration (${error.code}) and retry.${advice}`,
      error.issue,
    );
  }

  // The same settings checks as checkedBase, applied to the working copy before any writes.
  const { store, stack } = evidenceSettings(config);
  if (store.destination !== 'local')
    conflict(CONFIGURATION, 'store_unsupported. Set evidence.store.destination to "local".');
  if (!isInstalledStack(stack.adapter))
    conflict(CONFIGURATION, 'adapter_unknown. Choose an installed evidence.stack.adapter.');
  const checks = stack.checks ?? [];
  if (stack.adapter !== 'node' && checks.length > 0)
    conflict(
      CONFIGURATION,
      'checks_unsupported. Only the node adapter supports evidence.stack.checks.',
    );
  const problem = settingsProblem(stack);
  if (problem) {
    const advice =
      problem.stop === 'format_unknown'
        ? 'Choose a supported report format in evidence.stack.commands.'
        : problem.detail['reason'] === 'exit_code_requires_stdout'
          ? 'Format "exit-code" requires "reports": "stdout" in evidence.stack.commands.'
          : stack.adapter === COMMAND_STACK
            ? 'Add a test command to evidence.stack.commands.'
            : 'Use evidence.stack.commands and environment only with the command adapter.';
    conflict(CONFIGURATION, `${problem.stop}. ${advice}`);
  }
  if (checks.length > 0) {
    const unavailable = checkProblem(root, checks);
    if (unavailable) {
      const required = checks.map((kind) => {
        const tool = projectTools[kind === 'lint' || kind === 'format' ? kind : 'compiler'];
        return `${kind} (${tool.package})`;
      });
      conflict(
        CONFIGURATION,
        `Required checks unavailable for ${required.join(', ')}. ${unavailable.hint}`,
      );
    }
  }
}

/**
 * The project's configuration when it already uses the root's built-in adapter (`node` or `python`)
 * with single-user required verification and gate (for example a `schemaVersion: 9` setup from
 * Temrax 1.0.0). Repeat `temrax init` without `--test-command` leaves that configuration alone,
 * matching `ownCommands`.
 */
function ownBuiltIn(root: string, adapter: 'node' | 'python' | null): string | null {
  if (adapter === null) return null;
  const file = join(root, 'temrax.config.json');
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1) return null;
  const text = readFileSync(file, 'utf8');
  try {
    const config = resolveConfig({ project: text });
    const { stack, verify } = evidenceSettings(config);
    return stack.adapter === adapter &&
      operationSettings(config).mode === 'single-user' &&
      verify.effectLevel === 'required' &&
      mergeGovernanceSettings(config).gate.effectLevel === 'required'
      ? text
      : null;
  } catch (error) {
    if (error instanceof ConfigRefusal) return null;
    throw error;
  }
}

/** Compare invocations, not labels. A custom command may cover more than its name suggests. */
function unmatchedSuites(
  setup: CommandSetup | null,
  configured: readonly TestCommandConfig[],
  builtIn: ReadonlySet<string> = new Set(),
) {
  if (!setup) return null;
  const missing = setup.commands.filter(
    ({ tool, args, cwd = '.', name }) =>
      !(cwd === '.' && builtIn.has(name)) &&
      !configured.some(
        (command) =>
          command.tool === tool &&
          (command.cwd ?? '.') === cwd &&
          isDeepStrictEqual(command.args ?? [], args ?? []),
      ),
  );
  if (!missing.length) return null;
  const names = missing.map(({ name, cwd }) => (cwd ? `${name} in "${cwd}"` : name));
  const tools = [...new Set(missing.map(({ tool }) => tool))];
  return {
    missing,
    message: `No matching test command in the existing setup for ${names.join(', ')}. For custom commands, use schemaVersion 10 or later and set evidence.stack.adapter to "command" in temrax.config.json on the default branch. Include all test commands and reports. Keep the review rules and other settings.`,
    hint: `Check whether your current commands already run the tests that use ${tools.join(', ')}.`,
  };
}

/**
 * What the automatic setup would have run or has found, and the named commands do not repeat. The
 * look at the project never stops a setup that names its own commands.
 */
function replacedSetup(
  root: string,
  adapter: 'node' | 'python' | null,
  look: (observed: Observation[]) => ReturnType<typeof recognized>,
  configured: readonly TestCommandConfig[],
) {
  const seen: Observation[] = [];
  const place = (name: string, folder = '.') => `${name} in "${folder}"`;
  const replaced: string[] = [];
  let found: string[];
  let left: readonly TestsNotRun[] = [];
  try {
    const { setup, notRun } = look(seen);
    // A kept adapter has no commands of its own, but the presets name what it runs.
    const commands =
      setup?.commands ??
      seen.flatMap(({ project: { folder }, answer }) =>
        typeof answer === 'string'
          ? []
          : answer.commands.map((command) => ({ ...command, cwd: command.cwd ?? folder })),
      );
    const missing = unmatchedSuites({ commands, environment: [] }, configured)?.missing ?? [];
    replaced.push(...missing.map(({ name, cwd }) => place(name, cwd)));
    // The Node adapter checks the types as well.
    if (setup === null && adapter === 'node') {
      const checks = checkSteps({ root, required: [], workspaces: projectWorkspaces(root) });
      if (checks.outcome === 'found')
        for (const { command } of checks.steps)
          replaced.push(place('the type check', posix.dirname(command.args.at(-1)!)));
    }
    left = notRun.filter((item) => !isLockNotice(item));
    found = left.map(({ technology, folder }) => place(technology, folder));
  } catch (error) {
    if (error instanceof SetupRefusal) left = error.notRun.filter((item) => !isLockNotice(item));
    found = [
      ...seen
        .filter(({ answer }) => typeof answer === 'string' || answer.commands.length > 0)
        .map(({ project: { preset, folder } }) => place(preset.title, folder)),
      ...left.map(({ technology, folder }) => place(technology, folder)),
    ];
  }
  // A launcher of the project can check more than the tests behind it, so the note names the script.
  const scripts = seen.flatMap(({ project: { preset, folder }, answer }) =>
    typeof answer === 'string' &&
    preset.title === 'JavaScript' &&
    scriptsOf(readManifest(textIn(root), posix.join(folder, 'package.json')))['test']
      ? [folder]
      : [],
  );
  found = found.filter((item) => !scripts.some((folder) => item === place('JavaScript', folder)));
  const listed = (items: readonly string[]) => [...new Set(items)].join(', ');
  return {
    replacedNote:
      replaced.length + found.length + scripts.length === 0
        ? null
        : [
            'Your command replaces the automatic setup.',
            ...(replaced.length > 0 ? [`That would have run ${listed(replaced)}.`] : []),
            ...(scripts.length > 0
              ? [
                  `It takes the place of ${listed(scripts.map((folder) => place('the script "test"', folder)))}, which Temrax cannot read.`,
                ]
              : []),
            ...(found.length > 0 ? [`Temrax also found tests of ${listed(found)}.`] : []),
            'Check that it also runs these tests.',
          ].join(' '),
    notRun: left,
  };
}

const sameCall = (one: TestCommandConfig, other: TestCommandConfig) =>
  one.tool === other.tool &&
  (one.cwd ?? '.') === (other.cwd ?? '.') &&
  isDeepStrictEqual(one.args ?? [], other.args ?? []);

/** The folder, the program and its first word, such as "mix test" in "api", whatever the options. */
const programOf = ({ tool, cwd = '.', args = [] }: TestCommandConfig) =>
  JSON.stringify([cwd, tool, args.find((word) => !word.startsWith('-'))]);

const sameReports = (one: TestCommandConfig, other: TestCommandConfig) =>
  one.format === other.format && isDeepStrictEqual(one.reports, other.reports);

/** The planned commands and behind them the named ones that are not among them yet. */
function withAdded(planned: CommandSetup, named: CommandSetup): CommandSetup {
  const commands = [...planned.commands];
  for (const command of named.commands) {
    const known = commands.find((other) => sameCall(other, command));
    if (!known) commands.push({ ...command, name: unused(command.name, commands) });
    // A second report of the same call must not be dropped as if it were read already.
    else if (!sameReports(known, command))
      throw new CliRefusal(
        'init_conflict',
        `The setup already runs this command as "${known.name}" and reads another report or format from it. Nothing was changed. Give all reports of one command in its entry "${known.name}" under "evidence.stack.commands" in temrax.config.json.`,
      );
  }
  return {
    ...planned,
    commands,
    environment: [...new Set([...planned.environment, ...named.environment])],
  };
}

/** The saved configuration with another command list. Every other setting stays as it is. */
function extended(saved: string, { commands, environment }: CommandSetup): string {
  const config = JSON.parse(saved);
  const stack = {
    ...config.evidence.stack,
    commands,
    ...(environment.length > 0 ? { environment } : {}),
  };
  return json({
    ...config,
    schemaVersion: Math.max(config.schemaVersion, 10),
    evidence: { ...config.evidence, stack },
  });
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
  /** As if no configuration were there. */
  isFresh = false,
  recognize: typeof recognized = recognized,
) {
  if (!isFresh) checkExistingConfiguration(root);
  const own = stackOf(root);
  // The built-in Node verifier still reads package.json with strict JSON.parse.
  if (own === 'node' && textIn(root)('package.json')?.startsWith('\uFEFF'))
    throw new CliRefusal(
      'stack_unsupported',
      'Node verification cannot read package.json with a leading UTF-8 byte order mark (BOM). Save it as UTF-8 without the BOM and run temrax init again.',
    );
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
    origin?: { readonly fromCaller?: boolean; readonly hint?: string },
  ) => {
    checkCommitted(commands, committed);
    const stack = {
      adapter: COMMAND_STACK,
      commands,
      ...(environment.length > 0 ? { environment } : {}),
    };
    const settings = json({ ...withStack(stack), schemaVersion: 10 });
    checkCommands(settings, origin);
    return {
      stack: COMMAND_STACK,
      settings,
      commands,
      notCovered: withoutTests,
      presetNotes,
    };
  };

  const named = namedCommands(options, files);
  if (options.flag('--add')) {
    if (!named) throw new CliRefusal('missing_option', 'option --add needs --test-command');
    const kept = ownCommands(root);
    if (kept === null && textIn(root)(CONFIGURATION) !== null)
      conflict(
        CONFIGURATION,
        'it has no list of test commands that --add can extend. Nothing was changed.',
      );
    const before = kept === null ? null : evidenceSettings(resolveConfig({ project: kept })).stack;
    let found: ReturnType<typeof recognized> | null = null;
    try {
      found = recognize(root, paths, adapter, host);
    } catch (error) {
      // The saved commands stand for themselves, also where the automatic setup would stop.
      if (before === null || !(error instanceof CliRefusal)) throw error;
    }
    const planned = before
      ? { commands: commandsOf(before), environment: before.environment ?? [] }
      : found?.setup;
    if (!planned)
      throw new CliRefusal(
        'init_conflict',
        `Temrax sets this project up without a list of test commands, so --add has nothing to extend. Nothing was changed. Name every suite of the project in one setup, each with --test-command, --test-reports and --test-folder.`,
      );
    const setup = withAdded(planned, named);
    const added = withCommands(setup, [], { fromCaller: true });
    // A notice goes when the finished plan holds its command, or one of the owner for the same program.
    const automatic = found?.setup?.commands ?? [];
    const own = setup.commands.filter((one) => !automatic.some((other) => sameCall(one, other)));
    const runs = (command: TestCommandConfig) =>
      setup.commands.some((other) => sameCall(other, command)) ||
      own.some((other) => programOf(other) === programOf(command));
    const isCovered = ({ reason }: TestsNotRun) =>
      examplesIn(reason).some(({ words }) => {
        try {
          const example = namedCommands(parseOptions(words, COMMAND_OPTIONS), files);
          return example?.commands.every(runs);
        } catch (error) {
          if (error instanceof CliRefusal) return false;
          throw error;
        }
      });
    return {
      ...added,
      ...(kept === null
        ? {
            profiles: [
              ...nextestProfiles(setup.commands, paths),
              ...cmakeScripts(setup.commands),
              ...unittestScripts(setup.commands),
            ],
          }
        : { settings: extended(kept, setup) }),
      notRun: (found?.notRun ?? []).filter((item) => !isCovered(item)),
      extendsSaved: kept !== null,
      files,
    };
  }
  if (named)
    return {
      ...withCommands(named, [], { fromCaller: true }),
      ...replacedSetup(
        root,
        adapter,
        (seen) => recognize(root, paths, adapter, host, seen),
        named.commands,
      ),
      files,
    };
  const kept = isFresh ? null : ownCommands(root);
  if (kept) {
    // A script that its command needs comes back when it is gone. One that is there stays as it is.
    const { stack } = evidenceSettings(resolveConfig({ project: kept }));
    const configured = commandsOf(stack);
    const profiles = unittestScripts(configured).filter(
      ({ name }) => !lstatSync(join(root, name), { throwIfNoEntry: false }),
    );
    const saved = { ...standard, stack: COMMAND_STACK, settings: kept, files, profiles };
    try {
      const {
        setup,
        notes: presetNotes,
        notRun,
        observed = [],
      } = recognize(root, paths, adapter, host);
      const extraNotes = unconfiguredCommands(observed, configured);
      const existing = { ...saved, presetNotes: extraNotes };
      if (setup && isDeepStrictEqual(configured, setup.commands)) {
        return {
          ...existing,
          presetNotes: [...new Set([...extraNotes, ...presetNotes])],
          notCovered: setup.withoutTests ?? [],
          notRun,
          coverageNote: unmatchedSuites(setup, configured),
        };
      }
      return { ...existing, coverageNote: unmatchedSuites(setup, configured) };
    } catch (error) {
      if (!(error instanceof CliRefusal)) throw error;
      if (error.code === 'stack_unsupported')
        return {
          ...saved,
          coverageNote: {
            missing: [],
            message: 'Saved commands unchanged. Automatic setup reported: ' + error.message,
            hint: 'Check whether your saved commands cover these tests.',
          },
        };
      if (error.code !== 'stack_unknown') throw error;
      return saved;
    }
  }
  const {
    setup,
    notCovered,
    notes: presetNotes,
    notRun,
    observed = [],
    retained,
  } = recognize(root, paths, adapter, host);
  const keptBuiltIn = isFresh ? null : ownBuiltIn(root, adapter);
  // Schema 7 alone does not date a setup. Only renew a known earlier installation
  // whose untouched Node defaults cannot read its Jest script.
  const upgradeJest =
    adapter === 'node' &&
    keptBuiltIn !== null &&
    sameConfiguration(keptBuiltIn, nodeDefaultSettings) &&
    setup?.commands.some((command) => command.format === 'jest-json') &&
    earlier.includes(
      sectionOf(
        checkDestination(root, instructionFile(host.platform, root, 'AGENTS.md')).previous ?? '',
      )?.words ?? '',
    ) &&
    suiteProblem('node', root)?.runners.some((runner) => runner.reason === 'script_unread');
  if (setup && (keptBuiltIn === null || upgradeJest)) {
    const presetTitles = [
      ...new Set(
        observed
          .filter(({ answer }) => typeof answer !== 'string' && answer.commands.length > 0)
          .map(({ project }) => project.preset.title),
      ),
    ];
    const presetHint =
      presetTitles.length === 1 ? hintForTechnology(presetTitles[0]!) : generalCommandHint();
    return {
      ...withCommands(setup, presetNotes, { fromCaller: false, hint: presetHint }),
      profiles: [
        ...nextestProfiles(setup.commands, paths),
        ...cmakeScripts(setup.commands),
        ...unittestScripts(setup.commands),
      ],
      externalNote: javascriptExternalNote(setup.commands, paths, textIn(root)),
      rustNote: nextestNote(setup.commands),
      notRun,
      files,
    };
  }
  if (keptBuiltIn !== null && adapter !== null) {
    const active = new Set<string>();
    if (setup)
      for (const runner of languageRunners(adapter, root)) {
        const tests = runner.tests();
        // A missing launcher already has a setup hint. Its runner still owns the suite.
        if (
          tests.outcome === 'found' ? tests.files.length > 0 : tests.reason === 'launcher_missing'
        ) {
          active.add(runner.runner);
          // Presets name these root commands after the language.
          if (runner.runner === 'node' || runner.runner === 'vitest') active.add('javascript');
          if (runner.runner === 'pytest') active.add('python');
        }
      }
    const coverageNote = unmatchedSuites(setup, [], active);
    const upgradeSetupNote =
      setup && !coverageNote && !hasSavedRequirements(keptBuiltIn)
        ? `Temrax kept your existing temrax.config.json, though it can now configure this project with explicit test commands. Deleting this file discards all saved settings. To switch to the new setup, delete temrax.config.json and run ${temraxCommand('init')} again.`
        : null;
    // A retained Node adapter must choose its own launcher. A competing root lock
    // blocks that choice even if the proposed preset would have ignored the lock.
    const lock = adapter === 'node' && notRun.some(isLockNotice) ? projectLockfile(root) : null;
    return {
      ...standard,
      settings: keptBuiltIn,
      notCovered,
      presetNotes,
      ...retained,
      notRun:
        lock?.outcome === 'unknown' && lock.gap === 'mixed_lockfiles'
          ? notRun.filter((item) => item.folder !== '.' || !isLockNotice(item))
          : notRun,
      files,
      coverageNote,
      upgradeSetupNote,
    };
  }
  // Without a configuration every other command says that setup is missing, so nothing can be delivered.
  if (own === 'unknown' && holdsOnlyDocuments(host, root))
    return { ...standard, files, planningOnly: true };
  if (committed && own === 'unknown') throw unknownProject(paths);
  if (retained) return { ...standard, ...retained, notRun, files, upgradeSetupNote: null };
  return { ...standard, notCovered, presetNotes, notRun, files, upgradeSetupNote: null };
}

/** Writes one prepared change. A file that changed since it was read stops the write. */
function writeChange({ file, name, write, previous, stat, whole }: PreparedChange): void {
  const changedDuringWrite = `the file changed while Temrax was writing it. Check git status and run ${temraxCommand('init')} again`;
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
export function unwritten(
  name: string,
  error: unknown,
  host: ClientHost = { platform: process.platform, environment: process.env },
  root?: string,
): unknown {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  if (error instanceof CliRefusal || typeof code !== 'string') return error;
  if (host.platform === 'linux') {
    if (
      (clientAdvice(host) !== null && deniedAccess(error)) ||
      code === 'EROFS' ||
      ((code === 'ENOENT' || deniedAccess(error)) &&
        root !== undefined &&
        hasReadOnlyEmptyParent(root, name))
    )
      return new CliRefusal('init_unwritten', partialSetupSandboxAdvice(host, name, code));
  }
  return new CliRefusal(
    'init_unwritten',
    `Temrax could not write ${name} (${code}). What setup wrote before it stays. Correct the cause and run ${temraxCommand('init')} again.`,
  );
}

/** The files beside the configuration that a command does not start without. */
const helpersOf = (commands: readonly TestCommandConfig[]) =>
  commands.flatMap(({ cwd = '.', tool, args = [] }) => [
    ...(args.includes(UNITTEST_SCRIPT) ? [posix.join(cwd, UNITTEST_SCRIPT)] : []),
    ...(args.includes(CTEST_SCRIPT) ? [posix.join(cwd, CTEST_SCRIPT)] : []),
    ...(tool === 'cargo' && args[0] === 'nextest' ? [posix.join(cwd, NEXTEST_PROFILE)] : []),
  ]);

export async function init(
  argv: readonly string[],
  host: Host,
  recognize: typeof recognized = recognized,
) {
  const options = parseOptions(argv, {
    '--repository': 'value',
    '--json': 'flag',
    '--add': 'flag',
    '--github-host': 'value',
    ...COMMAND_OPTIONS,
    ...TEAM_OPTIONS,
  });
  const team = parseTeamOptions(options);
  if (team && options.flag('--add'))
    throw new CliRefusal('invalid_option', '--add does not go together with --team');
  const arg = options.value('--repository');
  const root = arg === undefined ? process.cwd() : hostPath(host, arg, '--repository');
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory())
    conflict(
      'repository',
      `pass an existing project folder to --repository and run ${temraxCommand('init')} again`,
    );
  // A folder outside Git or below the root holds another project than the repository, so check first.
  const top = arg === undefined ? checkRepositoryRoot(host, root) : undefined;
  if (team) {
    // Reject operation.mode "team" on supported schema versions and validate any saved
    // configuration before discovery, GitHub reads, or any write.
    checkExistingTeamCompatibility(root);
    checkExistingConfiguration(root);
  }
  const confirm = options.value('--github-host');
  if (team && confirm !== undefined) refuseTeamHost();
  const initHost = initSite(Boolean(team), confirm);
  let githubHost = publicHost;
  let selected;
  try {
    selected = await stackSettings(host, root, options, false, recognize);
  } catch (error) {
    if (!(error instanceof SetupRefusal) || error.notRun.filter(isLockNotice).length < 2)
      throw error;
    if (!options.flag('--json'))
      throw new CliRefusal(
        error.code,
        `${error.message} Run ${temraxCommand('init --json')} for the paths.`,
      );
    host.write(
      JSON.stringify({
        command: 'init',
        exit: EXIT.refused,
        refusal: error.code,
        message: error.message,
        notRun: error.notRun,
      }),
    );
    return EXIT.refused;
  }
  const { stack, presetNotes, files } = selected;
  const planningOnly = 'planningOnly' in selected;
  const extendsSaved = 'extendsSaved' in selected && selected.extendsSaved;
  if (planningOnly && team) throw unknownProject(files.paths);
  let settings = team ? withTeamSwitch(selected.settings, team.mode) : selected.settings;
  const commands =
    selected.commands.length > 0 ? selected.commands : commandsFromSettings(settings);
  const profiles = 'profiles' in selected ? selected.profiles : [];

  const rustNote = 'rustNote' in selected ? selected.rustNote : null;
  const upgradeSetupNote = 'upgradeSetupNote' in selected ? selected.upgradeSetupNote : null;
  const full = options.flag('--json');
  const unplanned: readonly TestsNotRun[] = 'notRun' in selected ? selected.notRun : [];
  const replacedNote = 'replacedNote' in selected ? selected.replacedNote : null;
  const rawNotRun =
    // A named command that replaces the setup gets no second one to copy.
    commands.length > 0 && !team && replacedNote === null
      ? unplanned.map((item) => asAddition(item, `${temraxCommand('init')} --add`))
      : stack === 'node' || stack === 'python' || commands.length > 0
        ? unplanned.map(keepPlannedChecks)
        : unplanned;
  const defaultSuiteSlots = Math.max(0, 20 - Math.min(selected.notCovered.length, 20));
  const nonLockCount = rawNotRun.filter((item) => !isLockNotice(item)).length;
  const allNotRun = nonLockCount > defaultSuiteSlots ? prioritizeNotRun(rawNotRun) : rawNotRun;
  const total = selected.notCovered.length + allNotRun.length;
  const limit = full ? total : 20;
  const notCovered = selected.notCovered.slice(0, limit);
  // Keep individual lockfiles in the machine result without spending the slots for suites.
  let remaining = limit - notCovered.length;
  const notRun = allNotRun.filter((item) => isLockNotice(item) || remaining-- > 0);
  const omitted = total - notCovered.length - notRun.length;
  const coverageNote = 'coverageNote' in selected ? selected.coverageNote : null;
  const style = detectProjectStyle(host, root, files);
  const clients = installedClients(host);
  let knownRepoName: string | undefined;
  let knownGh: string | undefined;
  const other =
    !team && confirm === undefined
      ? await otherSetup(host, root, initHost, arg === undefined)
      : null;
  if (arg === undefined && !other) {
    if (stack === 'unknown' && !planningOnly) throw unknownProject(files.paths);
    let checkout;
    try {
      checkout = await project(host, root, undefined, initHost);
      githubHost = checkout.githubHost;
      if (team && githubHost !== publicHost) refuseTeamHost();
    } catch (error) {
      if (error instanceof CliRefusal && error.code === 'checkout_refused')
        throw new CliRefusal(
          'checkout_refused',
          diagnoseCheckoutRefusal(host, root, error.message, top),
        );
      throw error;
    }
    knownRepoName = checkout.name;
    knownGh = checkout.gh;
    if (team) {
      try {
        await checkDefaultBranch(host, { ...checkout, branch: 'main' });
      } catch (error) {
        if (error instanceof CliRefusal && error.code === 'base_changed')
          throw new CliRefusal(
            'base_changed',
            'This branch is not at the current main branch on GitHub. Start from an up-to-date main branch (run "git fetch origin" and "git switch -c temrax-team-setup origin/main"), then run "temrax init --team" again.',
          );
        throw error;
      }
    } else {
      await checkDefaultBranch(host, checkout);
    }
    const steps: string[] = [];
    if (!(await checkLauncher(host, steps)))
      throw new CliRefusal(
        'launcher_failed',
        [...steps, `Run ${temraxCommand('doctor')} to diagnose host supervision.`].join('\n'),
      );
  } else if (
    !other &&
    (confirm !== undefined || lstatSync(join(root, '.git'), { throwIfNoEntry: false }))
  ) {
    githubHost = (
      await githubSite({ repository: root, git: gitExecutable(host, options) }, initHost)
    ).host;
  }
  if (githubHost !== publicHost) {
    const config = JSON.parse(settings);
    if (team || config.teamCheck !== undefined) refuseTeamHost();
    // Keep the project's command layout byte for byte when its host is already confirmed.
    if (config.githubHost !== githubHost)
      settings = json({ ...config, schemaVersion: Math.max(config.schemaVersion, 10), githubHost });
  }

  const formattedSettings = formatProjectJson(
    JSON.parse(settings),
    style.jsonIndent,
    style.jsonPrintWidth,
    style.yamlIndent.length,
  );
  const teamRepo = team
    ? await readTeamRepository(host, root, githubHost, knownRepoName, knownGh)
    : null;
  const teamWarning = team && teamRepo ? teamEnforcementWarning(teamRepo, team.mode) : null;
  const teamWorkflow = team
    ? prepare(
        root,
        TEAM_WORKFLOW_PATH,
        buildTeamWorkflow(stack, commands, files.paths, root),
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
  const instructions = instructionsIn(host, root, clients);
  const agents = prepareProcedure(root, instructions.agents, style.eol, style.licenceHeader);
  const restrictions = prepareSettings(
    root,
    style.eol,
    style.jsonIndent,
    style.jsonPrintWidth,
    style.yamlIndent.length,
  );
  const skills = skillsIn(host, root, style.yamlIndent);
  for (const usual of [CLAUDE_SKILLS, AGENTS_SKILLS] as const)
    if (skills.folders[usual].kind === 'conflict') {
      const other = usual === CLAUDE_SKILLS ? AGENTS_SKILLS : CLAUDE_SKILLS;
      conflict(
        usual,
        `check or remove it so Temrax can link ${usual} to ${other}, then run ${temraxCommand('init')} again`,
      );
    }
  const skipped = skills.files.filter(({ target }) => target === null);
  const notInstalled = skipped.map(({ name }) => name);
  const wanted: PreparedChange[] = [
    ...(planningOnly
      ? []
      : [
          prepareConfiguration(
            root,
            formattedSettings,
            stack,
            style.eol,
            team ? team.mode : null,
            extendsSaved,
          ),
        ]),
    agents,
    ...instructions.imports.map(({ name, text }) =>
      prepare(root, name, text, true, style.eol, style.licenceHeader),
    ),
    ...(restrictions ? [restrictions] : []),
    ...skills.files.flatMap(({ text, target, previous }) =>
      target === null ? [] : [prepare(root, target, text, false, style.eol, null, previous)],
    ),
    ...profiles.map(({ name, text }) => prepare(root, name, text, false, style.eol)),
    ...(teamWorkflow ? [teamWorkflow] : []),
    ...(codeownersChange ? [codeownersChange] : []),
  ];
  const submodules = submodulesOf(host, root);
  const dirty = uncommittedPaths(host, root);
  const tools = toolFolders(
    host,
    root,
    files.paths,
    textIn(root),
    wanted.map(({ name }) => name),
  );
  const ignoring =
    tools.lines.length === 0
      ? null
      : ignoreChange(root, tools.lines, style.eol, dirty?.files.has(GITIGNORE) ?? false);
  if (ignoring !== null && typeof ignoring !== 'string') wanted.push(ignoring);
  const planned = wanted.filter((change) => change.write);
  const norm = (path: string) => (host.platform === 'win32' ? path.toLowerCase() : path);
  const seen = new Set<string>();
  const changes: PreparedChange[] = [];
  for (const change of planned) {
    const key = norm(change.name);
    if (seen.has(key)) continue;
    seen.add(key);
    changes.push(change);
  }

  if (dirty !== null && changes.length > 0) {
    const dirtyTargets = changes
      .filter(({ name, previous }) => {
        // A file that is not there has nothing uncommitted to lose, also when it was deleted.
        // The saved commands stay when others are added, whether they are committed or not.
        if (previous === undefined || (extendsSaved && name === CONFIGURATION)) return false;
        const key = norm(name);
        if (dirty.files.has(key)) return true;
        for (const dir of dirty.dirs) if (key.startsWith(dir)) return true;
        return false;
      })
      .map((change) => change.name);
    if (dirtyTargets.length > 0)
      throw new CliRefusal(
        'init_conflict',
        `Uncommitted changes exist in ${dirtyTargets.join(', ')}. Commit or revert them before running ${temraxCommand('init')}.`,
      );
  }
  // Validate the final configuration before writing any project file or exporting rulesets.
  const saved = evidenceSettings(resolveConfig({ project: formattedSettings })).stack;
  const clean = dirty !== null && dirty.files.size === 0 && dirty.dirs.size === 0;
  const hasOtherUncommitted = dirty !== null && !clean && changes.length > 0;
  const personalNote = clean ? personalIgnoreNote(host, root) : null;
  const older = wanted
    .filter(
      (f) => f.previous !== undefined && previousShip.get(f.name) === sha256(lines(f.previous)),
    )
    .map((f) => f.name);
  for (const change of changes) {
    try {
      writeChange(change);
    } catch (error) {
      throw unwritten(change.name, error, host, root);
    }
  }
  const teamRulesets = team && teamRepo ? writeTeamRulesets(host, root, teamRepo, team.mode) : null;
  const changed = changes.map((c) => c.name);
  const created = changes.filter(({ previous }) => previous === undefined).map((c) => c.name);
  const extended = changes.filter(({ previous }) => previous !== undefined).map((c) => c.name);
  const scripts = lonelyScripts(commands);
  // Commands that are there already stay out of the answer, but their programs count.
  const configured = commandsOf(saved);
  const needed = [CONFIGURATION, ...helpersOf(configured)];
  const externalNote =
    'externalNote' in selected
      ? selected.externalNote
      : goSetupNotes(configured, files.paths, textIn(root)).join('\n');
  // Only the required files and skills whose contents we checked belong on the list on a rerun.
  const shared = new Set([...changed, ...needed, ...skills.files.map(({ target }) => target)]);
  // Only an ignored .gitignore needs a second tool trial to tell whether setup owns its lines.
  const ignored = ignoredFiles(
    host,
    root,
    setupCandidates(host, root, configured).filter((name) => shared.has(name)),
  ).filter(
    ({ name }) =>
      name !== GITIGNORE || newToolLines(host, root, files.paths, textIn(root)).length > 0,
  );
  const read = textIn(root);
  const pythonLookup = createInitPythonLookup(host, root);
  const problem = planningOnly
    ? null
    : setupHint(
        host,
        root,
        stack,
        configured,
        saved.checks ?? [],
        { paths: files.paths, read },
        pythonLookup,
      );
  const hint =
    problem === cures.scriptUnread &&
    scriptsOf(readManifest(read, 'package.json'))['test']?.startsWith('node --test ')
      ? 'Temrax cannot reproduce this Node test script, so give the full command and report with --test-command and --test-reports.'
      : problem;
  const mixedChoice = phpAndNodeChoice(files.paths, stack, configured);
  const pendingChecks =
    changes.length === 0 && saved.checks?.length && hint
      ? 'Resolve the required checks before verification.'
      : null;
  const pythonVenvNote = pythonInProjectVenvNote(host, root, stack, configured, pythonLookup);
  // A pre-existing file may contain personal settings. Only suggest sharing it if Git tracks it.
  const canSuggestCommit = (name: string) =>
    created.includes(name) ||
    (files.committed && files.paths.includes(name) && !ignored.some((file) => file.name === name));
  const toCommit = changed.filter(canSuggestCommit);
  const otherChangesNote = hasOtherUncommitted
    ? (toCommit.length
        ? `Other uncommitted changes are in this folder; commit only these setup files: ${toCommit.join(', ')}. `
        : 'Other uncommitted changes are in this folder. ') +
      'Before verification, check git status. Commit your work separately. For local settings and generated output, commit the appropriate rules in .gitignore.'
    : personalNote;
  const setupNote = [other?.note, otherChangesNote].filter(Boolean).join(' ');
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
  const submoduleAdviceNote = await submoduleAdvice(host, root, submodules);
  const topHint = [hint ?? coverageNote?.hint, submoduleAdviceNote].filter(Boolean).join(' ');
  const planningNote = planningOnly
    ? planningAdvice(
        changes.length > 0,
        temraxCommand(githubHost === publicHost ? 'init' : `init --github-host ${githubHost}`),
      )
    : null;
  const reports = reportsInCheckout(commands);
  const written = changed.filter((name) => name !== GITIGNORE);
  const markdown = written.filter((name) => name.endsWith('.md'));
  const unreadNote =
    style.unreadFormatSettings && written.length > 0
      ? `Temrax cannot read the format settings in ${style.unreadFormatSettings} without running it, so check these files with your format check before committing them: ${written.join(', ')}.`
      : null;
  const rewrapNote =
    style.rewrapsMarkdown && markdown.length > 0
      ? `Prettier is set to rewrap Markdown here (proseWrap) and Temrax does not, so add these files to .prettierignore before your format check: ${markdown.join(', ')}.`
      : null;
  const agentsOverrideStat = lstatSync(join(root, 'AGENTS.override.md'), { throwIfNoEntry: false });
  const agentsOverrideNote =
    agentsOverrideStat !== undefined && !agentsOverrideStat.isDirectory()
      ? 'AGENTS.override.md takes precedence over AGENTS.md in Codex, so Codex will not read the Temrax rules in AGENTS.md until you remove AGENTS.override.md or move the Temrax section there.'
      : null;
  const ignoredNew = ignored.filter(({ name }) => toCommit.includes(name));
  // A first check needs no commit. Keep advice about running the commands apart
  // from how to share setup, format files or troubleshoot a later test result.
  const noteLines = (note: unknown) => (typeof note === 'string' && note ? note.split('\n') : []);
  const commandNotes = [
    pythonVenvNote,
    ...nonExecutableWrapperNotes(host, root, configured, files.committed),
    externalNote,
  ].flatMap(noteLines);
  const readyToCheck =
    !planningOnly &&
    !topHint &&
    !mixedChoice &&
    commandNotes.length === 0 &&
    presetNotes.length === 0 &&
    total === allNotRun.filter((item) => onlyNames.has(item)).length;
  const renewed = changes.filter(({ whole, name }) => whole && name !== CONFIGURATION);
  const renewalNext =
    renewed.length > 0
      ? `Review and commit the renewed files on the default branch${readyToCheck ? `, then run "${temraxCommand('verify check')}"` : ''}.`
      : null;
  const firstCheck = renewalNext ?? (readyToCheck ? cures.checkSetup : null);
  const advice = [
    ignoredNew.length > 0 ? ignoredNote(ignoredNew, needed) : null,
    ...ignored
      .filter(({ name }) => !toCommit.includes(name))
      .map(
        ({ name }) =>
          `${name} existed before and is ignored by Git. Check its contents before adding it. It may contain personal settings.`,
      ),
    agentsOverrideNote,
    rustNote,
    upgradeSetupNote,
    unreadNote,
    rewrapNote,
    changes.length > 0 && reports.length > 0
      ? `Git has to ignore the test reports: ${reports.join(', ')}.`
      : null,
  ].flatMap(noteLines);
  const jsonNotes = [
    ...presetNotes.filter(
      (note) =>
        note === PYTHON_FILES_NOTE ||
        note.startsWith(MARKERLESS_COMBINED_NOTE_PREFIX) ||
        note.startsWith(WORKSPACE_BUILD_NOTE),
    ),
    ...commandNotes,
    ...advice,
  ];
  host.write(
    JSON.stringify({
      command: 'init',
      exit: EXIT.passed,
      ...(firstCheck ? { next: firstCheck } : {}),
      stack,
      ...(team ? { teamCheck: team.mode } : {}),
      ...(teamWarning ? { warning: teamWarning } : {}),
      ...(commands.length > 0 ? { commands } : {}),
      ...(notCovered.length > 0 ? { notCovered } : {}),
      ...(notRun.length > 0 ? { notRun } : {}),
      ...(omitted > 0 ? { omitted } : {}),
      ...(scripts.length > 0 ? { scriptOnly: scripts } : {}),
      ...(jsonNotes.length > 0 ? { notes: jsonNotes } : {}),
      ...(topHint || mixedChoice ? { hint: [topHint, mixedChoice].filter(Boolean).join(' ') } : {}),
      clients,
      hostChecked: other?.checked ?? arg === undefined,
      ...(githubHost === publicHost ? {} : { githubHost }),
      changed,
      ...(planningNote || coverageNote || replacedNote
        ? { message: planningNote ?? coverageNote?.message ?? replacedNote }
        : changes.length === 0
          ? { message: pendingChecks ?? 'Already set up.' }
          : {}),
      ...(extended.length > 0 ? { extended } : {}),
      ...(notInstalled.length > 0 ? { notInstalled } : {}),
      ...(submodules.length > 0 ? { submodules } : {}),
      ...(ignored.length > 0 ? { ignored: ignored.map(({ name }) => name) } : {}),
      ...(tools.lines.length + tools.open.length === 0
        ? {}
        : {
            gitignore: {
              lines: tools.lines,
              written: ignoring !== null && typeof ignoring !== 'string',
              ...(tools.open.length > 0 ? { open: tools.open } : {}),
            },
          }),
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
      ...(setupNote ? { note: setupNote } : {}),
      ...(older.length ? { outdated: older } : {}),
    }),
  );
  if (full) return EXIT.passed;
  // Keep stdout as a single JSON result, including when piped to another tool.
  const alreadyListed =
    coverageNote &&
    coverageNote.missing.length > 0 &&
    coverageNote.missing.every(({ name, cwd = '.' }) =>
      notCovered.some(
        ({ technology, folder }) => technology.toLowerCase() === name && folder === cwd,
      ),
    );
  const next =
    planningNote ??
    coverageNote?.message ??
    pendingChecks ??
    (changes.length
      ? changed.includes(GITIGNORE)
        ? 'Next, review the setup files and .gitignore with your client before committing them.'
        : 'Next, review the setup files with your client before committing them.'
      : !readyToCheck
        ? 'Already set up. Open the project in your client to resolve this before verification.'
        : 'Already set up. Next, open the project in your client and ask it to deliver a change.');
  // toolNotes already names the ignore file and each rule added to it.
  const otherExtensions = extended.filter((name) => name !== GITIGNORE);
  const terminal = host.terminal?.();
  const notes = [
    ...(teamWarning ? [teamWarning] : []),
    ...(firstCheck ? [firstCheck] : []),
    ...(mixedChoice ? [mixedChoice] : []),
    ...(hint === null
      ? []
      : [pendingChecks ? hint : `Setup is in place. The tests cannot run yet: ${hint}`]),
    ...(submoduleAdviceNote ? [submoduleAdviceNote] : []),
    ...commandNotes,
    ...presetNotes,
    ...teamNotes.filter((line) => line !== teamWarning),
    ...(older.length
      ? ['An earlier SHIP instruction was preserved. Review it before replacing it.']
      : []),
    ...(commands.length > 1
      ? [
          'To limit a test command to changes in its folders, add "paths" to it in temrax.config.json, including shared folders.',
        ]
      : []),
    ...(stack === COMMAND_STACK
      ? notCovered.map(
          ({ technology, folder }) =>
            `${technology} in "${folder}": Temrax found no test file and no test script.`,
        )
      : notCovered.length > 0
        ? [
            `Temrax does not test ${notCovered.map((other) => `${other.technology} in "${other.folder}"`).join(', ')}. ${sameConfiguration(settings, nodeDefaultSettings) || sameConfiguration(settings, pythonDefaultSettings) ? `To replace these defaults, delete temrax.config.json and run ${temraxCommand('init')} again with every test command of the project in --test-command and --test-reports.` : 'Use schemaVersion 10 or later and set evidence.stack.adapter to "command" on the default branch. Include all project test commands and reports. Keep the review rules and all other settings.'}`,
          ]
        : []),
    // The note names these places. Whether the named command runs them is for the user to say.
    ...(replacedNote ? [replacedNote] : notRunLines(notRun)),
    ...(omitted > 0
      ? [`${omitted} more. Run ${temraxCommand('init --json')} for the full list.`]
      : []),
    ...([CLAUDE_SKILLS, AGENTS_SKILLS] as const).flatMap((usual) => {
      const found = skills.folders[usual];
      const names = skipped.flatMap((file) => (file.usual === usual ? [file.name] : []));
      return found.kind === 'skip'
        ? [`Temrax did not install ${names.join(', ')}: ${found.reason}.`]
        : [];
    }),
    ...ignoredDetails(ignored),
    ...advice,
    ...(scripts.length > 0
      ? [
          `Only a change to ${scripts.join(', ')} itself needs its own pull request. If the script loads further files, add them under "wrapper" in temrax.config.json.`,
        ]
      : []),
    ...(otherExtensions.length > 0
      ? [`Temrax added its part to ${otherExtensions.join(', ')}. Everything else in there stays.`]
      : []),
    ...(restrictions
      ? []
      : [
          `Temrax left ${CLAUDE_SETTINGS} as it is, because it cannot read a list in permissions.deny there. Add these entries to that list: ${deny.map((entry) => JSON.stringify(entry)).join(', ')}.`,
        ]),
    ...toolNotes(tools, typeof ignoring === 'string' ? ignoring : null),
    ...(setupNote ? [setupNote] : []),
    ...(licenceGateNote ? [licenceGateNote] : []),
    ...(!other && changed.includes(agents.name)
      ? [
          `The section in ${agents.name} holds for every agent that works in this repository, also for a colleague's: there too a delivery request merges without another question.`,
        ]
      : []),
    ...(alreadyListed
      ? []
      : [
          other &&
          !changes.length &&
          !planningNote &&
          !coverageNote &&
          !pendingChecks &&
          !hint &&
          !submoduleAdviceNote
            ? 'Already set up.'
            : next,
        ]),
  ];
  terminal?.show(notes.join('\n'));
  return EXIT.passed;
}
