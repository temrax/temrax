// `temrax gate queue-run`: the gate in the merge queue run (`docs/design/queue-gate.md`, "The queue
// run of temrax gate"). The required workflow's wrapper starts it from the pinned tool. It fetches
// the group commit Q with its history, the pull request head H and the published records from the
// remote into a repository of its own, reads Q's queue entry through GitHub's adapter, judges with
// `judgeQueueRun`, and publishes its output folder whole: the output line, a report for the job
// summary and, when there is one, the decision record. It reads no other repository and no local
// decision, writes nothing to the remote and executes nothing of Q. No option answers for a check.
import { execFile } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ghCommand } from '@temrax/ci-github-actions';
import { AdapterRefusal } from '@temrax/core/vcs';
import {
  judgeQueueRun,
  QueueRunSeamRefusal,
  recordTipsOf,
  type EntryRead,
  type GateInput,
  type QueueRunAnswer,
} from '@temrax/gate';
import { canonicalGovernanceText } from '@temrax/schema/governance';
import {
  githubQueue,
  LocalGitFailure,
  mergeTree,
  PlatformUnavailable,
  type GitHubQueue,
} from '@temrax/vcs-github';
import {
  baseConfiguration,
  refTips,
  VerifyRefusal,
  type BaseConfiguration,
  type GitRepository,
} from '@temrax/verify';
import { pairViews } from './gate-views.ts';
import type { Host } from './host.ts';
import { parseOptions, requiredValue } from './options.ts';
import type { ParsedOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { createPrivateFolder, placesOf } from './places.ts';
import type { Places } from './places.ts';
import {
  fetchCommit,
  fetchPublishedRecords,
  FetchRefusal,
  listRemoteTips,
  transportEnvironment,
  transportOf,
} from './records-fetch.ts';
import { publicViews } from './public-detail.ts';
import { repositoryName } from './review-input.ts';
import { gitExecutable, hostPath } from './settings.ts';

/** The options of `temrax gate queue-run`. None of them answers for a check. */
export const GATE_QUEUE_RUN_OPTIONS = {
  '--remote': 'value',
  '--repository-name': 'value',
  '--base': 'value',
  '--group': 'value',
  '--run': 'value',
  '--attempt': 'value',
  '--enforcing': 'list',
  '--out': 'value',
  '--gh': 'value',
  '--git': 'value',
} as const;

const COMMIT = /^[0-9a-f]{40}$/u;
const COUNT = /^[1-9][0-9]{0,15}$/u;
const PREFIX = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\/?$/u;
const MAX_PREFIXES = 64;
const MAX_PREFIX_LENGTH = 256;

/** The run's exit by its outcome: a judged open decision passes, a judged block blocks. */
const EXITS: Readonly<Record<QueueRunAnswer['outcome'], ExitCode>> = {
  passed: EXIT.passed,
  blocked: EXIT.domainBlocked,
  void: EXIT.jobBlocked,
};

interface Run {
  /** The command's environment: its values never leave in a detail. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly remote: string;
  readonly name: string;
  readonly base: string;
  readonly group: string;
  readonly id: number;
  readonly attempt: number;
  readonly enforcing: readonly string[];
  readonly out: string;
  readonly gh: string;
  readonly git: string;
}

function commitValue(options: ParsedOptions, name: string): string {
  const value = requiredValue(options, name);
  if (!COMMIT.test(value))
    throw new CliRefusal('invalid_option', `option ${name} takes a full commit ID`);
  return value;
}

function countValue(options: ParsedOptions, name: string): number {
  const value = requiredValue(options, name);
  if (!COUNT.test(value) || !Number.isSafeInteger(Number(value)))
    throw new CliRefusal('invalid_option', `option ${name} takes a positive whole number`);
  return Number(value);
}

/** The enforcing path prefixes: relative paths of plain segments, each named once. */
function enforcingValues(options: ParsedOptions): readonly string[] {
  const prefixes = options.values('--enforcing');
  const plain = (prefix: string) =>
    prefix.length <= MAX_PREFIX_LENGTH &&
    PREFIX.test(prefix) &&
    prefix
      .replace(/\/$/u, '')
      .split('/')
      .every((segment) => segment !== '.' && segment !== '..');
  if (prefixes.length > MAX_PREFIXES || !prefixes.every(plain))
    throw new CliRefusal('invalid_option', 'option --enforcing takes a relative path prefix');
  if (new Set(prefixes).size !== prefixes.length)
    throw new CliRefusal('invalid_option', 'option --enforcing names a prefix twice');
  return prefixes;
}

/** The output folder: nothing may exist at its path yet; the command publishes it whole. */
function outFolder(host: Host, options: ParsedOptions): string {
  const out = hostPath(host, requiredValue(options, '--out'), '--out');
  let present = true;
  try {
    lstatSync(out);
  } catch {
    present = false;
  }
  if (present) throw new CliRefusal('invalid_option', 'option --out names a path that exists');
  return out;
}

function runOf(host: Host, options: ParsedOptions): Run {
  const remote = requiredValue(options, '--remote');
  try {
    transportOf(remote);
  } catch (error) {
    if (error instanceof FetchRefusal)
      throw new CliRefusal('invalid_option', 'option --remote takes an https URL or a full path');
    throw error;
  }
  return {
    environment: host.environment,
    remote,
    name: repositoryName(requiredValue(options, '--repository-name')),
    base: commitValue(options, '--base'),
    group: commitValue(options, '--group'),
    id: countValue(options, '--run'),
    attempt: countValue(options, '--attempt'),
    enforcing: enforcingValues(options),
    out: outFolder(host, options),
    gh: hostPath(host, requiredValue(options, '--gh'), '--gh'),
    git: gitExecutable(host, options),
  };
}

/** Runs Git without user or system configuration; refuses as a seam when it fails. */
function runGit(git: GitRepository, args: readonly string[], home: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      git.git,
      ['-C', git.repository, ...args],
      { env: transportEnvironment(home), windowsHide: true, timeout: 60_000 },
      (error) => (error ? reject(new QueueRunSeamRefusal('git_failed')) : resolve()),
    );
  });
}

