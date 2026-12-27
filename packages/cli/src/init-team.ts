// Team setup (`temrax init --team`) helpers: owner validation, one read-only GitHub lookup,
// CODEOWNERS preparation, ruleset file export outside the repository, and setup guidance.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, type Stats, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ghCommand } from '@temrax/core';
import type { TestCommandConfig } from '@temrax/schema/config';
import { githubCheckout } from '@temrax/verify';
import type { Host } from './host.ts';
import { installedProgram } from './deliver.ts';
import {
  applyLineEnding,
  existingLineEnding,
  normalizeLines,
  type LineEnding,
} from './init-style.ts';
import {
  CHECK_RULESET_FILE,
  MAIN_RULESET_FILE,
  organizationCheckRuleset,
  repositoryMainRuleset,
  type TeamCheckMode,
} from './init-team-rulesets.ts';
import {
  renderTeamWorkflow,
  runningTemraxVersion,
  TEAM_WORKFLOW_PATH,
  teamPresetHints,
} from './init-team-template.ts';
import { parseOptions, type OptionSpec, type ParsedOptions } from './options.ts';
import { CliRefusal } from './outcome.ts';
import { createOwnFolder, placesOf, realHome } from './places.ts';
import { gitExecutable } from './settings.ts';
import { shellWord } from './shell-word.ts';

export const TEAM_OPTIONS: OptionSpec = {
  '--team': 'flag',
  '--queue': 'flag',
  '--owner': 'list',
};

export const CODEOWNERS_PATH = '.github/CODEOWNERS';
const OTHER_CODEOWNERS = ['CODEOWNERS', 'docs/CODEOWNERS'] as const;

