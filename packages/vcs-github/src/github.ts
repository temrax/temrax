// The GitHub adapter of the core `Vcs` contract (REQ-VCS-002 in part,
// REQ-GATE-012 in part). It reads a pull request, puts it into the target's merge queue bound to the
// expected head, and keeps reports in the local records repository. Only the single-user gate
// can select a conditional fast-forward, on a default branch whose rules allow it.
// `docs/design/vcs-github.md` is the note.
import { setTimeout as delay } from 'node:timers/promises';
import { classifyGhResult, type GhFailure, type GhRunner } from '@temrax/core';
import { AdapterRefusal, isReviewReport } from '@temrax/core/vcs';
import type {
  HandOver,
  MergeRequest,
  MergeResult,
  PullRequest,
  PullTarget,
  ReportReceipt,
  ReportStore,
  ReviewReport,
  Vcs,
  VcsCapabilities,
} from '@temrax/core/vcs';
import {
  ACCOUNT_QUERY,
  ADVANCE_MUTATION,
  LANDING_QUERY,
  MERGE_LANDING_QUERY,
  landingRepository,
  takesAsIs,
  updateRefused,
  ANSWER_LIMIT,
  readAccountAnswer,
  branchName,
  decodeAnswer,
  DEFAULT_BRANCH_QUERY,
  ENQUEUE_MUTATION,
  enqueuedEntry,
  HEAD_CHECKS_QUERY,
  isMissingPull,
  isMissingRepository,
  PlatformUnavailable,
  READ_QUERY,
  readDefaultBranch,
  readNonRequiredRedChecks,
  readOrderAnswer,
  readPullAnswer,
  type PlatformPull,
} from './answers.ts';
import { checkAdvance, commitShape, earlierBase, mergeTree, type LocalRepository } from './git.ts';
import { openInstallation, type GitHubAppOptions } from './installation.ts';

export type GitHubRunner = GhRunner;

export interface GitHubVcsOptions {
  /** The repository at the platform, `owner/name`. */
  readonly repository: string;
  /** The platform host; `github.com` when absent. */
  readonly host?: string;
  /**
   * The default branch this delivery was bound to. Absent, the first answer binds the name GitHub
   * reports. Any later answer with another name is `wrong_target`.
   */
  readonly target?: string;
  readonly runner: GitHubRunner;
  /** The local records repository, where merge trees are computed. */
  readonly local: LocalRepository;
  /** Where reports are kept; nothing is written to the platform. */
  readonly reports: ReportStore;
  /** Waits between two reads after the write; the timer when absent. */
  readonly pause?: (milliseconds: number) => Promise<unknown>;
}

export type GitHubAppVcsOptions = Omit<GitHubVcsOptions, 'runner' | 'host'> & GitHubAppOptions;

interface Connection {
  currentAccount(): Promise<string>;
  graphql(
    query: string,
    variables: Readonly<Record<string, string | number>>,
  ): ReturnType<typeof graphqlCall>;
}

export { PlatformUnavailable };

const repositoryName = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u;
const hostName =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;
const objectId = /^[0-9a-f]{40}$/u;
// A pull request number is a GraphQL `Int`.
const isNumber = (id: unknown): id is number =>
  Number.isSafeInteger(id) && (id as number) > 0 && (id as number) <= 2_147_483_647;

/** The platform repository and host an adapter names, and the branch it is bound to, checked. */
export interface PlatformTarget {
  readonly owner: string;
  readonly name: string;
  readonly host: string;
  readonly target?: string;
}

/** Preserve the published adapters' optional host at their boundary. */
export function adapterOptions<T extends { repository: string; host?: string }>(options: T) {
  return { ...options, host: options.host ?? 'github.com' };
}

/** Checks the names of `options`; any malformed name is `invalid_repository`. */
export function platformTarget(options: {
  readonly repository: string;
  readonly host: string;
  readonly target?: string;
}): PlatformTarget {
  const host = options.host;
  const { target } = options;
  if (
    typeof options.repository !== 'string' ||
    !repositoryName.test(options.repository) ||
    !hostName.test(host) ||
    (target !== undefined && !branchName.test(target))
  )
    throw new AdapterRefusal('invalid_repository');
  const [owner = '', name = ''] = options.repository.split('/');
  return { owner, name, host, target };
}

