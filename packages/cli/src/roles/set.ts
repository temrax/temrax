// `temrax roles set`: edits one or more cells of the role matrix in `temrax.config.json` in the
// working folder (both `clientRoles` and `router.assignments`, including configurations with
// several review roles). Writes atomically through the product's schema reader, preserves every
// unknown section byte for byte via `json-edit.ts`, and writes nothing on mismatch or refusal.
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigRefusal, fromVersion8, resolveConfig, reviewSettings } from '@temrax/core/config';
import type { ClientRole, EffectiveConfig } from '@temrax/core/config';
import { bundledCatalog, priceEntry } from '@temrax/pricing';
import { resolveCommit } from '@temrax/verify';
import type { Host } from '../host.ts';
import { configuredKeyNames } from '../keys.ts';
import { hostPath } from '../options.ts';
import { CliRefusal, EXIT } from '../outcome.ts';
import type { ExitCode } from '../outcome.ts';
import { gitExecutable } from '../settings.ts';
import { labelOf, providerOf, PROVIDERS, readComputer } from './computer.ts';
import { changesOf, editJson } from './json-edit.ts';
import { describeRoles, effortsOf } from './matrix.ts';
import type { RoleMatrix } from './matrix.ts';
import { fingerprintOf, isCommitted, readMain } from './read.ts';
import { OWN_FILE } from './template.ts';
import type { ConfigFile, Unit } from './template.ts';
import { appliedText } from './text.ts';
import type { Notice } from './text.ts';

type ClientName = ClientRole['client'];
const CLIENTS: readonly ClientName[] = ['claude-code', 'codex', 'antigravity'];
const IDENTIFIER = /^[a-z][a-z0-9_-]{0,63}$/u;
const FINGERPRINT = /^[0-9a-f]{12}$/u;
const INIT_FILES = [
  OWN_FILE,
  'AGENTS.md',
  'CLAUDE.md',
  '.claude/settings.json',
  '.claude/skills/temrax-*',
  '.agents/skills/temrax-*',
];

type ModelProfile = NonNullable<ConfigFile['models']>[number];
type Release = NonNullable<NonNullable<ConfigFile['security']>['providerData']>[number];

export interface CellEdit {
  readonly role: string;
  readonly client: ClientName | null;
  readonly remove: boolean;
  readonly callerModel: boolean;
  readonly models: readonly string[];
}

interface ParsedSet {
  readonly edits: readonly CellEdit[];
  readonly expect: string | undefined;
  readonly repository: string | undefined;
  readonly git: string | undefined;
}

const SET_HELP = [
  'temrax roles set --role <name> [--client <claude-code|codex|antigravity>]',
  '  --models <model>:<effort>[,...] | --remove [--expect <fingerprint>]',
  '  [--repository <path>] [--git <path>]',
  '',
  'Repeat --role ... to change several cells in one write. For a client cell,',
  'include "caller" in --models to try the caller model first. For a model',
  'outside the price catalog, prefix the provider: <provider>/<model>:<effort>.',
].join('\n');

const invalid = (name: string, takes: string) =>
  new CliRefusal('invalid_option', `option ${name} takes ${takes}`);

const changedMeanwhile = () =>
  new CliRefusal(
    'config_changed',
    `${OWN_FILE} is not the file this command was made for. Nothing was written. Run temrax roles and choose again.`,
  );