const TEAM_HANDLE = /^@[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\/[a-zA-Z0-9._-]+$/u;
const ACCOUNT_HANDLE = /^@[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/u;

export interface TeamOptions {
  readonly mode: TeamCheckMode;
  readonly owners: readonly string[];
  readonly hasTeamHandle: boolean;
}

/** Validates `--team`, `--queue` and `--owner` before any GitHub read or file write. */
export function parseTeamOptions(options: ParsedOptions): TeamOptions | null {
  const team = options.flag('--team');
  const queue = options.flag('--queue');
  const rawOwners = options.values('--owner');
  if (!team) {
    if (queue) throw new CliRefusal('invalid_option', 'option --queue requires --team');
    if (rawOwners.length > 0)
      throw new CliRefusal('invalid_option', 'option --owner requires --team');
    return null;
  }
  if (rawOwners.length === 0) {
    throw new CliRefusal(
      'missing_option',
      'Option --owner is required with --team: pass a visible GitHub team with write access (@org/team) or at least two GitHub accounts.',
    );
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  let hasTeamHandle = false;
  for (const raw of rawOwners) {
    const trimmed = raw.trim();
    const handle = trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
    const isTeam = TEAM_HANDLE.test(handle);
    const isAccount = ACCOUNT_HANDLE.test(handle);
    if (!isTeam && !isAccount) {
      throw new CliRefusal(
        'invalid_option',
        'Each --owner must be a GitHub team (@org/name) or GitHub account (@user).',
      );
    }
    if (isTeam) hasTeamHandle = true;
    const key = handle.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(handle);
    }
  }
  if (!hasTeamHandle && normalized.length < 2) {
    throw new CliRefusal(
      'team_owner_single',
      'GitHub lets nobody approve their own pull request, so a single account as the only owner could never change these files again. Pass a GitHub team (@org/name, which must be visible and have write access) or at least two accounts.',
    );
  }
  return {
    mode: queue ? 'workflow-queue' : 'workflow-pr',
    owners: normalized,
    hasTeamHandle,
  };
}

export interface TeamRepositoryInfo {
  readonly name: string | null;
  readonly id: number | null;
  readonly ownerLogin: string | null;
  readonly ownerType: 'Organization' | 'User' | null;
  readonly isPrivate: boolean | null;
  readonly plan: string | null;
  readonly ghProgram: string | null;
}

function githubProgramForRead(host: Host): string | null {
  return (
    installedProgram(
      host.platform === 'win32'
        ? ['C:\\Program Files\\GitHub CLI\\gh.exe']
        : ['/usr/bin/gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh'],
    ) ?? null
  );
}

/**
 * Reads repository owner, visibility and numeric id from `repos/<owner>/<name>`, and for
 * organizations reads `plan.name` via a second read-only GET call to `orgs/<owner>`. Never writes
 * to GitHub and never throws to stop `init --team`.
 */
export async function readTeamRepository(
  host: Host,
  root: string,
  knownName?: string,
  knownGh?: string,
): Promise<TeamRepositoryInfo> {
  const ghProgram = knownGh ?? githubProgramForRead(host);
  let name = knownName ?? null;
  if (!name) {
    try {
      const git = gitExecutable(host, parseOptions([], {}));
      const checkout = await githubCheckout({ repository: root, git });
      if (checkout) name = checkout.name;
    } catch {
      /* Not a GitHub checkout or Git unavailable; proceed with warning. */
    }
  }
  if (!name) {
    return {
      name: null,
      id: null,
      ownerLogin: null,
      ownerType: null,
      isPrivate: null,
      plan: null,
      ghProgram,
    };
  }
  const runner = host.github
    ? host.github(ghProgram ?? 'gh')
    : ghProgram
      ? ghCommand({ program: ghProgram })
      : null;
  if (!runner) {
    return {
      name,
      id: null,
      ownerLogin: name.split('/')[0] ?? null,
      ownerType: null,
      isPrivate: null,
      plan: null,
      ghProgram,
    };
  }
  try {
    const answer = await runner.run(
      [
        'api',
        '--hostname',
        'github.com',
        `repos/${name}`,
        '--jq',
        '{id,private,owner:{login:.owner.login,type:.owner.type}}',
      ],
      null,
      16384,
    );
    if (answer.exit === 0) {
      const parsed = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(answer.stdout),
      ) as {
        readonly id?: unknown;
        readonly private?: unknown;
        readonly owner?: { readonly login?: unknown; readonly type?: unknown };
      };
      const id =
        typeof parsed.id === 'number' && Number.isInteger(parsed.id) && parsed.id > 0
          ? parsed.id
          : null;
      const ownerType =
        parsed.owner?.type === 'Organization' || parsed.owner?.type === 'User'
          ? parsed.owner.type
          : null;
      const ownerLogin =
        typeof parsed.owner?.login === 'string' && parsed.owner.login.length > 0
          ? parsed.owner.login
          : (name.split('/')[0] ?? null);
      const isPrivate = typeof parsed.private === 'boolean' ? parsed.private : null;
      let plan: string | null = null;
      if (ownerType === 'Organization' && ownerLogin) {
        try {
          const orgAnswer = await runner.run(
            [
              'api',
              '--hostname',
              'github.com',
              `orgs/${ownerLogin}`,
              '--jq',
              '{plan:(.plan.name // null)}',
            ],
            null,
            16384,
          );
          if (orgAnswer.exit === 0) {
            const orgParsed = JSON.parse(
              new TextDecoder('utf-8', { fatal: true }).decode(orgAnswer.stdout),
            ) as { readonly plan?: unknown };
            if (typeof orgParsed.plan === 'string' && orgParsed.plan.length > 0) {
              plan = orgParsed.plan.toLowerCase();
            }
          }
        } catch {
          /* Plan is optional; proceed without stating plan facts. */
        }
      }
      return { name, id, ownerLogin, ownerType, isPrivate, plan, ghProgram };
    }
  } catch {
    /* Read-only warning only; never stop file creation. */
  }
  return {
    name,
    id: null,
    ownerLogin: name.split('/')[0] ?? null,
    ownerType: null,
    isPrivate: null,
    plan: null,
    ghProgram,
  };
}

function isEnterprisePlan(plan: string): boolean {
  return plan === 'enterprise' || plan.startsWith('enterprise');
}

/**
 * First-sentence warning whenever GitHub cannot enforce the ruleset setup on this repository.
 * Never states a plan fact unless the organization's plan was actually read.
 */
export function teamEnforcementWarning(
  repo: TeamRepositoryInfo,
  mode: TeamCheckMode,
): string | null {
  if (repo.ownerType === 'User') {
    return (
      'GitHub cannot enforce the required workflow rule on a personal account (organization rulesets require a GitHub organization on Team or Enterprise); ' +
      'the files were written anyway so you can prepare the pull request.'
    );
  }
  if (repo.isPrivate === true && repo.plan === 'free') {
    return (
      'GitHub cannot enforce rulesets on a private repository without a paid plan (GitHub Team or Enterprise is required); ' +
      'the files were written anyway so you can prepare the pull request.'
    );
  }
  if (repo.ownerType === 'Organization' && repo.plan === 'free') {
    return (
      'GitHub cannot enforce organization rulesets on the Free plan (GitHub Team or Enterprise is required); ' +
      'the files were written anyway so you can prepare the pull request.'
    );
  }
  if (repo.isPrivate === true && mode === 'workflow-queue') {
    if (repo.plan === null) {
      return (
        'A merge queue on a private repository needs GitHub Enterprise Cloud. The plan of the organization could not be read. ' +
        'The files were written anyway so you can prepare the pull request.'
      );
    }
    if (!isEnterprisePlan(repo.plan)) {
      return (
        'GitHub merge queues on a private repository require GitHub Enterprise Cloud (on GitHub Team, run temrax init --team without --queue); ' +
        'the files were written anyway so you can prepare the pull request.'
      );
    }
  }
  if (repo.id === null) {
    return (
      'GitHub repository metadata could not be read, so rule enforcement eligibility was not checked and the ruleset files hold repository_id 0; ' +
      'the files were written anyway so you can prepare the pull request.'
    );
  }
  return null;
}

/**
 * Refuses an existing `temrax.config.json` with a supported `schemaVersion` that uses
 * `operation.mode: "team"` before discovery or GitHub calls. Unsupported schema versions stay
 * handled by `checkExistingConfiguration`.
 */
export function checkExistingTeamCompatibility(root: string): void {
  const file = join(root, 'temrax.config.json');
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) return;
  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    parsed = raw as Record<string, unknown>;
  } catch {
    return;
  }
  const version = parsed.schemaVersion;
  if (typeof version === 'number' && version > 10) return;
  const operation = parsed.operation as { mode?: unknown } | undefined;
  if (operation?.mode === 'team') {
    throw new CliRefusal(
      'team_check_mode_conflict',
      'teamCheck cannot be combined with operation.mode "team".',
    );
  }
}

