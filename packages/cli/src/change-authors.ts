// Who wrote a change, for `temrax review run` without options: the client sessions that left a mark
// on its branch, each with the models its own record names, and the workers `temrax route` ran. The
// reviewer must come from another family than every author. So nothing is assumed here: what cannot
// be read ends in a question. `docs/design/review-command.md`, "The authors of a checkout".
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writtenByEntries, type EffectiveConfig } from '@temrax/core/config';
import { branchHistory, type BranchHistory } from '@temrax/observer';
import { bundledCatalog, modelProvider } from '@temrax/pricing';
import type { DeclaredAuthor } from '@temrax/review';
import { parseWorkResult } from '@temrax/schema/work-result';
import {
  callingSession,
  hookWorktree,
  readRecordFile,
  startedByClient,
  type SessionMark,
} from '@temrax/telemetry';
import type { GitRepository } from '@temrax/verify';
import type { Host } from './host.ts';
import { entriesBelow } from './observe.ts';
import { rootState } from './observe-root.ts';
import { RESULT_BYTES } from './observe-sources.ts';
import { CliRefusal } from './outcome.ts';
import { placesOf } from './places.ts';
import {
  namesProject,
  PROJECT_FILE,
  projectIdentity,
  type ProjectIdentity,
} from './project-identity.ts';
import { readSessionModels } from './session-models.ts';
import { readMarks } from './session-mark.ts';

export interface Change {
  readonly repo: GitRepository;
  /** `owner/name` on GitHub. */
  readonly name: string;
  readonly number: number;
  readonly branch: string;
  readonly head: string;
  /** The tip of the default branch. */
  readonly base: string;
}

export interface Written {
  readonly entries: readonly DeclaredAuthor[];
  /** How many sessions worked on the change and said that they plan and do not write. */
  readonly planning: number;
  /** The question that stays open beside the authors found, or `null`. Without its answer no review. */
  readonly open: CliRefusal | null;
}

type Mark = Pick<SessionMark, 'client' | 'session' | 'head' | 'at' | 'worktree'> &
  Partial<SessionMark>;

// A session says of itself that it plans or steers (`temrax observe session --role architect`).
const PLANS = 'architect';

/** The sessions of a change by what they did in it. In doubt a session wrote. */
export function sessionsOfChange(
  marks: readonly Mark[],
  is: {
    /** The mark stands on the change. */
    readonly ofChange: (mark: Mark) => boolean;
    /** A role named with this mark holds for the change. */
    readonly named: (mark: Mark) => boolean;
  },
) {
  const writing: Mark[] = [];
  let planning = 0;
  for (const own of Map.groupBy(marks, ({ session }) => session).values()) {
    // A session keeps the role it named until it names another one.
    let role: string | null = null;
    const of = own
      .toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at))
      .flatMap((mark) => {
        if (mark.role != null) role = is.named(mark) ? mark.role : null;
        return is.ofChange(mark) ? [{ mark, plans: role === PLANS }] : [];
      });
    const wrote = of.find(({ plans }) => !plans);
    if (wrote) writing.push(wrote.mark);
    else if (of.length > 0) planning++;
  }
  return { writing, planning };
}

// Reviews, QA plans and role results. They write nothing.
const READING_RESULTS = new Set(['1', '3']);

/** Whose the result in this folder is, by the project that was written beside it. */
function ownerOf(root: string, result: string, project: ProjectIdentity) {
  const beside = join(dirname(result), PROJECT_FILE);
  try {
    const text = new TextDecoder().decode(readRecordFile(root, beside, RESULT_BYTES).bytes);
    return namesProject(text, project) ? 'own' : 'other';
  } catch {
    return 'unknown';
  }
}