function parseSetArgs(argv: readonly string[]): ParsedSet {
  const edits: CellEdit[] = [];
  let current: {
    role: string;
    client?: ClientName;
    remove?: boolean;
    models?: string;
  } | null = null;
  let expect: string | undefined;
  let repository: string | undefined;
  let git: string | undefined;

  const flush = () => {
    if (!current) return;
    if (current.remove && current.models !== undefined)
      throw new CliRefusal(
        'invalid_option',
        'use either --models or --remove for a role, not both',
      );
    if (!current.remove && current.models === undefined)
      throw new CliRefusal(
        'missing_option',
        `option --models or --remove is required for --role ${current.role}`,
      );
    const tokens =
      current.models === undefined ? [] : current.models.split(',').map((item) => item.trim());
    if (tokens.includes('')) throw invalid('--models', 'comma-separated <model>:<effort> entries');
    const callerCount = tokens.filter((item) => item === 'caller').length;
    if (callerCount > 1) throw invalid('--models', 'caller at most once');
    if (callerCount > 0 && current.client === undefined)
      throw invalid('--models', 'caller only with --client');
    const models = tokens.filter((item) => item !== 'caller');
    if (!current.remove && callerCount === 0 && models.length === 0)
      throw invalid('--models', 'at least one <model>:<effort>');
    if (new Set(models).size < models.length)
      throw invalid('--models', 'each <model>:<effort> once');
    edits.push({
      role: current.role,
      client: current.client ?? null,
      remove: Boolean(current.remove),
      callerModel: callerCount > 0,
      models,
    });
    current = null;
  };

  const nextValue = (index: number, option: string): string => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--'))
      throw new CliRefusal('invalid_option', `option ${option} needs a value`);
    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--role') {
      flush();
      const role = nextValue(index, '--role');
      if (!IDENTIFIER.test(role))
        throw invalid('--role', 'a lowercase role identifier (a-z, 0-9, -, _)');
      current = { role };
      index += 1;
    } else if (arg === '--client') {
      if (!current) throw new CliRefusal('invalid_option', 'give --role before --client');
      if (current.client !== undefined)
        throw new CliRefusal('invalid_option', 'option --client is given twice for one role');
      const value = nextValue(index, '--client');
      if (!(CLIENTS as readonly string[]).includes(value))
        throw invalid('--client', `one of ${CLIENTS.join(', ')}`);
      current.client = value as ClientName;
      index += 1;
    } else if (arg === '--models') {
      if (!current) throw new CliRefusal('invalid_option', 'give --role before --models');
      if (current.models !== undefined)
        throw new CliRefusal('invalid_option', 'option --models is given twice for one role');
      current.models = nextValue(index, '--models');
      index += 1;
    } else if (arg === '--remove') {
      if (!current) throw new CliRefusal('invalid_option', 'give --role before --remove');
      if (current.remove)
        throw new CliRefusal('invalid_option', 'option --remove is given twice for one role');
      current.remove = true;
    } else if (arg === '--expect') {
      if (expect !== undefined)
        throw new CliRefusal('invalid_option', 'option --expect is given twice');
      expect = nextValue(index, '--expect');
      if (!FINGERPRINT.test(expect))
        throw invalid('--expect', 'the 12-character fingerprint that temrax roles shows');
      index += 1;
    } else if (arg === '--repository') {
      if (repository !== undefined)
        throw new CliRefusal('invalid_option', 'option --repository is given twice');
      repository = nextValue(index, '--repository');
      index += 1;
    } else if (arg === '--git') {
      if (git !== undefined) throw new CliRefusal('invalid_option', 'option --git is given twice');
      git = nextValue(index, '--git');
      index += 1;
    } else {
      throw new CliRefusal(
        'invalid_option',
        arg.startsWith('--') ? 'unknown option' : 'positional arguments are not accepted',
      );
    }
  }
  flush();
  if (edits.length === 0) throw new CliRefusal('missing_option', 'option --role is required');
  const keys = edits.map(({ role, client }) => `${role}@${client ?? 'temrax'}`);
  if (new Set(keys).size < keys.length)
    throw new CliRefusal('invalid_option', 'the same role cell is given twice');
  return { edits, expect, repository, git };
}

function parseUnit(spec: string, config: EffectiveConfig, payment: 'subscription' | 'api'): Unit {
  const slash = spec.indexOf('/');
  const explicitProvider =
    slash > 0 && Object.hasOwn(PROVIDERS, spec.slice(0, slash)) ? spec.slice(0, slash) : null;
  const body = explicitProvider ? spec.slice(slash + 1) : spec;
  const match = /^(.+):([a-z][a-z0-9_-]*)$/u.exec(body);
  if (!match)
    throw invalid(
      '--models',
      '<model>:<effort> (or <provider>/<model>:<effort>), for example gpt-6.1-sol:xhigh',
    );
  const [, model, effort] = match;
  const known = config.models.find(
    (profile) =>
      profile.model === model && (!explicitProvider || profile.provider === explicitProvider),
  );
  const catalog = priceEntry(bundledCatalog, model!);
  const provider =
    explicitProvider ??
    known?.provider ??
    catalog?.provider ??
    Object.entries(PROVIDERS).find(([, { family }]) => model!.startsWith(`${family}-`))?.[0];
  const family = known?.family ?? (provider && providerOf(provider)?.family);
  if (!provider || !family)
    throw invalid(
      '--models',
      'a known model or <provider>/<model>:<effort> with provider openai, anthropic or google',
    );
  const efforts = effortsOf(provider, model!, payment);
  if (efforts && !efforts.includes(effort!))
    throw invalid('--models', `one of the efforts ${efforts.join(', ')} for ${model}`);
  return { provider, family, model: model!, effort: effort! };
}