/** Extracts configured commands from a JSON `temrax.config.json` text. */
export function commandsFromSettings(settingsText: string): readonly TestCommandConfig[] {
  try {
    const parsed = JSON.parse(settingsText) as {
      evidence?: { stack?: { commands?: unknown } };
    };
    return Array.isArray(parsed.evidence?.stack?.commands)
      ? (parsed.evidence.stack.commands as readonly TestCommandConfig[])
      : [];
  } catch {
    return [];
  }
}

/** Adds `"teamCheck"` (and `schemaVersion: 10`) to `temrax.config.json` without changing other keys. */
export function withTeamSwitch(settingsText: string, mode: TeamCheckMode): string {
  const parsed = JSON.parse(settingsText) as Record<string, unknown>;
  const operation = parsed.operation as { mode?: unknown } | undefined;
  if (operation?.mode === 'team') {
    throw new CliRefusal(
      'team_check_mode_conflict',
      'teamCheck cannot be combined with operation.mode "team".',
    );
  }
  const version = typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : 7;
  const updated: Record<string, unknown> = {};
  updated.schemaVersion = version < 10 ? 10 : version;
  for (const [key, value] of Object.entries(parsed)) {
    if (key === 'schemaVersion' || key === 'teamCheck') continue;
    updated[key] = value;
    if (key === 'operation') updated.teamCheck = mode;
  }
  if (!('teamCheck' in updated)) updated.teamCheck = mode;
  return JSON.stringify(updated, null, 2) + '\n';
}

