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
import {
  actionsApi,
  collectPlanArtifacts,
  collectVerifyArtifacts,
  type ActionsApi,
} from '@temrax/ci-github-actions';
import { ghCommand } from '@temrax/core';
import { CiRefusal } from '@temrax/core/ci';
import { AdapterRefusal } from '@temrax/core/vcs';
import {
  judgeQueueRun,
  judgeServerVerify,
  QueueRunSeamRefusal,
  recordTipsOf,
  type EntryRead,
  type QueueRunAnswer,
  type QueueRunInput,
  type QueueSubjectInput,
  type RunContext,
  type VerifyRunJudgement,
} from '@temrax/gate';
import type { CiHistoryRun } from '@temrax/schema/ci';
import { parseCiRecord } from '@temrax/schema/ci';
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
  canonicalJson,
  canonicalText,
  checkStoreTips,
  HistoryRefusal,
  nextHistory,
  readHistory,
  recordDigest,
  refTips,
  VerifyRefusal,
  type GitRepository,
  type History,
  type OwnEntry,
} from '@temrax/verify';
import { enforcingValues } from './enforcing.ts';
import { partRules } from './queue-parts.ts';
import { historyDonor } from './gate-queue-plan.ts';
import { pairViews } from './gate-views.ts';
import type { Host } from './host.ts';
import { parseOptions, requiredValue } from './options.ts';
import type { ParsedOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { createPrivateFolder, placesOf } from './places.ts';
import {
  fetchCommit,
  fetchPublishedRecords,
  FetchRefusal,
  listRemoteTips,
  transportEnvironment,
  transportOf,
} from './records-fetch.ts';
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
  // Stage 1b: the digest of P's manifest (P's job output), the workflow and the pin of the run.
  // Without `--plan-digest` the run planned no V and verify stays missing.
  '--plan-digest': 'value',
  '--part-digest': 'list',
  '--workflow-ref': 'value',
  '--workflow-sha': 'value',
  '--pin-tag': 'value',
  '--pin-commit': 'value',
  // Stage 1b, row M7.6b: the folder G writes its history artifact into (it must not exist).
  '--history-out': 'value',
} as const;

const COMMIT = /^[0-9a-f]{40}$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const WORKFLOW_REF = /^[A-Za-z0-9._/@-]{1,512}$/u;
const PIN_TAG = /^pin-[1-9][0-9]{0,5}$/u;
const COUNT = /^[1-9][0-9]{0,15}$/u;

/** The run's exit by its outcome: a judged open decision passes, a judged block blocks. */
const EXITS: Readonly<Record<QueueRunAnswer['outcome'], ExitCode>> = {
  passed: EXIT.passed,
  blocked: EXIT.domainBlocked,
  void: EXIT.jobBlocked,
};

interface Run {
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
  readonly stage: StageOptions | null;
}

interface StageOptions {
  readonly planDigest: string | null;
  readonly partDigests: readonly string[];
  readonly workflow: { readonly ref: string; readonly sha: string };
  readonly pin: { readonly tag: string; readonly commit: string };
  readonly historyOut: string;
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

/** An output folder: nothing may exist at its path yet; the command publishes it whole. */
function newFolder(host: Host, options: ParsedOptions, name: '--out' | '--history-out'): string {
  const out = hostPath(host, requiredValue(options, name), name);
  let present = true;
  try {
    lstatSync(out);
  } catch {
    present = false;
  }
  if (present) throw new CliRefusal('invalid_option', `option ${name} names a path that exists`);
  return out;
}
const outFolder = (host: Host, options: ParsedOptions) => newFolder(host, options, '--out');

function matchingValue(options: ParsedOptions, name: string, pattern: RegExp, what: string) {
  const value = requiredValue(options, name);
  if (!pattern.test(value)) throw new CliRefusal('invalid_option', `option ${name} takes ${what}`);
  return value;
}

/** Stage 1b always carries history. Only a planned run accepts part digests. */
function stageOptions(host: Host, options: ParsedOptions): StageOptions | null {
  const planned = options.value('--plan-digest') !== undefined;
  const partDigests = options.values('--part-digest').map((pair, at) => {
    if (
      at >= 8 ||
      !pair.startsWith(String(at + 1) + ':') ||
      !DIGEST.test(pair.slice(2)) ||
      !planned
    )
      throw new CliRefusal(
        'invalid_option',
        'part digests need the plan digest and one ordered index per part',
      );
    return pair.slice(2);
  });
  if (!planned && options.value('--history-out') === undefined) {
    for (const name of ['--workflow-ref', '--workflow-sha', '--pin-tag', '--pin-commit'])
      if (options.value(name) !== undefined)
        throw new CliRefusal('invalid_option', `option ${name} needs --history-out`);
    return null;
  }
  return {
    partDigests,
    planDigest: planned
      ? matchingValue(options, '--plan-digest', DIGEST, 'a SHA-256 digest')
      : null,
    workflow: {
      ref: matchingValue(options, '--workflow-ref', WORKFLOW_REF, 'a workflow ref'),
      sha: commitValue(options, '--workflow-sha'),
    },
    pin: {
      tag: matchingValue(options, '--pin-tag', PIN_TAG, 'a pin tag'),
      commit: commitValue(options, '--pin-commit'),
    },
    historyOut: newFolder(host, options, '--history-out'),
  };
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
    stage: stageOptions(host, options),
  };
}