/** The run's own repository in `folder`: bare and empty, without templates. */
async function ownRepository(run: Run, folder: string): Promise<GitRepository> {
  const home = join(folder, 'home');
  const repository = join(folder, 'repository');
  mkdirSync(home);
  try {
    await runGit(
      { repository: folder, git: run.git },
      ['init', '--bare', '--quiet', '--template=', repository],
      home,
    );
  } catch {
    throw new CliRefusal('git_failed', 'the run could not create its own repository');
  }
  return { repository, git: run.git };
}

/**
 * Writes `files` into a new folder beside `out` and renames it to `out`: the output appears
 * whole or not at all, so a failure leaves no file that claims an outcome.
 */
function publishOutput(out: string, files: Readonly<Record<string, string>>): void {
  const parent = dirname(out);
  mkdirSync(parent, { recursive: true });
  const stage = mkdtempSync(join(parent, '.queue-run-'));
  try {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(stage, name), text);
    renameSync(stage, out);
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

/** One read of Q's queue entry, as the gate takes it. */
async function readEntry(
  queue: GitHubQueue,
  run: Run,
  expected?: { readonly entry: string; readonly head: string },
): Promise<EntryRead> {
  try {
    const read = await queue.groupEntry({
      group: run.group,
      base: run.base,
      ...(expected === undefined ? {} : { expected }),
    });
    if (read.outcome === 'current')
      return {
        outcome: 'current',
        entry: { entry: read.entry.entry, pull: read.entry.pull, head: read.entry.head },
      };
    return { outcome: read.outcome, reason: read.reason };
  } catch (error) {
    if (error instanceof PlatformUnavailable)
      return { outcome: 'unreadable', code: 'platform_unavailable' };
    if (error instanceof AdapterRefusal) return { outcome: 'unreadable', code: error.reason };
    throw error;
  }
}

/** Runs a transport step; its refusal becomes the gate's seam refusal. */
async function seam<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (error instanceof FetchRefusal) throw new QueueRunSeamRefusal(error.code);
    if (error instanceof LocalGitFailure || error instanceof VerifyRefusal)
      throw new QueueRunSeamRefusal('git_failed');
    throw error;
  }
}

/** The views of the record pairs, under the base configuration read once on first use. */
function lazyViews(
  host: Host,
  places: Places,
  git: GitRepository,
  base: string,
): GateInput['viewOf'] {
  let configuration: Promise<BaseConfiguration> | null = null;
  return async (pair) => {
    configuration ??= baseConfiguration(git, base);
    return pairViews(host, places, git, await configuration)(pair);
  };
}

const shown = (value: unknown) => `\`${String(value)}\``;

function entryText(read: EntryRead | null): string {
  if (read === null) return 'not read';
  if (read.outcome === 'current')
    return `current: entry ${shown(read.entry.entry)}, pull request ${read.entry.pull}`;
  return `${read.outcome}: ${'reason' in read ? read.reason : read.code}`;
}