function wrapperCodeownerPaths(commands: readonly TestCommandConfig[]): readonly string[] {
  const paths = new Set<string>();
  for (const command of commands) {
    const raw = command.wrapper;
    if (!raw) continue;
    const entries = typeof raw === 'string' ? [raw] : raw;
    for (const entry of entries) {
      const normalized = entry.replaceAll('\\', '/').replace(/^\.\//u, '').replace(/^\/+/u, '');
      if (normalized.length > 0) paths.add(`/${normalized}`);
    }
  }
  return [...paths].sort();
}

export function codeownerLines(
  owners: readonly string[],
  commands: readonly TestCommandConfig[],
): readonly string[] {
  const who = owners.join(' ');
  const paths = [
    `/${CODEOWNERS_PATH}`,
    `/${TEAM_WORKFLOW_PATH}`,
    '/temrax.config.json',
    ...wrapperCodeownerPaths(commands),
  ];
  return paths.map((path) => `${path} ${who}`);
}

export type CodeownersPlan =
  | {
      readonly kind: 'write';
      readonly name: string;
      readonly file: string;
      readonly previous: string | undefined;
      readonly stat: Stats | undefined;
      readonly write: string;
      readonly appended: readonly string[];
    }
  | {
      readonly kind: 'proposal';
      readonly reason: string;
      readonly lines: readonly string[];
    };

interface ParsedCodeownerRule {
  readonly pat: string;
  readonly anchored: boolean;
  readonly dirOnly: boolean;
  readonly regex: RegExp;
  readonly segments: readonly string[];
  readonly segmentRegexes: readonly (RegExp | null)[];
  readonly owners: string;
}

type CodeownerLineResult =
  | { readonly kind: 'blank' }
  | { readonly kind: 'unclear' }
  | { readonly kind: 'rule'; readonly rule: ParsedCodeownerRule };

function globToRegex(pat: string, anchored: boolean): RegExp | null {
  let body = anchored ? '^' : '(?:^|/)';
  let i = 0;
  while (i < pat.length) {
    if (pat.startsWith('**/', i)) {
      body += '(?:[^/]+/)*';
      i += 3;
    } else if (pat.slice(i) === '**') {
      body += '.*';
      i += 2;
    } else if (pat.startsWith('/**', i) && i + 3 === pat.length) {
      body += '/.*';
      i += 3;
    } else if (pat[i] === '*') {
      if (pat[i + 1] === '*') {
        body += '.*';
        i += 2;
      } else {
        body += '[^/]*';
        i += 1;
      }
    } else if (pat[i] === '?') {
      body += '[^/]';
      i += 1;
    } else if (pat[i] === '[') {
      let j = i + 1;
      if (j < pat.length && (pat[j] === '!' || pat[j] === '^')) j += 1;
      if (j < pat.length && pat[j] === ']') j += 1;
      while (j < pat.length && pat[j] !== ']') j += 1;
      if (j >= pat.length) return null;
      const inner = pat.slice(i + 1, j);
      if (inner.includes('/')) return null;
      const classBody = inner.startsWith('!') ? `^${inner.slice(1)}` : inner;
      body += `(?!/)[${classBody.replace(/[[\]\\]/gu, '\\$&')}]`;
      i = j + 1;
    } else {
      body += pat[i]!.replace(/[.+^${}()|\\[\]]/gu, '\\$&');
      i += 1;
    }
  }
  try {
    return new RegExp(`${body}$`, 'u');
  } catch {
    return null;
  }
}

function parseCodeownerLine(line: string): CodeownerLineResult {
  const trimmed = line.trim();
  if (trimmed === '' || trimmed.startsWith('#')) return { kind: 'blank' };
  const commentAt = trimmed.search(/\s#/u);
  const active = (commentAt >= 0 ? trimmed.slice(0, commentAt) : trimmed).trim();
  if (active === '') return { kind: 'blank' };
  if (active.includes('\\')) return { kind: 'unclear' };
  const parts = active.split(/\s+/u);
  const pattern = parts[0]!;
  if (
    pattern === '/' ||
    pattern.startsWith('[') ||
    pattern.startsWith('^[') ||
    pattern.startsWith('!') ||
    pattern.includes('#') ||
    pattern.includes('{') ||
    pattern.includes('}')
  ) {
    return { kind: 'unclear' };
  }
  const dirOnly = pattern.endsWith('/');
  const withoutTrailing = dirOnly ? pattern.slice(0, -1) : pattern;
  if (withoutTrailing === '') return { kind: 'unclear' };
  const leadingSlash = withoutTrailing.startsWith('/');
  const pat = leadingSlash ? withoutTrailing.slice(1) : withoutTrailing;
  if (pat === '' || pat.startsWith('/') || pat.includes('//')) return { kind: 'unclear' };
  const segments = pat.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return { kind: 'unclear' };
  }
  const anchored = leadingSlash || pat.includes('/');
  const regex = globToRegex(pat, anchored);
  if (!regex) return { kind: 'unclear' };
  const segmentRegexes: (RegExp | null)[] = [];
  for (const segment of segments) {
    if (segment === '**') {
      segmentRegexes.push(null);
      continue;
    }
    const compiled = globToRegex(segment, true);
    if (!compiled) return { kind: 'unclear' };
    segmentRegexes.push(compiled);
  }
  return {
    kind: 'rule',
    rule: {
      pat,
      anchored,
      dirOnly,
      regex,
      segments,
      segmentRegexes,
      owners: parts.slice(1).join(' '),
    },
  };
}

function directoryAncestors(relPath: string): readonly string[] {
  const parts = relPath.split('/');
  const ancestors: string[] = [];
  for (let i = 1; i < parts.length; i += 1) ancestors.push(parts.slice(0, i).join('/'));
  return ancestors;
}

function ruleMatchesFile(rule: ParsedCodeownerRule, relPath: string): boolean {
  const ancestors = directoryAncestors(relPath);
  if (rule.dirOnly) return ancestors.some((dir) => rule.regex.test(dir));
  return rule.regex.test(relPath) || ancestors.some((dir) => rule.regex.test(dir));
}

function ruleAffectsInsideDirectory(rule: ParsedCodeownerRule, dirRel: string): boolean {
  if (!rule.anchored) return true;
  const targetSegments = dirRel.split('/');
  const prefixCount = Math.min(rule.segments.length, targetSegments.length);
  for (let i = 0; i < prefixCount; i += 1) {
    if (rule.segments[i] === '**') return true;
    const segmentRegex = rule.segmentRegexes[i];
    if (!segmentRegex || !segmentRegex.test(targetSegments[i]!)) return false;
  }
  return rule.segments.length > targetSegments.length;
}

type EffectiveOwnership =
  | { readonly kind: 'none' }
  | { readonly kind: 'owned'; readonly owners: string }
  | { readonly kind: 'partial' };

function effectiveCodeownership(
  rules: readonly ParsedCodeownerRule[],
  targetPattern: string,
): EffectiveOwnership {
  const isDir = targetPattern.endsWith('/');
  const rel = targetPattern.replace(/^\/+/u, '').replace(/\/+$/u, '');
  let state: EffectiveOwnership = { kind: 'none' };
  for (const rule of rules) {
    if (!isDir) {
      if (ruleMatchesFile(rule, rel)) state = { kind: 'owned', owners: rule.owners };
      continue;
    }
    const coversAll =
      rule.regex.test(rel) ||
      directoryAncestors(rel).some((dir) => rule.regex.test(dir)) ||
      (rule.pat.endsWith('/**') && rule.regex.test(`${rel}/`));
    if (coversAll) {
      state = { kind: 'owned', owners: rule.owners };
    } else if (ruleAffectsInsideDirectory(rule, rel)) {
      if (state.kind !== 'owned' || state.owners.toLowerCase() !== rule.owners.toLowerCase()) {
        state = { kind: 'partial' };
      }
    }
  }
  return state;
}

/**
 * Prepares `.github/CODEOWNERS`: creates it when absent, appends missing entries when existing and
 * unambiguous, writes nothing when already complete, and falls back to printing a proposal when
 * the existing state is unclear.
 */
export function planCodeowners(
  root: string,
  owners: readonly string[],
  commands: readonly TestCommandConfig[],
  eol: LineEnding,
): CodeownersPlan {
  const wanted = codeownerLines(owners, commands);
  for (const other of OTHER_CODEOWNERS) {
    if (lstatSync(join(root, other), { throwIfNoEntry: false })) {
      return {
        kind: 'proposal',
        reason: `existing ${other} found outside ${CODEOWNERS_PATH}`,
        lines: wanted,
      };
    }
  }
  const dotGithub = lstatSync(join(root, '.github'), { throwIfNoEntry: false });
  if (dotGithub && !dotGithub.isDirectory()) {
    return {
      kind: 'proposal',
      reason: '.github is not a directory',
      lines: wanted,
    };
  }
  const file = join(root, CODEOWNERS_PATH);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) {
    return {
      kind: 'write',
      name: CODEOWNERS_PATH,
      file,
      previous: undefined,
      stat: undefined,
      write: applyLineEnding(wanted.join('\n') + '\n', eol),
      appended: [],
    };
  }
  if (!stat.isFile() || stat.nlink !== 1) {
    return {
      kind: 'proposal',
      reason: `${CODEOWNERS_PATH} is not a regular file`,
      lines: wanted,
    };
  }
  const bytes = readFileSync(file);
  const previous = bytes.toString('utf8');
  if (!Buffer.from(previous).equals(bytes)) {
    return {
      kind: 'proposal',
      reason: `${CODEOWNERS_PATH} is not valid UTF-8`,
      lines: wanted,
    };
  }
  const existingRules: ParsedCodeownerRule[] = [];
  for (const line of normalizeLines(previous).split('\n')) {
    const parsed = parseCodeownerLine(line);
    if (parsed.kind === 'unclear') {
      return {
        kind: 'proposal',
        reason: `${CODEOWNERS_PATH} uses syntax that requires manual review`,
        lines: wanted,
      };
    }
    if (parsed.kind === 'rule') existingRules.push(parsed.rule);
  }
  const missing: string[] = [];
  for (const entry of wanted) {
    const [wantedPattern, ...wantedOwnerParts] = entry.split(' ');
    const wantedOwners = wantedOwnerParts.join(' ');
    const current = effectiveCodeownership(existingRules, wantedPattern!);
    if (current.kind === 'none') {
      missing.push(entry);
    } else if (current.kind === 'partial') {
      return {
        kind: 'proposal',
        reason: `${CODEOWNERS_PATH} has rules with partial or overridden ownership under ${wantedPattern}`,
        lines: wanted,
      };
    } else if (current.owners === '') {
      return {
        kind: 'proposal',
        reason: `${CODEOWNERS_PATH} leaves ${wantedPattern} unowned`,
        lines: wanted,
      };
    } else if (current.owners.toLowerCase() !== wantedOwners.toLowerCase()) {
      return {
        kind: 'proposal',
        reason: `${CODEOWNERS_PATH} already sets different owners for ${wantedPattern}`,
        lines: wanted,
      };
    }
  }
  if (missing.length === 0) {
    return {
      kind: 'write',
      name: CODEOWNERS_PATH,
      file,
      previous,
      stat,
      write: '',
      appended: [],
    };
  }
  const targetEol = existingLineEnding(previous, eol);
  const gap =
    previous.length === 0 ? '' : previous.endsWith('\n') ? targetEol : targetEol + targetEol;
  return {
    kind: 'write',
    name: CODEOWNERS_PATH,
    file,
    previous,
    stat,
    write: gap + applyLineEnding(missing.join('\n') + '\n', targetEol),
    appended: missing,
  };
}

