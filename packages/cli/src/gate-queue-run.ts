import { orderDigest } from './qa-order.ts';
// `temrax gate queue-run`: the gate in the merge queue run (`docs/design/queue-gate.md`, "The queue
// run of temrax gate"). The required workflow's wrapper starts it from the pinned tool. It fetches
// the group commit Q with its history, the pull request head H and the published records from the
// remote into a repository of its own, reads Q's queue entry through GitHub's adapter, judges with
// `judgeQueueRun`, and publishes its output folder whole: the output line, a report for the job
// summary and, when there is one, the decision record. It reads no other repository and no local
// decision, writes nothing to the remote and executes nothing of Q. No option answers for a check.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  actionsApi,
  collectPlanArtifacts,
  collectVerifyArtifacts,
  ownWorkflowUrl,
  previousGroupOutput,
  type ActionsApi,
  type PreviousGroup,
} from '@temrax/ci-github-actions';
import { checkQueueBase, checkQueueMirror, queueServer } from './github-site.ts';
import { ghCommand, whileChanging } from '@temrax/core';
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
} from '@temrax/gate';
import type { CiHistoryRun } from '@temrax/schema/ci';
import { parseCiRecord } from '@temrax/schema/ci';
import { canonicalGovernanceText, canonicalRecordTipsText } from '@temrax/schema/governance';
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
  checkStoreTips,
  readStoreTipsWithFormat,
  resolveCommit,
  refTips,
  VerifyRefusal,
  type GitRepository,
} from '@temrax/verify';
import { cures } from './cures.ts';
import { enforcingValues } from './enforcing.ts';
import { partRules } from './queue-parts.ts';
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
  // The wrapper uploads the current published tips after the gate runs.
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
  readonly pin: { readonly tag?: string; readonly commit: string };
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

/** Only a planned run accepts part digests. */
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
      ...(options.value('--pin-tag') === undefined
        ? {}
        : { tag: matchingValue(options, '--pin-tag', PIN_TAG, 'a pin tag') }),
      commit: commitValue(options, '--pin-commit'),
    },
    historyOut: newFolder(host, options, '--history-out'),
  };
}

function runOf(host: Host, options: ParsedOptions): Run {
  const remote = requiredValue(options, '--remote');
  try {
    transportOf(remote);
    queueServer(remote);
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

const MISSING_PREVIOUS_REASONS: ReadonlySet<string> = new Set([
  'own_run_unknown',
  'no_run',
  'not_succeeded',
  'artifact_missing',
  'artifact_expired',
]);

const pinBlobForm = /^100644 blob ([0-9a-f]{40}|[0-9a-f]{64})\ttemrax\.pin\.json\0$/u;

/** Reads `ls-tree -z <commit> -- temrax.pin.json` in `target`; `null` on failure. */
function pinTreeLine(target: GitRepository, commit: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      target.git,
      ['-C', target.repository, 'ls-tree', '-z', commit, '--', 'temrax.pin.json'],
      { encoding: 'utf8', windowsHide: true, timeout: 15_000 },
      (error, stdout) => resolve(error ? null : stdout),
    );
  });
}

/** Whether `temrax.pin.json` has the exact same regular-file blob OID at `baseParent` and `base`. */
async function samePinFile(
  target: GitRepository,
  baseParent: string,
  base: string,
): Promise<boolean> {
  const [before, after] = await Promise.all([
    pinTreeLine(target, baseParent),
    pinTreeLine(target, base),
  ]);
  if (before === null || after === null) return false;
  const beforeMatch = pinBlobForm.exec(before);
  const afterMatch = pinBlobForm.exec(after);
  return beforeMatch !== null && afterMatch !== null && beforeMatch[1] === afterMatch[1];
}