/** Growth, the store check and carry-forward share G's own donor, read once after Q's fetch. */
interface Stage1b extends StageOptions {
  readonly api: ActionsApi;
  readonly history: () => Promise<History | null>;
  judgement: VerifyRunJudgement | null;
}

function stageOneB(
  run: Run,
  git: GitRepository,
  runner: Parameters<typeof actionsApi>[1],
): Stage1b | null {
  const { stage } = run;
  if (!stage) return null;
  const api = actionsApi(run.name, runner);
  const { workflow } = stage;
  async function read() {
    const donor = await historyDonor(
      api,
      run.name,
      git,
      { id: String(run.id), base: run.base, group: run.group },
      workflow,
    );
    if (donor.outcome !== 'donor') return null;
    try {
      return readHistory(donor.content.manifest, donor.content.files);
    } catch (error) {
      if (error instanceof HistoryRefusal) return null;
      throw error;
    }
  }
  let reading: Promise<History | null> | undefined;
  return { ...stage, api, history: () => (reading ??= read()), judgement: null };
}

/** G collects P and V only when P planned. Unreadable artifacts leave verify missing. */
function stageChecks(
  host: Host,
  run: Run,
  git: GitRepository,
  stage: Stage1b,
): Pick<QueueRunInput, 'serverVerify' | 'storeTips'> {
  const storeTips: NonNullable<QueueRunInput['storeTips']> = async (tips) => {
    const donor = await stage.history();
    return donor === null
      ? { outcome: 'grown' }
      : checkStoreTips(git, donor.index.recordTips, tips);
  };
  const { planDigest, api } = stage;
  if (planDigest === null) return { storeTips };
  const serverVerify: NonNullable<QueueRunInput['serverVerify']> = async (subject) => {
    const history = await stage.history();
    const configuration = await baseConfiguration(git, run.base);
    const settings = configuration.settings.verify;
    const target = { id: String(run.id), head: run.group };
    const context: RunContext = {
      repository: run.name,
      run: { id: String(run.id), attempt: run.attempt },
      workflow: stage.workflow,
      subject: {
        base: run.base,
        head: subject.head,
        group: run.group,
        tree: subject.tree,
        pullRequest: subject.pullRequest,
      },
      pin: stage.pin,
      ...(stage.partDigests.length
        ? {
            matrix: {
              digests: stage.partDigests,
              rules: partRules,
              mode: settings.effectLevel,
              now: host.now ?? (() => new Date()),
            },
          }
        : {}),
    };
    try {
      const plans = await collectPlanArtifacts(api, target);
      const artifacts = await collectVerifyArtifacts(api, target);
      stage.judgement = judgeServerVerify(context, planDigest, plans, artifacts, {
        history,
        config: configuration.config,
        threshold: settings.growthApproval,
      });
      return stage.judgement;
    } catch (error) {
      if (error instanceof CiRefusal) return { status: 'refused', code: 'artifact_unreadable' };
      throw error;
    }
  };
  return { storeTips, serverVerify };
}

const exactUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * The history G writes into `--history-out` after its decision, in every merge-group run of stage
 * 1b: the donor's entries still within the retention, this run's own entry when G judged V
 * verified, and the record tips this run read; with the `ci-history-run` manifest. The folder
 * appears whole or not at all.
 */