export interface RulesetFiles {
  readonly directory: string;
  readonly check: string;
  readonly main: string;
}

/**
 * Writes `temrax-check.ruleset.json` and `temrax-main.ruleset.json` outside the repository under
 * `<home>/.temrax/state/team-rulesets/<slug>/`.
 */
export function writeTeamRulesets(
  host: Host,
  root: string,
  repo: TeamRepositoryInfo,
  mode: TeamCheckMode,
): RulesetFiles {
  const home = realHome(host.home);
  const places = placesOf(home);
  const slugBase =
    (repo.name ?? basename(root)).replace(/[^a-zA-Z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '') ||
    'repository';
  const digest = createHash('sha256')
    .update(repo.name ?? root)
    .digest('hex')
    .slice(0, 12);
  const directory = join(places.state, 'team-rulesets', `${slugBase}-${digest}`);
  createOwnFolder(places.root, places.state, host.platform, host.environment);
  mkdirSync(directory, { recursive: true, mode: 0o700 });

  const target = {
    repositoryId: repo.id ?? 0,
    owner: repo.ownerLogin,
    mode,
  };
  const check = join(directory, CHECK_RULESET_FILE);
  const main = join(directory, MAIN_RULESET_FILE);
  const checkText = JSON.stringify(organizationCheckRuleset(target), null, 2) + '\n';
  const mainText = JSON.stringify(repositoryMainRuleset(target), null, 2) + '\n';
  if (
    !lstatSync(check, { throwIfNoEntry: false })?.isFile() ||
    readFileSync(check, 'utf8') !== checkText
  )
    writeFileSync(check, checkText, 'utf8');
  if (
    !lstatSync(main, { throwIfNoEntry: false })?.isFile() ||
    readFileSync(main, 'utf8') !== mainText
  )
    writeFileSync(main, mainText, 'utf8');
  return { directory, check, main };
}

export interface TeamNotesInput {
  readonly warning: string | null;
  readonly root: string;
  readonly team: TeamOptions;
  readonly repo: TeamRepositoryInfo;
  readonly commands: readonly TestCommandConfig[];
  readonly paths: readonly string[];
  readonly codeowners: CodeownersPlan;
  readonly rulesets: RulesetFiles;
}

/**
 * Filled-in `temrax doctor` command that asks GitHub to verify the active rulesets (`NAMES.md`),
 * or `null` when any argument is unknown or cannot be written safely across PowerShell, cmd, bash
 * and zsh (in which case `teamSetupNotes` names the values in prose instead of printing a command).
 */
export function teamDoctorCommand(root: string, repo: TeamRepositoryInfo): string | null {
  if (!repo.ghProgram || !repo.name) return null;
  const rootWord = shellWord(root.replaceAll('\\', '/'));
  const ghWord = shellWord(repo.ghProgram.replaceAll('\\', '/'));
  const nameWord = shellWord(repo.name);
  if (rootWord === null || ghWord === null || nameWord === null) return null;
  return `temrax doctor --verify-repository ${rootWord} --vcs github --gh ${ghWord} --repository-name ${nameWord}`;
}

/** Human-readable notes for `temrax init --team`; puts any enforcement warning first. */
export function teamSetupNotes({
  warning,
  root,
  team,
  repo,
  commands,
  paths,
  codeowners,
  rulesets,
}: TeamNotesInput): readonly string[] {
  const notes: string[] = [];
  if (warning) notes.push(warning);
  if (team.hasTeamHandle) {
    notes.push(
      'A GitHub team listed in CODEOWNERS must be visible and have write access to the repository.',
    );
  }
  if (codeowners.kind === 'proposal') {
    notes.push(
      `CODEOWNERS was left untouched (${codeowners.reason}). Add these lines to your CODEOWNERS file:\n${codeowners.lines.join('\n')}`,
    );
  } else if (codeowners.appended.length > 0) {
    notes.push(`Appended to ${CODEOWNERS_PATH}:\n${codeowners.appended.join('\n')}`);
  }
  notes.push(...teamPresetHints(commands, paths));
  if (repo.isPrivate !== false) {
    notes.push(
      'Private repository prerequisite before importing the organization ruleset: Settings -> Actions -> General -> Access -> "Accessible from repositories in the organization". Without this, GitHub refuses the first rule (note that this lets workflows in other repositories of the organization fetch files from this repository; see docs/delivery/team.md).',
    );
  }
  notes.push(
    `Ruleset files written outside the repository (nothing was changed on GitHub): ${rulesets.check} (organization: Settings -> Rules -> Rulesets -> New ruleset -> Import a ruleset) and ${rulesets.main} (repository: Settings -> Rules -> Rulesets -> New ruleset -> Import a ruleset).`,
  );
  const doctorCmd = teamDoctorCommand(root, repo);
  notes.push(
    doctorCmd !== null
      ? `After importing both rulesets on GitHub, verify the active rules with: ${doctorCmd}`
      : `After importing both rulesets on GitHub, run temrax doctor with --vcs github, --verify-repository for ${root}, --gh for ${repo.ghProgram ?? 'your GitHub CLI executable'}, and --repository-name for ${repo.name ?? 'your owner/name repository'}.`,
  );
  return notes;
}

export function buildTeamWorkflow(
  stack: string,
  commands: readonly TestCommandConfig[],
  paths: readonly string[],
  root?: string,
): string {
  return renderTeamWorkflow({
    version: runningTemraxVersion(),
    stack,
    commands,
    paths,
    root,
  });
}