/** The run's report for the job summary, in English Markdown, then the decision's own report. */
function renderQueueRunReport(answer: QueueRunAnswer, run: Run): string {
  const lines = [
    `# Queue run of the gate: ${answer.outcome}`,
    '',
    `- Repository ${shown(answer.repository)}, run ${run.id}, attempt ${run.attempt}`,
    `- Base B ${shown(answer.base)}, group commit Q ${shown(answer.group)}`,
    `- Pull request ${answer.pullRequest ?? 'unknown'}, head H ${answer.head === null ? 'unknown' : shown(answer.head)}`,
    `- Tree of Q ${answer.tree.group === null ? 'unread' : shown(answer.tree.group)}, merge tree of B and H ${answer.tree.merge === null ? 'none' : shown(answer.tree.merge)}`,
    `- Entry, first read: ${entryText(answer.entry.first)}; read before the result: ${entryText(answer.entry.last)}`,
  ];
  if (answer.content !== null) {
    lines.push(`- Change: ${answer.content.kind}`);
    for (const path of answer.content.rule) lines.push(`  - rule side: ${shown(path)}`);
    for (const path of answer.content.product) lines.push(`  - product: ${shown(path)}`);
  }
  if (answer.records !== null)
    for (const tip of answer.records.tips)
      lines.push(
        `- Records ${shown(tip.ref)} at ${tip.commit === null ? 'no tip' : shown(tip.commit)}, ${answer.records.counts[tip.ref] ?? 0} records`,
      );
  lines.push(
    `- Contract chosen for H: ${answer.contract === null ? 'none' : shown(answer.contract)}`,
  );
  lines.push(`- Judgements: ${answer.judgements}`);
  const views = publicViews(answer.decision?.unknownValidity ?? [], run.environment);
  if (views.length > 0) {
    lines.push('', '## Records whose validity could not be read', '');
    for (const view of views)
      lines.push(
        `- ${shown(view.record)}, pair ${shown(view.base)}..${shown(view.head)}, ${view.step}: ${shown(view.detail)}`,
      );
  }
  lines.push('', '## Reasons of the run', '');
  if (answer.reasons.length === 0) lines.push('None.');
  for (const reason of answer.reasons)
    lines.push(`- ${shown(reason.code)} ${shown(JSON.stringify(reason.detail))}`);
  lines.push('');
  if (answer.decision === null) lines.push('No decision is reported.', '');
  else lines.push(answer.decision.report.trimEnd(), '');
  return lines.join('\n');
}

/** The one output line of the run. */
function outputLine(answer: QueueRunAnswer, run: Run, exit: ExitCode): Record<string, unknown> {
  const { decision } = answer;
  return {
    command: 'gate',
    subcommand: 'queue-run',
    exit,
    outcome: answer.outcome,
    repository: answer.repository,
    run: { id: run.id, attempt: run.attempt },
    base: answer.base,
    group: answer.group,
    pullRequest: answer.pullRequest,
    head: answer.head,
    tree: answer.tree,
    entry: answer.entry,
    content: answer.content,
    records:
      answer.records === null
        ? null
        : {
            tips: answer.records.tips,
            counts: answer.records.counts,
            recorded: recordTipsOf(answer.repository, answer.records.tips),
          },
    contract: answer.contract,
    decision:
      decision === null
        ? null
        : {
            decision: decision.record.decision,
            effectLevel: decision.record.effectLevel,
            digest: decision.digest,
            reasons: decision.record.reasons,
            disclosures: decision.record.disclosures,
            required: decision.record.required,
          },
    reasons: answer.reasons,
    // Each record whose validity is unknown, with the step that failed and its own message.
    views: publicViews(answer.decision?.unknownValidity ?? [], run.environment),
    judgements: answer.judgements,
  };
}

/** `temrax gate queue-run [options]`. */
export async function gateQueueRun(argv: readonly string[], host: Host): Promise<ExitCode> {
  const options = parseOptions(argv, GATE_QUEUE_RUN_OPTIONS);
  const run = runOf(host, options);
  const places = placesOf(host.home);
  createPrivateFolder(places.state, host.platform, host.environment);
  const parent = join(places.state, 'gate', 'queue-runs');
  mkdirSync(parent, { recursive: true });
  const folder = mkdtempSync(join(parent, 'run-'));
  try {
    const git = await ownRepository(run, folder);
    const home = join(folder, 'home');
    const queue = githubQueue({
      repository: run.name,
      runner: host.github?.(run.gh) ?? ghCommand({ program: run.gh }),
    });
    const answer = await judgeQueueRun({
      git,
      repository: run.name,
      base: run.base,
      group: run.group,
      enforcing: run.enforcing,
      entry: (expected) => readEntry(queue, run, expected),
      fetchCommit: (commit) => seam(() => fetchCommit(git, run.remote, commit)),
      mergeTree: (base, head) => seam(() => mergeTree(git, base, head)),
      fetchRecords: (refs) =>
        seam(async () => {
          // Each judgement fetches into refs the repository does not hold yet.
          for (const line of await refTips(git, refs))
            await runGit(git, ['update-ref', '-d', line.split('\0')[0]!], home);
          return fetchPublishedRecords(git, run.remote, refs);
        }),
      listRecords: (refs) => seam(() => listRemoteTips(git, run.remote, refs)),
      viewOf: lazyViews(host, places, git, run.base),
    });
    const exit = EXITS[answer.outcome];
    const line = JSON.stringify(outputLine(answer, run, exit));
    publishOutput(run.out, {
      'queue-run.json': `${line}\n`,
      'report.md': renderQueueRunReport(answer, run),
      ...(answer.decision === null
        ? {}
        : { 'decision.json': canonicalGovernanceText(answer.decision.record) }),
    });
    host.write(line);
    return exit;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