/** The models of the workers that `temrax route` ran for the change, and whether one stays unknown. */
function routedModels(
  host: Host,
  { commits, tips, since }: BranchHistory,
  project: ProjectIdentity,
) {
  const root = placesOf(host.home).routerResults;
  const models: string[] = [];
  let isWhole = true;
  const isOfBranch = (path: string) =>
    since !== null && (lstatSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0) >= since * 1000;
  const state = rootState(host.platform, root);
  if (state === 'absent') return { models, isWhole };
  if (state !== 'folder') return { models, isWhole: false };
  for (const { path, kind } of entriesBelow(root, (file) => file === 'result.json')) {
    if (kind !== 'file') {
      isWhole = false;
      continue;
    }
    let text = '';
    try {
      text = new TextDecoder().decode(readRecordFile(root, path, RESULT_BYTES).bytes);
      if (READING_RESULTS.has(/"schemaVersion"\s*:\s*([0-9]+)/u.exec(text)?.[1] ?? '')) continue;
      const { binding, attempts, worktreeClean } = parseWorkResult(text);
      // A worker that stopped before its first commit left its files on the commit it began at. Another
      // project can hold the same commit.
      const left =
        !worktreeClean &&
        tips.has(binding.head) &&
        isOfBranch(path) &&
        ownerOf(root, path, project) !== 'other';
      if (commits.has(binding.head) || left) models.push(attempts[0].model);
    } catch {
      // Cut off, or of a newer Temrax. It matters here when it names this branch, and when it is of this
      // project and no older than the branch, or of nobody knows which.
      const owner = ownerOf(root, path, project);
      const isNamed = [...commits, ...tips].some((id) => text.includes(id));
      const isOpen =
        owner === 'own' ? since === null || isOfBranch(path) : owner === 'unknown' && text === '';
      if (isNamed || isOpen) isWhole = false;
    }
  }
  return { models, isWhole };
}

// What a model's own name says when the price catalog does not know it yet.
const MAKERS = [
  ['claude-', 'anthropic'],
  ['gpt-', 'openai'],
  ['gemini-', 'google'],
] as const;

// One model has several spellings, with the date of its release or the size of its window.
const bare = (model: string) => model.replace(/\[[^\]]*\]$/u, '').replace(/-[0-9]{8}$/u, '');

/** The author a model is under this configuration, or `null` when its family stays open. */
export function authorOf({ models }: EffectiveConfig, model: string): DeclaredAuthor | null {
  const exact = models.filter((entry) => entry.model === model);
  if (exact.length > 0) {
    const families = new Set(exact.map(({ family }) => family));
    return families.size === 1
      ? { kind: 'author', family: exact[0]!.family, model: exact[0]!.model }
      : null;
  }
  const normalized = models.filter((entry) => bare(entry.model) === bare(model));
  if (normalized.length > 0) {
    const families = new Set(normalized.map(({ family }) => family));
    return families.size === 1
      ? { kind: 'author', family: normalized[0]!.family, model: normalized[0]!.model }
      : null;
  }
  const provider =
    modelProvider(bundledCatalog, model) ??
    MAKERS.find(([prefix]) => model.startsWith(prefix))?.[1];
  const families = new Set(
    models.filter((entry) => entry.provider === provider).map(({ family }) => family),
  );
  return families.size === 1 ? { kind: 'author', family: [...families][0]!, model } : null;
}

const familiesOf = (config: EffectiveConfig) =>
  [...new Set(config.models.map(({ family }) => family))].sort().join(', ');

const askForAuthors = (config: EffectiveConfig, cause: string) =>
  new CliRefusal(
    'authors_unknown',
    `${cause} Name every family that wrote in the change with --author <family>, once for each. This project knows ${familiesOf(config)}.`,
  );

/** The marks on this computer, and the calling session at the head, whether or not it left one. */
function marksFor(host: Host, { head }: Change, ask: (cause: string) => void): Mark[] {
  const { sessions, refused, unreadable } = readMarks(host);
  const [bad] = refused;
  if (unreadable)
    ask(
      'The session marks folder on this computer cannot be read, so a writer of this change may be missing.',
    );
  else if (refused.some(({ reason }) => reason === 'unknown_format_version'))
    ask(
      'A newer Temrax left marks on this computer that this one cannot read. Update Temrax, or go on without them.',
    );
  else if (bad)
    ask(
      `A mark of a session cannot be read, so it may be one of this change: ~/.temrax/state/session-marks/${bad.digest}.json. Delete it, or go on without it.`,
    );
  const caller = callingSession(host.environment);
  if (caller === null) {
    if (startedByClient(host.environment))
      ask('Temrax cannot tell which session calls this command.');
    return sessions;
  }
  const at = (host.now?.() ?? new Date()).toISOString();
  return [...sessions, { ...caller, head, at, worktree: null }];
}