/** One GraphQL call through `runner`: its exit and the decoded answer, or `null` when it is none. */
export async function graphqlCall(
  runner: GitHubRunner,
  host: string,
  fields: readonly string[],
): Promise<{
  readonly exit: number;
  readonly document: ReturnType<typeof decodeAnswer>;
  readonly stdout?: Uint8Array;
  readonly failure?: GhFailure;
  readonly retryAfter?: string;
}> {
  const answer = await runner.run(
    ['api', 'graphql', '--hostname', host, '--include', ...fields],
    null,
    ANSWER_LIMIT,
  );
  if (answer.exit === null) throw new PlatformUnavailable('the GitHub call did not complete');
  const classified = classifyGhResult(answer.exit, answer.stdout);
  const failure = answer.failure ?? classified.failure;
  const retryAfter = answer.retryAfter ?? classified.retryAfter;
  return {
    exit: answer.exit,
    document: decodeAnswer(answer.stdout),
    stdout: answer.stdout,
    ...(failure === undefined ? {} : { failure }),
    ...(retryAfter === undefined ? {} : { retryAfter }),
  };
}

/** Also used by verification, which can approve a plan before a pull request exists. */
export async function githubAccount(runner: GitHubRunner, host = 'github.com'): Promise<string> {
  const { exit, document, failure, retryAfter } = await graphqlCall(runner, host, [
    '-f',
    `query=${ACCOUNT_QUERY}`,
  ]);
  if (failure === 'rate_limit')
    throw new PlatformUnavailable('GitHub rate limit reached', 'rate_limit', retryAfter);
  if (exit !== 0) throw new PlatformUnavailable('the GitHub account read failed', failure);
  if (document === null) throw new AdapterRefusal('invalid_record');
  return readAccountAnswer(document);
}

/** The default branch GitHub reports now, with its tip. Its name can be one Temrax does not accept. */
export async function githubDefaultBranch(
  options: Pick<GitHubVcsOptions, 'repository' | 'host' | 'runner'>,
) {
  const { owner, name, host } = platformTarget(adapterOptions(options));
  const { exit, document, failure, retryAfter } = await graphqlCall(options.runner, host, [
    '-f',
    `query=${DEFAULT_BRANCH_QUERY}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `name=${name}`,
  ]);
  if (failure === 'rate_limit')
    throw new PlatformUnavailable('GitHub rate limit reached', 'rate_limit', retryAfter);
  if (failure === 'sso') throw new PlatformUnavailable('GitHub SSO authorization required', 'sso');
  if (exit !== 0 && isMissingRepository(document)) throw new AdapterRefusal('missing_repository');
  if (exit !== 0)
    throw new PlatformUnavailable('the GitHub default branch read failed', failure, retryAfter);
  if (document === null) throw new AdapterRefusal('invalid_record');
  return readDefaultBranch(document);
}

/**
 * Reads red GitHub status checks for `head` that are not required by the default branch.
 * Never throws and never stops delivery: any failure or unreadable answer returns `[]`.
 */
export async function githubHeadRedChecks(
  options: Pick<GitHubVcsOptions, 'repository' | 'host' | 'runner'> & { readonly head: string },
): Promise<readonly string[]> {
  if (!objectId.test(options.head)) return [];
  try {
    const { owner, name, host } = platformTarget(adapterOptions(options));
    const { exit, document, failure } = await graphqlCall(options.runner, host, [
      '-f',
      `query=${HEAD_CHECKS_QUERY}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-f',
      `oid=${options.head}`,
    ]);
    if (exit !== 0 || failure !== undefined || document === null) return [];
    return readNonRequiredRedChecks(document);
  } catch {
    return [];
  }
}

/** The same target matrix for a pull request read and doctor's active branch rules. */
export function githubCapabilities(target: { readonly queue: boolean }): VcsCapabilities {
  return {
    queue: target.queue ? 'available' : 'blocked',
    requiredCheck: 'available',
    checkStatusWithSha: 'available',
    draftStatus: 'available',
    codeOwnerApproval: 'available',
    soleWriter: 'blocked',
    conditionalUpdate: 'blocked',
  };
}