const sameUnit = (a: Unit, b: Pick<ModelProfile, 'provider' | 'family' | 'model' | 'effort'>) =>
  a.provider === b.provider &&
  a.family === b.family &&
  a.model === b.model &&
  a.effort === b.effort;

function profileSlug(unit: Unit): string {
  const clean = unit.model
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  const base = /^[a-z]/u.test(clean)
    ? `${clean}-${unit.effort}`
    : `${unit.provider}-${clean || 'model'}-${unit.effort}`;
  return base.slice(0, 58);
}

function tidy(before: ConfigFile, after: ConfigFile): ConfigFile {
  const plain = JSON.parse(JSON.stringify(after)) as Record<string, unknown>;
  const old = before as unknown as Record<string, unknown>;
  const isEmpty = (value: unknown) => JSON.stringify(value) === '{}';
  return Object.fromEntries(
    Object.entries(plain).filter(([key, value]) => !isEmpty(value) || isEmpty(old[key])),
  ) as unknown as ConfigFile;
}

function ensureReleases(
  before: ConfigFile,
  after: ConfigFile,
  touchedTemraxRoles: ReadonlySet<string>,
): readonly Release[] | undefined {
  const existing = before.security?.providerData;
  const requiredReview = new Set((after.review?.required ?? []).map(({ role }) => role));
  const requiredQa = new Set((after.qa?.required ?? []).map(({ role }) => role));
  const policyRoles = new Set((after.review?.familyPolicy ?? []).map(({ role }) => role));
  const hasEnforced =
    existing !== undefined ||
    requiredReview.size > 0 ||
    requiredQa.size > 0 ||
    policyRoles.size > 0;
  if (!hasEnforced) return undefined;

  const models = after.models ?? [];
  const beforeModels = before.models ?? [];
  const providersOf = (
    assignments: readonly { readonly role: string; readonly profiles: readonly string[] }[],
    pool: readonly ModelProfile[],
    filter: (role: string) => boolean,
  ) =>
    new Set(
      assignments
        .filter(({ role }) => filter(role))
        .flatMap(({ profiles }) => profiles)
        .map((id) => pool.find((m) => m.id === id)?.provider)
        .filter((provider): provider is string => provider !== undefined),
    );

  const isQa = (file: ConfigFile, role: string) =>
    (file.qa?.required ?? []).some((entry) => entry.role === role);
  const isWork = (file: ConfigFile, role: string) => (file.work?.roles ?? []).includes(role);
  const isReview = (file: ConfigFile, role: string) => !isQa(file, role) && !isWork(file, role);

  const oldReview = providersOf(
    before.router?.assignments ?? [],
    beforeModels,
    (r) => touchedTemraxRoles.has(r) && isReview(before, r),
  );
  const oldQa = providersOf(
    before.router?.assignments ?? [],
    beforeModels,
    (r) => touchedTemraxRoles.has(r) && isQa(before, r),
  );
  const nowReview = providersOf(after.router?.assignments ?? [], models, (r) => isReview(after, r));
  const nowQa = providersOf(after.router?.assignments ?? [], models, (r) => isQa(after, r));
  const touchedReview = providersOf(
    after.router?.assignments ?? [],
    models,
    (r) => touchedTemraxRoles.has(r) && isReview(after, r),
  );
  const touchedQa = providersOf(
    after.router?.assignments ?? [],
    models,
    (r) => touchedTemraxRoles.has(r) && isQa(after, r),
  );

  const releases: Release[] = (existing ?? []).flatMap((release): Release[] => {
    const ended: ('review' | 'qa')[] = [];
    if (oldReview.has(release.provider) && !nowReview.has(release.provider)) ended.push('review');
    if (oldQa.has(release.provider) && !nowQa.has(release.provider)) ended.push('qa');
    if (ended.length === 0) return [release];
    const operations = release.operations.filter((op) => !ended.some((e) => e === op));
    if (operations.length === 0) return [];
    const qaOnly = operations.every((op) => op === 'qa');
    return [{ ...release, operations, sides: qaOnly ? ['base'] : release.sides }];
  });

  const need = (provider: string, operation: 'review' | 'qa', sides: Release['sides']) => {
    const at = releases.findIndex((r) => r.provider === provider);
    const current = releases[at];
    if (!current) {
      releases.push({ provider, operations: [operation], sides, attachments: false });
      return;
    }
    releases[at] = {
      ...current,
      operations: [...new Set([...current.operations, operation])],
      sides: [...new Set([...current.sides, ...sides])],
    };
  };

  for (const provider of touchedReview) need(provider, 'review', ['base', 'candidate']);
  for (const provider of touchedQa) need(provider, 'qa', ['base']);
  return releases.length > 0 ? releases : undefined;
}