async function writeHistory(
  run: Run,
  kept: Stage1b,
  answer: QueueRunAnswer,
  now: string,
): Promise<void> {
  const judged = kept.judgement;
  let own: OwnEntry | null = null;
  if (judged !== null && judged.status === 'verified') {
    // The files of exactly the artifact G admitted (this attempt's), never another listed one; the
    // records the entry names were read from them exactly, and a file nobody reads is left out.
    const texts = new Map<string, string>();
    for (const [digest, bytes] of judged.files)
      try {
        texts.set(digest, exactUtf8.decode(bytes));
      } catch {
        continue;
      }
    own = {
      scaffold: judged.scaffold,
      basePlan: judged.basePlan,
      green: judged.green,
      greenDigest: judged.digest,
      steps: judged.steps,
      texts,
      run: { id: String(run.id), attempt: run.attempt },
    };
  }
  const next = nextHistory(await kept.history(), own, {
    repository: run.name,
    recordTips: answer.records?.tips ?? [],
    now,
  });
  const indexText = canonicalText(next.index);
  const index = recordDigest(next.index);
  const texts = new Map(next.texts);
  texts.set(index, indexText);
  const manifest: CiHistoryRun = {
    schemaVersion: 1,
    kind: 'ci-history-run',
    repository: run.name,
    run: { id: String(run.id), attempt: run.attempt },
    workflow: kept.workflow,
    subject: { base: run.base, group: run.group },
    index,
    records: [...texts.keys()].sort(),
  };
  const manifestText = canonicalJson(manifest);
  parseCiRecord(manifestText, 'ci-history-run');
  const parent = dirname(kept.historyOut);
  mkdirSync(parent, { recursive: true });
  const stage = mkdtempSync(join(parent, '.history-'));
  try {
    mkdirSync(join(stage, 'evidence'));
    writeFileSync(join(stage, 'manifest.json'), manifestText, { flag: 'wx' });
    for (const [digest, text] of texts)
      writeFileSync(join(stage, 'evidence', digest), text, { flag: 'wx' });
    renameSync(stage, kept.historyOut);
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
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
export async function ownRepository(git: string, folder: string): Promise<GitRepository> {
  const home = join(folder, 'home');
  const repository = join(folder, 'repository');
  mkdirSync(home);
  try {
    await runGit(
      { repository: folder, git },
      ['init', '--bare', '--quiet', '--template=', repository],
      home,
    );
  } catch {
    throw new CliRefusal('git_failed', 'the run could not create its own repository');
  }
  return { repository, git };
}

/**
 * The seams the subject of a queue run is read through, for G and for P alike (row M7.6e): Q's
 * queue entry from the platform, and Q, H and the published records fetched from `remote` into
 * the run's own repository `git` (its folder holds `home`).
 */
export function queueSubjectSeams(input: {
  readonly git: GitRepository;
  readonly folder: string;
  readonly remote: string;
  readonly name: string;
  readonly group: string;
  readonly base: string;
  readonly runner: Parameters<typeof githubQueue>[0]['runner'];
}): QueueSubjectInput {
  const { git, remote } = input;
  const home = join(input.folder, 'home');
  const queue = githubQueue({ repository: input.name, runner: input.runner });
  return {
    git,
    repository: input.name,
    base: input.base,
    group: input.group,
    entry: (expected) => readEntry(queue, input, expected),
    fetchCommit: (commit) => seam(() => fetchCommit(git, remote, commit)),
    mergeTree: (base, head) => seam(() => mergeTree(git, base, head)),
    fetchRecords: (refs) =>
      seam(async () => {
        // Each judgement fetches into refs the repository does not hold yet.
        for (const line of await refTips(git, refs))
          await runGit(git, ['update-ref', '-d', line.split('\0')[0]!], home);
        return fetchPublishedRecords(git, remote, refs);
      }),
  };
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
  run: { readonly group: string; readonly base: string },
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

const shown = (value: unknown) => `\`${String(value)}\``;

function verifyText(verify: QueueRunAnswer['verify']): string {
  if (verify === null) return 'not planned';
  if (verify.status === 'verified') return `verified, green record ${shown(verify.green)}`;
  if (verify.status === 'refused') return `refused: ${shown(verify.code)}`;
  if (verify.status === 'confirmation_stale')
    return `the confirmation does not hold: ${shown(verify.detail)}`;
  if (verify.status === 'growth_blocked') return `growth blocked: ${shown(verify.reason)}`;
  if (verify.part !== undefined) return `part ${verify.part} failed: no green record`;
  return 'failed: no green record';
}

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
  lines.push(`- Verify in the run: ${verifyText(answer.verify)}`);
  lines.push(`- Judgements: ${answer.judgements}`);
  const views = answer.decision?.unknownValidity ?? [];
  if (views.length > 0) {
    lines.push('', '## Records whose validity could not be read', '');
    for (const view of views)
      lines.push(
        `- ${shown(view.record)}, pair ${shown(view.base)}..${shown(view.head)}, ${view.step}: ${view.cause}, ${view.class}${view.operation === null ? '' : `, git ${view.operation}`}${view.helper === null ? '' : `, helper ${view.helper.call} of ${view.helper.program} (code ${String(view.helper.code)}, status ${String(view.helper.status)}, signal ${String(view.helper.signal)})`}`,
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
    verify: answer.verify,
    reasons: answer.reasons,
    // Each record whose validity is unknown, with the step that failed and its own message.
    views: answer.decision?.unknownValidity ?? [],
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
    const git = await ownRepository(run.git, folder);
    const runner = host.github?.(run.gh) ?? ghCommand({ program: run.gh });
    const stage = stageOneB(run, git, runner);
    const answer = await judgeQueueRun({
      ...queueSubjectSeams({
        git,
        folder,
        remote: run.remote,
        name: run.name,
        group: run.group,
        base: run.base,
        runner,
      }),
      enforcing: run.enforcing,
      listRecords: (refs) => seam(() => listRemoteTips(git, run.remote, refs)),
      viewOf: pairViews(host, places, git),
      ...(stage ? stageChecks(host, run, git, stage) : {}),
    });
    if (stage)
      await writeHistory(run, stage, answer, (host.now ?? (() => new Date()))().toISOString());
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