async function previousGroup(
  api: ActionsApi,
  repository: string,
  target: GitRepository,
  run: { readonly id: string; readonly base: string; readonly group: string },
  workflow: { readonly ref: string; readonly sha: string },
): Promise<
  | { readonly result: PreviousGroup; readonly baseParent: string }
  | {
      readonly result: Extract<PreviousGroup, { readonly outcome: 'none' }>;
      readonly baseParent: null;
    }
> {
  const { base } = run;
  const baseParent = await resolveCommit(target, `${base}^1`);
  if (baseParent === null)
    return { result: { outcome: 'none', reason: 'no_run' }, baseParent: null };
  try {
    const workflowUrl = await ownWorkflowUrl(api, run);
    if (workflowUrl === null)
      return { result: { outcome: 'none', reason: 'own_run_unknown' }, baseParent };
    return {
      result: await previousGroupOutput(api, {
        repository,
        base,
        baseParent,
        workflow,
        workflowUrl,
      }),
      baseParent,
    };
  } catch (error) {
    if (error instanceof CiRefusal)
      return { result: { outcome: 'none', reason: 'artifact_unreadable' }, baseParent };
    throw error;
  }
}

/** G collects P and V only when P planned. Unreadable artifacts leave verify missing. */
function stageChecks(
  host: Host,
  run: Run,
  git: GitRepository,
  stage: StageOptions,
  api: ActionsApi,
): Pick<QueueRunInput, 'serverVerify' | 'storeHistory' | 'storeTips'> {
  const storeTips: NonNullable<QueueRunInput['storeTips']> = async (tips) => {
    const { result: previous } = await previousGroup(
      api,
      run.name,
      git,
      { id: String(run.id), base: run.base, group: run.group },
      stage.workflow,
    );
    if (previous.outcome === 'none') return { outcome: 'grown' };
    const { tips: recorded } = readStoreTipsWithFormat(
      previous.content.manifest,
      previous.content.files,
    );
    return checkStoreTips(git, recorded, tips);
  };
  const storeHistory: NonNullable<QueueRunInput['storeHistory']> = async () => {
    const { result: previous, baseParent } = await previousGroup(
      api,
      run.name,
      git,
      { id: String(run.id), base: run.base, group: run.group },
      stage.workflow,
    );
    if (previous.outcome === 'none') {
      if (MISSING_PREVIOUS_REASONS.has(previous.reason))
        return { status: 'missing', reason: previous.reason };
      return { status: 'corrupt', reason: previous.reason };
    }
    let parsed: ReturnType<typeof readStoreTipsWithFormat>;
    try {
      parsed = readStoreTipsWithFormat(previous.content.manifest, previous.content.files);
    } catch {
      return { status: 'corrupt', reason: 'tips_unreadable' };
    }
    const incremental = !parsed.legacy && (await samePinFile(git, baseParent!, run.base));
    return {
      status: 'confirmed',
      tips: parsed.tips,
      incremental,
      check: (tips) => checkStoreTips(git, parsed.tips, tips),
    };
  };
  const { planDigest } = stage;
  if (planDigest === null) return { storeHistory, storeTips };
  const serverVerify: NonNullable<QueueRunInput['serverVerify']> = async (subject) => {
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
      return judgeServerVerify(context, planDigest, plans, artifacts, configuration.config);
    } catch (error) {
      if (error instanceof CiRefusal) return { status: 'refused', code: 'artifact_unreadable' };
      throw error;
    }
  };
  return { storeHistory, storeTips, serverVerify };
}