export function applyRoleEdits(
  file: ConfigFile,
  config: EffectiveConfig,
  edits: readonly CellEdit[],
): ConfigFile {
  const payment = config.router.route === 'api-first' ? 'api' : 'subscription';
  const models: ModelProfile[] = [...(file.models ?? [])];
  let assignments = [...(file.router?.assignments ?? [])];
  let clientList = [...(file.clientRoles ?? [])];
  let reviewRequired = file.review?.required ? [...file.review.required] : undefined;
  let familyPolicy = file.review?.familyPolicy ? [...file.review.familyPolicy] : undefined;
  let qaRequired = file.qa?.required ? [...file.qa.required] : undefined;
  let workRoles = file.work?.roles ? [...file.work.roles] : undefined;

  const touchedProfileIds = new Set<string>();
  const touchedTemraxRoles = new Set<string>();

  const idFor = (unit: Unit): string => {
    const known = models.find((profile) => sameUnit(unit, profile));
    if (known) return known.id;
    const base = profileSlug(unit);
    let id = base;
    for (let next = 2; models.some((profile) => profile.id === id); next += 1)
      id = `${base}-${next}`;
    models.push({ id, ...unit });
    return id;
  };

  // First apply removals so a role moving between client and Temrax in one call is accepted.
  for (const edit of edits) {
    if (!edit.remove) continue;
    if (edit.client !== null) {
      const idx = clientList.findIndex(
        (entry) => entry.role === edit.role && entry.client === edit.client,
      );
      if (idx >= 0) {
        for (const id of clientList[idx]!.profiles ?? []) touchedProfileIds.add(id);
        clientList.splice(idx, 1);
      }
    } else {
      touchedTemraxRoles.add(edit.role);
      const idx = assignments.findIndex((entry) => entry.role === edit.role);
      if (idx >= 0) {
        for (const id of assignments[idx]!.profiles) touchedProfileIds.add(id);
        assignments.splice(idx, 1);
      }
      if (reviewRequired) reviewRequired = reviewRequired.filter((e) => e.role !== edit.role);
      if (familyPolicy) familyPolicy = familyPolicy.filter((e) => e.role !== edit.role);
      if (qaRequired) qaRequired = qaRequired.filter((e) => e.role !== edit.role);
      if (workRoles) workRoles = workRoles.filter((role) => role !== edit.role);
    }
  }

  for (const edit of edits) {
    if (edit.remove) continue;
    const units = edit.models.map((spec) => parseUnit(spec, config, payment));
    const profileIds = [...new Set(units.map(idFor))];

    if (edit.client !== null) {
      if (assignments.some((entry) => entry.role === edit.role))
        throw new CliRefusal(
          'client_role_routed',
          `Temrax starts ${edit.role} itself. Change it without --client, or remove the Temrax role first.`,
        );
      const nextEntry: ClientRole = {
        role: edit.role,
        client: edit.client,
        ...(edit.callerModel ? { callerModel: true as const } : {}),
        ...(profileIds.length > 0 ? { profiles: profileIds } : {}),
      };
      const idx = clientList.findIndex(
        (entry) => entry.role === edit.role && entry.client === edit.client,
      );
      if (idx >= 0) {
        for (const id of clientList[idx]!.profiles ?? []) touchedProfileIds.add(id);
        clientList[idx] = nextEntry;
      } else {
        clientList.push(nextEntry);
      }
    } else {
      if (clientList.some((entry) => entry.role === edit.role))
        throw new CliRefusal(
          'client_role_routed',
          `${edit.role} is a client role. Pass --client to edit it, or remove its client entries first.`,
        );
      touchedTemraxRoles.add(edit.role);
      const idx = assignments.findIndex((entry) => entry.role === edit.role);
      if (idx >= 0) {
        for (const id of assignments[idx]!.profiles) touchedProfileIds.add(id);
        assignments[idx] = { role: edit.role, profiles: profileIds };
      } else {
        assignments.push({ role: edit.role, profiles: profileIds });
      }
    }
  }

  // Prune only profiles that were replaced/removed by this command and are now unreferenced.
  const stillUsed = new Set<string>([
    ...assignments.flatMap(({ profiles }) => profiles),
    ...clientList.flatMap(({ profiles = [] }) => profiles),
  ]);
  const prunedModels = models.filter(
    (profile) => stillUsed.has(profile.id) || !touchedProfileIds.has(profile.id),
  );

  const nextReview = file.review
    ? {
        ...file.review,
        required: reviewRequired && reviewRequired.length > 0 ? reviewRequired : undefined,
        familyPolicy: familyPolicy && familyPolicy.length > 0 ? familyPolicy : undefined,
      }
    : undefined;
  const reviewEnded =
    (file.review?.required?.length ?? 0) > 0 && (reviewRequired?.length ?? 0) === 0;
  const nextQa =
    qaRequired && qaRequired.length > 0 ? { ...file.qa, required: qaRequired } : undefined;
  const nextWork = file.work
    ? {
        ...file.work,
        roles: workRoles && workRoles.length > 0 ? workRoles : undefined,
      }
    : undefined;

  const draft: ConfigFile = {
    ...file,
    schemaVersion: clientList.length > 0 ? Math.max(file.schemaVersion, 10) : file.schemaVersion,
    router:
      file.router || assignments.length > 0
        ? {
            ...file.router,
            assignments: assignments.length > 0 ? assignments : undefined,
          }
        : undefined,
    models: prunedModels.length > 0 ? prunedModels : undefined,
    ...(clientList.length > 0
      ? { clientRoles: clientList }
      : file.clientRoles !== undefined
        ? { clientRoles: undefined }
        : {}),
    ...(nextReview !== undefined ? { review: nextReview } : {}),
    ...(file.qa !== undefined ? { qa: nextQa } : {}),
    ...(nextWork !== undefined ? { work: nextWork } : {}),
    ...(reviewEnded && file.mergeGovernance
      ? { mergeGovernance: { ...file.mergeGovernance, verdict: undefined } }
      : {}),
  };

  const releases = ensureReleases(file, draft, touchedTemraxRoles);
  const byKey =
    (file.router?.route ?? config.router.route) === 'api-first' && touchedTemraxRoles.size > 0;
  const touchedJobs = assignments
    .filter(({ role }) => touchedTemraxRoles.has(role))
    .flatMap(({ profiles }) => profiles)
    .map((id) => prunedModels.find((profile) => profile.id === id))
    .filter((profile): profile is ModelProfile => profile !== undefined);
  const credentialNames = byKey ? [...(file.credentials?.names ?? [])] : null;
  if (credentialNames) {
    for (const { provider, credentialName } of touchedJobs)
      if (
        credentialName === undefined &&
        !credentialNames.some((entry) => entry.provider === provider)
      )
        credentialNames.push({ provider, name: `TEMRAX_${provider.toUpperCase()}_API_KEY` });
  }
  const withReleases: ConfigFile = {
    ...draft,
    ...(credentialNames && credentialNames.length > (file.credentials?.names?.length ?? 0)
      ? { credentials: { ...file.credentials, names: credentialNames } }
      : {}),
    ...(releases !== undefined || file.security?.providerData !== undefined
      ? {
          security: { ...file.security, providerData: releases },
        }
      : {}),
  };

  return tidy(file, withReleases);
}