// GitHub can show the new tip seconds before it closes the pull request.
const CONFIRMATION_WAITS_MS = [0, 500, 1000, 1500, 3000, 4000];

class GitHubAdapter implements Vcs {
  private readonly owner: string;
  private readonly name: string;
  // The one branch this adapter lands on; see "The target branch" in the note.
  #target: string | undefined;
  readonly #connection: Connection;
  private readonly local: LocalRepository;
  private readonly reports: ReportStore;
  private readonly pause: NonNullable<GitHubVcsOptions['pause']>;
  readonly fastForward?: NonNullable<Vcs['fastForward']>;
  readonly handOver?: NonNullable<Vcs['handOver']>;

  constructor(
    platform: PlatformTarget,
    options: Pick<GitHubVcsOptions, 'local' | 'reports' | 'pause'>,
    connection: Connection,
    personal = false,
  ) {
    this.owner = platform.owner;
    this.name = platform.name;
    this.#target = platform.target;
    this.#connection = connection;
    this.local = options.local;
    this.reports = options.reports;
    this.pause = options.pause ?? delay;
    if (personal) {
      this.fastForward = (request) => this.advance(request, false);
      this.handOver = (request) => this.advance(request, true);
    }
  }

  currentAccount(): Promise<string> {
    return this.#connection.currentAccount();
  }

  target(): string | undefined {
    return this.#target;
  }