/** The authors of a change as far as this computer knows them, and what it cannot tell. */
export async function changeAuthors(
  host: Host,
  change: Change,
  config: EffectiveConfig,
): Promise<Written> {
  const { repo, name, number, branch, head, base } = change;
  let open: CliRefusal | null = null;
  const ask = (cause: string) => void (open ??= askForAuthors(config, cause));
  const marks = marksFor(host, change, ask);
  const [history, project] = await Promise.all([
    branchHistory(repo.repository, { branch, head, base }, repo.git),
    projectIdentity(host.platform, repo.repository, name, repo.git),
  ]);
  const { commits, tips, since } = history;
  if (!history.isWhole) ask('Git does not show everything this branch held on this computer.');
  const worktree = hookWorktree(host.platform, repo.repository, realpathSync.native);
  const isHere = (mark: Mark) =>
    mark.project != null && namesProject(JSON.stringify(mark.project), project);
  const { writing, planning } = sessionsOfChange(marks, {
    ofChange: (mark) =>
      commits.has(mark.head) ||
      (mark.pullRequest === number && isHere(mark)) ||
      // Work that was not committed yet stands on the commit the branch began at.
      (since !== null &&
        worktree !== null &&
        mark.worktree === worktree &&
        tips.has(mark.head) &&
        Date.parse(mark.at) >= since * 1000),
    named: (mark) => isHere(mark) && (mark.pullRequest ?? number) === number,
  });
  const { models, isWhole } = routedModels(host, history, project);
  if (!isWhole) ask('A result of temrax route cannot be read, and it may be one of this change.');
  if (writing.length === 0 && models.length === 0)
    ask('Temrax knows no session that wrote in this change.');
  for (const session of writing) {
    const own = readSessionModels(host, session);
    models.push(...own.models);
    if (!own.complete) ask('A session that worked on this change does not say with which models.');
  }
  const authors = new Map<string, DeclaredAuthor>();
  for (const model of models) {
    const author = authorOf(config, model);
    if (author === null)
      ask(
        `A session that worked on this change used a model of which temrax.config.json does not say the family: ${/^[\w.[\]-]{1,64}$/u.test(model) ? model : 'its name cannot be shown'}.`,
      );
    else authors.set(`${author.family}/${author.model}`, author);
  }
  return { entries: [...authors.values()], planning, open };
}

const NAMED_AUTHOR =
  /^(?<family>[a-z][a-z0-9_-]{0,63})(?::(?<model>[A-Za-z0-9][\w.[\]-]{0,127}))?$/u;

/**
 * What `--author <family>[:<model>]` says. The values are stored and shown, so only a family and a
 * model that the configuration can place pass. A model that is not named is recorded as unknown,
 * unless it decides who reviews: in the single-family mode, and where `review.writtenBy` gives the work
 * of one model of this family reviewers of its own.
 */
export function namedAuthors(
  values: readonly string[],
  config: EffectiveConfig,
  { role, isSingleFamily }: { readonly role: string; readonly isSingleFamily: boolean },
): DeclaredAuthor[] {
  const hasOwnList = (family: string) =>
    writtenByEntries(config).some(
      (entry) =>
        entry.role === role &&
        entry.model !== undefined &&
        authorOf(config, entry.model)?.family === family,
    );
  return values.map((value) => {
    const { family, model } = NAMED_AUTHOR.exec(value)?.groups ?? {};
    if (family === undefined || !config.models.some((profile) => profile.family === family))
      throw new CliRefusal(
        'author_unknown',
        `Option --author takes a family of the project, or a family and a model as <family>:<model>. This project knows ${familiesOf(config)}.`,
      );
    if (model === undefined) {
      if (isSingleFamily || hasOwnList(family))
        throw new CliRefusal(
          'author_model_missing',
          `${isSingleFamily ? 'In the single-family mode' : 'In this project'} the model decides who may review. Write --author <family>:<model>.`,
        );
      return { kind: 'author', family, model: 'unknown' };
    }
    const author = authorOf(config, model);
    if (author?.family !== family)
      throw new CliRefusal(
        'author_unknown',
        'Option --author names a model that this project does not know as one of that family.',
      );
    return author;
  });
}