/** Publish only this group's observations, atomically, using the existing wrapper envelope. */
function writeStoreTips(run: Run, kept: StageOptions, answer: QueueRunAnswer): void {
  const snapshot = canonicalRecordTipsText(recordTipsOf(run.name, answer.records?.tips ?? []));
  const index = createHash('sha256').update(snapshot).digest('hex');
  const manifest: CiHistoryRun = {
    schemaVersion: 1,
    kind: 'ci-history-run',
    repository: run.name,
    run: { id: String(run.id), attempt: run.attempt },
    workflow: kept.workflow,
    subject: { base: run.base, group: run.group },
    index,
    records: [index],
  };
  const manifestText = canonicalJson(manifest);
  parseCiRecord(manifestText, 'ci-history-run');
  const parent = dirname(kept.historyOut);
  mkdirSync(parent, { recursive: true });
  const stage = mkdtempSync(join(parent, '.history-'));
  try {
    mkdirSync(join(stage, 'evidence'));
    writeFileSync(join(stage, 'manifest.json'), manifestText, { flag: 'wx' });
    writeFileSync(join(stage, 'evidence', index), snapshot, { flag: 'wx' });
    renameSync(stage, kept.historyOut);
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

/** Writes with Git, without user or system configuration; refuses as a seam when it fails. */
function runGit(git: GitRepository, args: readonly string[], home: string): Promise<void> {
  const start = (resolve: () => void, reject: (reason: Error) => void) =>
    execFile(
      git.git,
      ['-C', git.repository, ...args],
      { env: transportEnvironment(home), windowsHide: true, timeout: 60_000 },
      (error) => (error ? reject(new QueueRunSeamRefusal('git_failed')) : resolve()),
    );
  return whileChanging(() => new Promise(start));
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
  const queue = githubQueue({
    repository: input.name,
    runner: input.runner,
    host: queueServer(remote),
  });
  return {
    git,
    repository: input.name,
    base: input.base,
    group: input.group,
    entry: async (expected) => {
      // Both jobs fetch the group and check its parent before reading the platform entry.
      if (!expected && remote.startsWith('https://')) await checkQueueBase(git, input.base);
      return readEntry(queue, input, expected);
    },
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
    if (error instanceof PlatformUnavailable) {
      if (error.failure === 'rate_limit')
        throw new CliRefusal('vcs_unavailable', cures.rateLimited(error.retryAfter));
      return { outcome: 'unreadable', code: 'platform_unavailable' };
    }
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
  if (answer.continuity !== undefined) {
    lines.push(
      answer.continuity.status === 'unverified'
        ? `- History continuity: unverified (${shown(answer.continuity.reason)}); full store history checked`
        : `- History continuity: verified against previous group (${answer.continuity.incremental ? 'incremental' : 'full history after pin/format transition'})`,
    );
  }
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
    ...(answer.continuity === undefined ? {} : { continuity: answer.continuity }),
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

/** Wall-clock budget for `temrax gate queue-run` (matches job G's 20-minute timeout). */
const QUEUE_RUN_BUDGET_MS = 20 * 60_000;

/** `temrax gate queue-run [options]`. */
export async function gateQueueRun(argv: readonly string[], host: Host): Promise<ExitCode> {
  const nowMs = () => (host.now ? host.now().getTime() : Date.now());
  const deadlineMs = nowMs() + QUEUE_RUN_BUDGET_MS;
  const options = parseOptions(argv, GATE_QUEUE_RUN_OPTIONS);
  const run = runOf(host, options);
  const places = placesOf(host.home);
  createPrivateFolder(places.state, host.platform, host.environment);
  const parent = join(places.state, 'gate', 'queue-runs');
  mkdirSync(parent, { recursive: true });
  const folder = mkdtempSync(join(parent, 'run-'));
  try {
    const git = await ownRepository(run.git, folder);
    const githubHost = queueServer(run.remote);
    await checkQueueMirror(run.remote, run.git, run.base);
    const runner = host.github?.(run.gh) ?? ghCommand({ program: run.gh });
    const { stage } = run;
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
      qaOrder: (number) => orderDigest(runner, run.name, number, githubHost),
      ...(stage
        ? stageChecks(
            host,
            run,
            git,
            stage,
            actionsApi(run.name, runner, githubHost, { deadlineMs, now: nowMs }),
          )
        : {}),
    });
    if (stage) writeStoreTips(run, stage, answer);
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