  /** The pull request as the platform holds it now. */
  private async snapshot(id: number): Promise<PlatformPull> {
    const { exit, document, failure, retryAfter } = await this.#connection.graphql(READ_QUERY, {
      owner: this.owner,
      name: this.name,
      number: id,
    });
    if (failure === 'rate_limit')
      throw new PlatformUnavailable('GitHub rate limit reached', 'rate_limit', retryAfter);
    if (document !== null && isMissingPull(document)) throw new AdapterRefusal('missing_pr');
    if (exit !== 0) throw new PlatformUnavailable('the GitHub read failed', failure, retryAfter);
    if (document === null) throw new AdapterRefusal('invalid_record');
    const pull = readPullAnswer(document, id);
    this.#target ??= pull.target;
    if (pull.target !== this.#target) throw new AdapterRefusal('wrong_target');
    return pull;
  }

  async order(id: number) {
    const { exit, document } = await this.#connection.graphql(
      'query ($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { title body } } }',
      { owner: this.owner, name: this.name, number: id },
    );
    if (exit !== 0 || document === null) return null;
    return normalizedOrder(readOrderAnswer(document));
  }

  async openDraft(): Promise<PullRequest> {
    throw new AdapterRefusal('unsupported');
  }

  async ready(): Promise<PullRequest> {
    throw new AdapterRefusal('unsupported');
  }

  async read(id: number): Promise<PullRequest> {
    return (await this.readTarget(id)).pull;
  }

  async readTarget(id: number): Promise<PullTarget> {
    if (!isNumber(id)) throw new AdapterRefusal('invalid_input');
    const platform = await this.snapshot(id);
    return {
      pull: pullOf(id, platform),
      capabilities: githubCapabilities(platform),
      branch: platform.branch,
      ...(platform.landedCommit ? { landedCommit: platform.landedCommit } : {}),
      ...(platform.pullBase ? { pullBase: platform.pullBase } : {}),
    };
  }

  async merge({ id, base, head, tree }: MergeRequest): Promise<MergeResult> {
    if (!isNumber(id) || ![base, head, tree].every((value) => objectId.test(value)))
      throw new AdapterRefusal('invalid_input');
    const platform = await this.snapshot(id);
    const pull = pullOf(id, platform);
    // The binding: the head now, the commit a merged request landed on, and the merge tree.
    if (head !== pull.head) throw new AdapterRefusal('head_mismatch');
    if (pull.state === 'merged' && base !== pull.base) throw new AdapterRefusal('base_mismatch');
    const merged = await mergeTree(this.local, base, head);
    if ('conflict' in merged || merged.tree !== tree) throw new AdapterRefusal('tree_mismatch');
    // The state: repeats answer again only on a matching binding and the bound target branch.
    if (pull.state === 'merged') {
      if (platform.branch !== this.#target) throw new AdapterRefusal('wrong_target');
      return { outcome: 'merged', pull };
    }
    // A queue entry is the entry of the pull request's head, which the binding matched.
    if (pull.state === 'queued') {
      if (platform.branch !== this.#target) throw new AdapterRefusal('wrong_target');
      return { outcome: 'enqueued', pull };
    }
    if (pull.state !== 'ready') throw new AdapterRefusal('wrong_state');
    // The target: its branch, its tip, and a merge queue; never a direct merge.
    if (platform.branch !== this.#target) throw new AdapterRefusal('wrong_target');
    if (base !== pull.base) throw new AdapterRefusal('stale_base');
    if (!platform.queue) throw new AdapterRefusal('queue_required');
    const { document, failure, retryAfter } = await this.#connection.graphql(ENQUEUE_MUTATION, {
      id: platform.node,
      head,
    });
    // `expectedHeadOid` binds the enqueue to the head: an entry in the answer is its entry.
    if (enqueuedEntry(document)) return { outcome: 'enqueued', pull: { ...pull, state: 'queued' } };
    if (failure === 'rate_limit')
      throw new PlatformUnavailable(
        'GitHub rate limit prevented enqueue confirmation',
        'rate_limit',
        retryAfter,
        true,
      );
    return this.afterRefusedEnqueue(id, base, head);
  }

  private advance(request: MergeRequest, handOverOnly: true): Promise<HandOver>;
  private advance(request: MergeRequest, handOverOnly: false): Promise<MergeResult | HandOver>;
  private async advance(
    request: MergeRequest,
    handOverOnly: boolean,
  ): Promise<MergeResult | HandOver> {
    const { id, base, head, tree } = request;
    if (!isNumber(id) || ![base, head, tree].every((value) => objectId.test(value)))
      throw new AdapterRefusal('invalid_input');
    const kind = await checkAdvance(this.local, base, head, tree);
    if (kind !== 'head' && kind !== 'merge') throw new AdapterRefusal(kind);
    const read = async (landed: string | null) => {
      const needsMerge = kind === 'merge' && landed === null;
      const { exit, document, failure, retryAfter } = await this.#connection.graphql(
        needsMerge ? MERGE_LANDING_QUERY : LANDING_QUERY,
        {
          owner: this.owner,
          name: this.name,
          number: id,
        },
      );
      if (failure === 'rate_limit')
        throw new PlatformUnavailable(
          landed === null
            ? 'GitHub rate limit stopped delivery before writing'
            : 'GitHub rate limit prevented confirmation',
          'rate_limit',
          retryAfter,
          landed !== null,
        );
      if (exit !== 0 && landed !== null)
        throw new PlatformUnavailable('the GitHub read failed', failure, retryAfter);
      if (exit !== 0 || !document) throw new AdapterRefusal('invalid_record');
      const landing = await landingRepository(
        document,
        request,
        landed,
        needsMerge,
        this.#target,
        `${this.owner}/${this.name}`,
        kind === 'head' ? (recorded) => earlierBase(this.local, recorded, base) : null,
        handOverOnly,
      );
      this.#target = landing.branch;
      return landing;
    };
    const { id: repository, branch, protection, target } = await read(null);
    const own = await commitShape(this.local, base, head);
    // Behind a moved base it is GitHub's merge commit that would land.
    const shape = kind === 'merge' ? { ...own, hasMerge: true } : own;
    // Another rule is GitHub's to apply, also where this account could pass over it. So is a form of the
    // change that the repository does not take: the squash of several commits, or a rebase without a merge.
    if (handOverOnly || !protection.allowsUpdate || !takesAsIs(protection.settings, shape))
      return {
        outcome: 'verified',
        pull: { version: 1, id, base, head, state: 'ready' },
        target: branch,
        methods: protection.methods,
        asks: protection.asks,
        shape,
      };
    // Once sent, the update may have landed even if the answer is lost or the PR still looks open.
    let refused = false;
    let limited: { readonly retryAfter?: string } | null = null;
    try {
      const { exit, document, stdout, failure, retryAfter } = await this.#connection.graphql(
        ADVANCE_MUTATION,
        {
          repository,
          ref: `refs/heads/${branch}`,
          base,
          head: target,
        },
      );
      if (failure === 'rate_limit') {
        limited = { retryAfter };
      } else {
        refused = updateRefused(exit, document, stdout);
      }
    } catch (error) {
      if (error instanceof PlatformUnavailable && error.failure === 'rate_limit') {
        limited = { retryAfter: error.retryAfter };
      }
      // A lost or failed response (such as HTTP 502 or a dropped connection) may still have
      // landed. Never repeat the write; confirm from the branch below.
    }
    if (limited !== null) {
      throw new PlatformUnavailable(
        'GitHub rate limit prevented confirmation',
        'rate_limit',
        limited.retryAfter,
        true,
      );
    }
    if (!refused) {
      try {
        for (const wait of CONFIRMATION_WAITS_MS) {
          if (wait) await this.pause(wait);
          const observed = await read(target).catch((error: unknown) => {
            if (error instanceof PlatformUnavailable) {
              if (error.failure === 'rate_limit') throw error;
              return null;
            }
            throw error;
          });
          if (observed === null) continue;
          // Settings that no longer take this form leave the landing unconfirmed, as a new rule does.
          if (observed.id !== repository || !takesAsIs(observed.protection.settings, shape)) break;
          if (!observed.pending)
            return { outcome: 'merged', pull: { version: 1, id, base, head, state: 'merged' } };
        }
      } catch (error) {
        if (error instanceof PlatformUnavailable && error.failure === 'rate_limit') throw error;
        // A failed confirmation read or non-matching state also needs inspection. Never repeat the write.
      }
    }
    throw new AdapterRefusal('update_unconfirmed');
  }

  // The enqueue answered something else: what the platform holds now decides.
  private async afterRefusedEnqueue(id: number, base: string, head: string): Promise<MergeResult> {
    let platform: PlatformPull;
    try {
      platform = await this.snapshot(id);
    } catch (error) {
      if (error instanceof PlatformUnavailable && error.failure === 'rate_limit')
        throw new PlatformUnavailable(
          'GitHub rate limit prevented enqueue confirmation',
          'rate_limit',
          error.retryAfter,
          true,
        );
      throw error;
    }
    const pull = pullOf(id, platform);
    if (pull.state === 'queued' && pull.head === head) {
      if (platform.branch !== this.#target) throw new AdapterRefusal('wrong_target');
      return { outcome: 'enqueued', pull };
    }
    if (pull.head !== head) throw new AdapterRefusal('head_mismatch');
    if (pull.state === 'merged' && platform.branch !== this.#target)
      throw new AdapterRefusal('wrong_target');
    if (pull.state !== 'merged' && pull.base !== base) throw new AdapterRefusal('stale_base');
    throw new AdapterRefusal('wrong_state');
  }

  async report(id: number, report: ReviewReport): Promise<ReportReceipt> {
    if (!isNumber(id) || !isReviewReport(report)) throw new AdapterRefusal('invalid_input');
    const pull = await this.read(id);
    if (report.head !== pull.head) throw new AdapterRefusal('head_mismatch');
    return this.reports.add(id, report);
  }
}

/** The pull request of the contract from what the platform holds. */
function pullOf(id: number, platform: PlatformPull): PullRequest {
  const { state } = platform;
  if (state === 'CLOSED') throw new AdapterRefusal('unknown_state');
  if (state === 'MERGED') {
    if (platform.landedOn === null) throw new AdapterRefusal('invalid_record');
    return { version: 1, id, base: platform.landedOn, head: platform.head, state: 'merged' };
  }
  // An open pull request lands on the tip of its base branch, which must exist.
  if (platform.branchTip === null) throw new AdapterRefusal('invalid_record');
  if (platform.queued && platform.draft) throw new AdapterRefusal('invalid_record');
  return {
    version: 1,
    id,
    base: platform.branchTip,
    head: platform.head,
    state: platform.queued ? 'queued' : platform.draft ? 'draft' : 'ready',
  };
}

/** The GitHub adapter on `options.repository`. */
export function githubVcs(options: GitHubVcsOptions): Vcs {
  const platform = platformTarget(adapterOptions(options));
  const { runner } = options;
  return new GitHubAdapter(
    platform,
    options,
    {
      currentAccount: () => githubAccount(runner, platform.host),
      graphql(query, variables) {
        const fields = Object.entries(variables).flatMap(([name, value]) => [
          typeof value === 'number' ? '-F' : '-f',
          `${name}=${value}`,
        ]);
        return graphqlCall(runner, platform.host, ['-f', `query=${query}`, ...fields]);
      },
    },
    true,
  );
}

/** Bind the account and every pull request operation to one installation on GitHub.com. */
export async function githubAppVcs(options: GitHubAppVcsOptions): Promise<Vcs> {
  const platform = platformTarget(adapterOptions(options));
  if (
    platform.host !== 'github.com' ||
    [platform.owner, platform.name].some((part) => part === '.' || part === '..')
  )
    throw new AdapterRefusal('invalid_repository');
  const installation = await openInstallation(platform, options);
  return new GitHubAdapter(platform, options, installation);
}

/** The bound default branch of a GitHub adapter, once observed or supplied. */
export function githubTarget(vcs: Vcs): string | null {
  return vcs instanceof GitHubAdapter ? (vcs.target() ?? null) : null;
}

/** Pull text is needed only for QA. Never use a rendered body or a local copy. */
export async function githubOrder(
  runner: GitHubRunner | Vcs,
  repository: string,
  number: number,
  host = 'github.com',
): Promise<string | null> {
  try {
    if (!isNumber(number) || !repositoryName.test(repository)) return null;
    if (runner instanceof GitHubAdapter) return await runner.order(number);
    if (!('run' in runner)) return null;
    const result = await runner.run(
      [
        'api',
        '--hostname',
        host,
        'repos/' + repository + '/pulls/' + number,
        '--jq',
        '{title,body}',
      ],
      null,
      1024 * 1024,
    );
    if (result.exit !== 0) return null;
    const pull = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result.stdout));
    return normalizedOrder(pull);
  } catch {
    return null;
  }
}

