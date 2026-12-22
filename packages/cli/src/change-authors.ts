// Who wrote a change, for `temrax review run` without options: the client sessions that left a mark
// on its branch, each with the models its own record names, and the workers `temrax route` ran. The
// reviewer must come from another family than every author. So nothing is assumed here: what cannot
// be read ends in a question. `docs/design/review-command.md`, "The authors of a checkout".
import { lstatSync, realpathSync } from 'node:fs';
import type { EffectiveConfig } from '@temrax/core/config';
import { branchHistory } from '@temrax/observer';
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
import { RESULT_BYTES } from './observe-sources.ts';
import { CliRefusal } from './outcome.ts';
import { placesOf } from './places.ts';
import { namesProject, projectIdentity } from './project-identity.ts';
import { sessionModels } from './session-models.ts';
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

/** The models of the workers that `temrax route` ran for a commit of the change. */
function routedModels(host: Host, commits: ReadonlySet<string>): string[] {
  const root = placesOf(host.home).routerResults;
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
  const models: string[] = [];
  for (const { path, kind } of entriesBelow(root, (file) => file === 'result.json')) {
    if (kind !== 'file') continue;
    try {
      const { bytes } = readRecordFile(root, path, RESULT_BYTES);
      const { binding, attempts } = parseWorkResult(new TextDecoder().decode(bytes));
      if (commits.has(binding.head)) models.push(attempts[0].model);
    } catch {
      // Most results are reviews and QA plans. They have another form and wrote nothing.
    }
  }
  return models;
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
  const profile = models.find((entry) => bare(entry.model) === bare(model));
  if (profile) return { kind: 'author', family: profile.family, model: profile.model };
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
function marksFor(host: Host, { head }: Change, config: EffectiveConfig): Mark[] {
  const { sessions, refused } = readMarks(host);
  if (refused.some(({ reason }) => reason === 'unknown_format_version'))
    throw askForAuthors(
      config,
      'A newer Temrax left marks on this computer that this one cannot read. Update Temrax, or go on without them.',
    );
  const caller = callingSession(host.environment);
  if (caller === null) {
    if (startedByClient(host.environment))
      throw askForAuthors(config, 'Temrax cannot tell which session calls this command.');
    return sessions;
  }
  const at = (host.now?.() ?? new Date()).toISOString();
  return [...sessions, { ...caller, head, at, worktree: null }];
}

/** The authors of a change, or a refusal that asks for them. */
export async function changeAuthors(
  host: Host,
  change: Change,
  config: EffectiveConfig,
): Promise<Written> {
  const { repo, name, number, branch, head, base } = change;
  const marks = marksFor(host, change, config);
  const [history, project] = await Promise.all([
    branchHistory(repo.repository, { branch, head, base }, repo.git),
    projectIdentity(host.platform, repo.repository, name, repo.git),
  ]);
  const { commits, tips, since } = history;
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
  const models = routedModels(host, commits);
  if (writing.length === 0 && models.length === 0)
    throw askForAuthors(config, 'Temrax knows no session that wrote in this change.');
  for (const session of writing) {
    const own = sessionModels(host, session);
    if (own === null)
      throw askForAuthors(
        config,
        'A session that worked on this change does not say with which models.',
      );
    models.push(...own);
  }
  const authors = new Map<string, DeclaredAuthor>();
  for (const model of models) {
    const author = authorOf(config, model);
    if (author === null)
      throw askForAuthors(
        config,
        `A session that worked on this change used a model of which temrax.config.json does not say the family: ${/^[\w.[\]-]{1,64}$/u.test(model) ? model : 'its name cannot be shown'}.`,
      );
    authors.set(`${author.family}/${author.model}`, author);
  }
  return { entries: [...authors.values()], planning };
}

const NAMED_AUTHOR =
  /^(?<family>[a-z][a-z0-9_-]{0,63})(?::(?<model>[A-Za-z0-9][\w.[\]-]{0,127}))?$/u;

/**
 * What `--author <family>[:<model>]` says. The values are stored and shown, so only a family and a
 * model that the configuration can place pass. A model that is not named is recorded as unknown.
 */
export function namedAuthors(
  values: readonly string[],
  config: EffectiveConfig,
  needsModel: boolean,
): DeclaredAuthor[] {
  return values.map((value) => {
    const { family, model } = NAMED_AUTHOR.exec(value)?.groups ?? {};
    if (family === undefined || !config.models.some((profile) => profile.family === family))
      throw new CliRefusal(
        'author_unknown',
        `Option --author takes a family of the project, or a family and a model as <family>:<model>. This project knows ${familiesOf(config)}.`,
      );
    if (model === undefined) {
      if (needsModel)
        throw new CliRefusal(
          'author_model_missing',
          'In the single-family mode the model decides who may review. Write --author <family>:<model>.',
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