function readOwnFile(file: string): string {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat)
    throw new CliRefusal('config_refused', `There is no ${OWN_FILE}. Run temrax init first.`);
  if (!stat.isFile() || stat.nlink !== 1)
    throw new CliRefusal('config_refused', `${OWN_FILE} is a link or no file.`);
  return readFileSync(file, 'utf8');
}

function accepted(text: string, otherwise: string): EffectiveConfig {
  try {
    return resolveConfig({ project: text });
  } catch (error) {
    if (!(error instanceof ConfigRefusal)) throw error;
    throw new CliRefusal('config_refused', `${otherwise} (${error.code}) Nothing was written.`);
  }
}

function replaceFile(root: string, previous: string, text: string) {
  const file = join(root, OWN_FILE);
  const temporary = join(root, `.${OWN_FILE}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    const { mode } = lstatSync(file);
    writeFileSync(temporary, text, { flag: 'wx', mode, flush: true });
    if (readOwnFile(file) !== previous) throw changedMeanwhile();
    renameSync(temporary, file);
  } catch (error) {
    if (error instanceof CliRefusal) throw error;
    throw new CliRefusal('config_unwritable', `${OWN_FILE} could not be written. It is unchanged.`);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function noticesFor(
  before: { readonly config: EffectiveConfig; readonly matrix: RoleMatrix },
  after: { readonly config: EffectiveConfig; readonly matrix: RoleMatrix },
): Notice[] {
  const notices: Notice[] = [];
  const oldReview = new Set(reviewSettings(before.config).required.map(({ role }) => role));
  const nowReview = new Set(reviewSettings(after.config).required.map(({ role }) => role));
  for (const role of oldReview) {
    if (!nowReview.has(role))
      notices.push({
        check: true,
        text: `Review turns off for role ${role}. Changes then merge without that review.`,
      });
  }
  const oldQa = new Set(
    fromVersion8(before.config) ? (before.config.qa?.required ?? []).map(({ role }) => role) : [],
  );
  const nowQa = new Set(
    fromVersion8(after.config) ? (after.config.qa?.required ?? []).map(({ role }) => role) : [],
  );
  for (const role of oldQa) {
    if (!nowQa.has(role))
      notices.push({ check: true, text: `The QA plan turns off for role ${role}.` });
  }
  const providers = new Set([
    ...before.matrix.shares.map(({ provider }) => provider),
    ...after.matrix.shares.map(({ provider }) => provider),
  ]);
  for (const provider of providers) {
    const old = before.matrix.shares.find((s) => s.provider === provider);
    const now = after.matrix.shares.find((s) => s.provider === provider);
    if (!now) {
      notices.push({ check: false, text: `${labelOf(provider)} no longer receives project data.` });
      continue;
    }
    const more =
      now.operations.some((op) => !old?.operations.includes(op)) ||
      now.sides.some((side) => !old?.sides.includes(side));
    if (more)
      notices.push({
        check: true,
        text: `${labelOf(provider)} may receive project data: ${now.operations.join(', ')}, ${now.sides.join(' and ')}.`,
      });
  }
  return notices;
}

export async function setRoles(argv: readonly string[], host: Host): Promise<ExitCode> {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    host.write(SET_HELP);
    return EXIT.passed;
  }
  const parsed = parseSetArgs(argv);
  const fakeOptions = {
    value: (name: string) =>
      name === '--repository' ? parsed.repository : name === '--git' ? parsed.git : undefined,
    flag: () => false,
    values: () => [],
  };
  const root =
    parsed.repository === undefined
      ? process.cwd()
      : hostPath(host, parsed.repository, '--repository');
  const git = gitExecutable(host, fakeOptions);
  const text = readOwnFile(join(root, OWN_FILE));
  if (parsed.expect !== undefined && parsed.expect !== fingerprintOf(text))
    throw changedMeanwhile();

  const config = accepted(
    text,
    `Temrax does not accept the present ${OWN_FILE}. Correct it first.`,
  );
  const file = JSON.parse(text) as ConfigFile;
  if (file.schemaVersion < 7)
    throw new CliRefusal('config_refused', `${OWN_FILE} needs schemaVersion 7 or newer first.`);

  const next = applyRoleEdits(file, config, parsed.edits);
  const changes = changesOf(file, next);
  const edited = changes.length === 0 ? text : editJson(text, { ...next });
  const nextConfig = accepted(edited, 'Temrax would not accept the new file.');
  const computer = readComputer(host, configuredKeyNames(nextConfig));
  const before = { config, matrix: describeRoles(config, computer) };
  const after = { config: nextConfig, matrix: describeRoles(nextConfig, computer) };

  if (changes.length > 0) replaceFile(root, text, edited);
  const main = await readMain(root, git);
  const head = await resolveCommit({ repository: root, git }, 'HEAD');
  host.write(
    appliedText({
      changes,
      notices: noticesFor(before, after),
      matrix: after.matrix,
      fingerprint: fingerprintOf(edited),
      main: main.branch,
      inEffect: main.file.state === 'read' && main.file.fingerprint === fingerprintOf(edited),
      setupFiles:
        head !== null && (await isCommitted(root, head, git))
          ? null
          : INIT_FILES.filter((path) => existsSync(join(root, path.replace('*', 'ship')))),
    }),
  );
  return EXIT.passed;
}