function normalizedOrder(pull: Record<string, unknown>) {
  if (
    typeof pull?.title !== 'string' ||
    !pull.title.trim() ||
    (typeof pull.body !== 'string' && pull.body !== null)
  )
    return null;
  const body = pull.body ?? '';
  if (!pull.title.isWellFormed() || !body.isWellFormed()) return null;
  const title = normalizedLines(pull.title).join('\n');
  return [title, '', ...orderBody(normalizedLines(body))].join('\n').trimEnd();
}

function normalizedLines(text: string) {
  return text
    .replaceAll('\r\n', '\n')
    .split('\n')
    .map((line) => line.trimEnd());
}

const heading = /^ {0,3}#{1,6}(?:[ \t]|$)/u;
const templateHeading = /^\s*#+\s*(?:Evidence|Owner\s+words)\b/iu;

function orderBody(lines: readonly string[]) {
  const evidence = lines.indexOf('## Evidence');
  const owner = lines.indexOf('## Owner words');
  if (
    evidence < 1 ||
    owner <= evidence ||
    !lines.slice(0, evidence).some((line) => line.length > 0) ||
    lines.some((line, index) => index !== evidence && index !== owner && templateHeading.test(line))
  )
    return lines;

  // Owner words guarantees a boundary. Never guess which paragraph a Setext underline titles.
  const next = lines.findIndex((line, index) => index > evidence && heading.test(line));
  if (
    lines.slice(evidence + 1, next).some((line) => /^ {0,3}(?:=+|-+)$/u.test(line)) ||
    hasLiteralBoundary(lines, evidence, next, owner)
  )
    return lines;
  return [...lines.slice(0, evidence), ...lines.slice(next)];
}

// A template quoted in a code fence or an HTML comment cannot authorize an omission.
function hasLiteralBoundary(
  lines: readonly string[],
  evidence: number,
  next: number,
  owner: number,
) {
  let fence = '';
  let comment = false;
  for (let index = 0; index <= owner; index++) {
    const line = lines[index]!;
    if ((index === evidence || index === next || index === owner) && (fence || comment))
      return true;
    if (fence) {
      if (line.trimStart().startsWith(fence) && /^ {0,3}(?:`+|~+)$/u.test(line)) fence = '';
    } else if (comment || /^ {0,3}<!--/u.test(line)) {
      comment = !line.includes('-->');
    } else {
      // A backtick in the info string rules out a backtick fence, as in an inline span.
      fence = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/u.exec(line)?.[1] ?? '';
    }
  }
  return false;
}
