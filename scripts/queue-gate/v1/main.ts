// The queue gate wrapper, version 1: the launcher that `.github/workflows/queue-gate.yml` starts on
// `pull_request` and `merge_group`. `docs/design/queue-gate.md` is the design.
//
//   node scripts/queue-gate/v1/main.ts
//
// It runs from a checkout of S, the workflow's own commit (`GITHUB_WORKFLOW_SHA`), with the commit
// under test X (`GITHUB_SHA`) fetched as Git objects only. It reads the pin record and the
// configuration at S, binds the run's subject, and runs the would-run check on X. Version 1 starts
// no gate: every pin it knows lacks the queue command, so a queue run reports `pin_unsupported`; a
// later version that starts the pinned gate comes through the shadow path.
//
// Stage 1a observes. The run is red when the wrapper itself fails, when the would-run check finds a
// reason, or when the configuration at S sets the queue gate `required` and any reason is found.
// Everything else is reported in the job summary, with `observing-no-merge-guarantee`.
//
// Trust boundaries: the run's environment, the event file, GitHub's answers (rules, runs), the
// answer of `git ls-remote` and the Git objects of S, X and the base are external and read exactly;
// values between these modules are internal.

import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';

import { launcherGraph } from './imports.ts';
import { exactJsonOf, isRecord, parseExactJson } from './json.ts';
import { readModule } from './module.ts';
import {
  mergeGroupOf,
  pullRequestBaseOf,
  pullRequestSubject,
  queueSubject,
  workflowEntries,
  type RulesRead,
  type RunEnvironment,
  type SubjectGit,
  type SubjectReason,
} from './subject.ts';
import {
  CONFIG_PATH,
  PIN_PATH,
  pinOf,
  stageOf,
  wouldRun,
  type Stage,
  type WouldRunReason,
  type WouldRunSources,
} from './would-run.ts';
import { SHADOW_PATH } from './workflow.ts';

/** This launcher, as the required file's step names it. */
export const SELF = 'scripts/queue-gate/v1/main.ts';
export const VERSION = 'v1';
const API_TIMEOUT_MS = 20_000;
const PAGE = 100;
const COMMIT = /^[0-9a-f]{40}$/u;

export type PinReason = 'pin_unknown' | 'pin_unsupported';

/** The wrapper's outcome: the would-decision, and whether the run is red. */
export interface Outcome {
  readonly mode: 'queue' | 'pull_request';
  readonly stage: Stage;
  readonly subjectReasons: readonly SubjectReason[];
  readonly pinReasons: readonly PinReason[];
  readonly wouldRunReasons: readonly WouldRunReason[];
  readonly decision: 'would-pass' | 'would-block';
  readonly red: boolean;
}

/** The decision over the reasons: the would-run check always blocks; the rest only when required. */
export function decide(
  mode: Outcome['mode'],
  stage: Stage,
  subjectReasons: readonly SubjectReason[],
  pinReasons: readonly PinReason[],
  wouldRunReasons: readonly WouldRunReason[],
): Outcome {
  const any = subjectReasons.length + pinReasons.length + wouldRunReasons.length > 0;
  return {
    mode,
    stage,
    subjectReasons,
    pinReasons,
    wouldRunReasons,
    decision: any ? 'would-block' : 'would-pass',
    red: wouldRunReasons.length > 0 || (stage === 'required' && any),
  };
}

/** Version 1 starts no gate: a known pin is unsupported, any other unknown. */
export function pinReasons(
  pinRecord: Uint8Array | null,
  tagCommit: (tag: string) => string | null | 'unreadable',
): PinReason[] {
  const pin = pinOf(exactJsonOf(pinRecord));
  if (pin === undefined || tagCommit(pin.tag) !== pin.commit) return ['pin_unknown'];
  return ['pin_unsupported'];
}

/**
 * The commit a tag names in the answer of `git ls-remote origin refs/tags/<tag> refs/tags/<tag>^{}`:
 * the peeled line of an annotated tag, else the tag's own line. A line of another form or ref, a
 * ref named twice, or a peeled line without its tag is unreadable; no line means no such tag.
 */
export function tagCommitOf(answer: string, tag: string): string | null | 'unreadable' {
  const own = `refs/tags/${tag}`;
  const peeled = `${own}^{}`;
  const named = new Map<string, string>();
  for (const line of answer.split('\n').filter((text) => text !== '')) {
    const [commit, ref, ...rest] = line.split('\t');
    if (
      commit === undefined ||
      ref === undefined ||
      rest.length > 0 ||
      !COMMIT.test(commit) ||
      (ref !== own && ref !== peeled) ||
      named.has(ref)
    )
      return 'unreadable';
    named.set(ref, commit);
  }
  if (named.has(peeled) && !named.has(own)) return 'unreadable';
  return named.get(peeled) ?? named.get(own) ?? null;
}

/**
 * Whether the newest run of the shadow as a repository workflow, on `merge_group` with head
 * `commit`, succeeded in its latest attempt. The list must be complete on one page and every run in
 * it readable before any is chosen; any doubt answers no.
 */
export function shadowRunGreenOf(answer: unknown, commit: string, workflowsUrl: string): boolean {
  if (!isRecord(answer)) return false;
  const runs = answer.workflow_runs;
  if (!Array.isArray(runs) || answer.total_count !== runs.length || runs.length >= PAGE)
    return false;
  for (const run of runs)
    if (
      !isRecord(run) ||
      !Number.isSafeInteger(run.id) ||
      !Number.isSafeInteger(run.workflow_id) ||
      typeof run.workflow_url !== 'string' ||
      typeof run.path !== 'string' ||
      typeof run.event !== 'string' ||
      typeof run.head_sha !== 'string' ||
      !COMMIT.test(run.head_sha) ||
      typeof run.status !== 'string' ||
      (run.conclusion !== null && typeof run.conclusion !== 'string')
    )
      return false;
  const matching = (runs as Record<string, unknown>[]).filter(
    (run) =>
      run.path === SHADOW_PATH &&
      run.event === 'merge_group' &&
      run.head_sha === commit &&
      run.workflow_url === `${workflowsUrl}/${String(run.workflow_id)}`,
  );
  const newest = matching.sort((a, b) => (b.id as number) - (a.id as number))[0];
  return newest !== undefined && newest.status === 'completed' && newest.conclusion === 'success';
}

/**
 * The object of a path in the answer of `git ls-tree -z <commit> -- <path>`: a regular file (mode
 * 100644, a blob) at exactly that path, else null.
 */
export function regularFileOf(answer: string, path: string): string | null {
  const entries = answer.split('\0').filter((entry) => entry !== '');
  if (entries.length !== 1) return null;
  const match = /^100644 blob ([0-9a-f]{40})\t(.*)$/su.exec(entries[0]!);
  return match !== null && match[2] === path ? match[1]! : null;
}

/** The rules of `main` in one line per rule: type, source, and each workflows entry. */
export function rulesSummary(rules: unknown): string[] {
  const shown = (value: unknown) => JSON.stringify(value) ?? 'undefined';
  if (!Array.isArray(rules)) return ['- the rules of main were not read'];
  return rules.map((rule) => {
    if (!isRecord(rule)) return '- (a rule that is no object)';
    const parameters = isRecord(rule.parameters) ? rule.parameters : {};
    const entries = Array.isArray(parameters.workflows)
      ? `: ${parameters.workflows.map((entry) => shown(entry)).join('; ')}`
      : '';
    return `- ${shown(rule.type)} (${shown(rule.ruleset_source_type)} ${shown(rule.ruleset_id)})${entries}`;
  });
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

// ---- The run: everything it reads comes through these sources --------------------------------

/** What the wrapper reads from outside; tests replace every part. */
export interface WrapperSources {
  env(name: string): string | undefined;
  /** The event file's text. */
  eventText(): string;
  /** Git in the checkout: the exit status and standard output of `git <args>`. */
  git(args: readonly string[]): { readonly status: number | null; readonly stdout: Buffer };
  readModule: WouldRunSources['readModule'];
  /** One answer of the repository's REST API (`path` below `/repos/{repository}`), as text. */
  api(path: string): Promise<{ readonly status: number; readonly text: string }>;
}

export interface WrapperRun {
  readonly lines: readonly string[];
  readonly outcome: Outcome | null;
  readonly exitCode: 0 | 1;
}

/** Runs the wrapper over its sources; any error makes the run red. */
export async function execute(sources: WrapperSources): Promise<WrapperRun> {
  const header = `## queue-gate wrapper ${VERSION}`;
  try {
    const { lines, outcome } = await judge(sources);
    return { lines: [header, ...lines], outcome, exitCode: outcome.red ? 1 : 0 };
  } catch (error) {
    return {
      lines: [
        header,
        `- wrapper_failed: ${error instanceof Error ? error.message : String(error)}`,
        '- result: red',
      ],
      outcome: null,
      exitCode: 1,
    };
  }
}

async function judge(sources: WrapperSources): Promise<{ lines: string[]; outcome: Outcome }> {
  const required = (name: string): string => {
    const value = sources.env(name);
    if (value === undefined || value === '') throw new Error(`${name} is not set`);
    return value;
  };
  const gitText = (args: readonly string[]): string => {
    const result = sources.git(args);
    if (result.status !== 0) throw new Error(`git ${args[0]} failed`);
    return result.stdout.toString('utf8').trim();
  };
  /** A regular file at a commit, read through its tree entry; null for anything else. */
  const blob = (commit: string, path: string): Uint8Array | null => {
    const entry = sources.git(['ls-tree', '-z', commit, '--', path]);
    if (entry.status !== 0) throw new Error(`git ls-tree failed for ${commit}`);
    const object = regularFileOf(entry.stdout.toString('utf8'), path);
    if (object === null) return null;
    const content = sources.git(['cat-file', 'blob', object]);
    if (content.status !== 0) throw new Error(`git cat-file failed for ${path}`);
    return content.stdout;
  };
  const tagCommit = (tag: string): string | null | 'unreadable' => {
    const result = sources.git(['ls-remote', 'origin', `refs/tags/${tag}`, `refs/tags/${tag}^{}`]);
    return result.status === 0 ? tagCommitOf(result.stdout.toString('utf8'), tag) : 'unreadable';
  };
  const rulesOfMain = async (): Promise<unknown> => {
    try {
      const answer = await sources.api(`/rules/branches/main?per_page=${PAGE}`);
      return answer.status === 200 ? parseExactJson(answer.text) : undefined;
    } catch {
      return undefined;
    }
  };

  const run: RunEnvironment = {
    eventName: required('GITHUB_EVENT_NAME'),
    repository: required('GITHUB_REPOSITORY'),
    repositoryId: required('GITHUB_REPOSITORY_ID'),
    workflowRef: required('GITHUB_WORKFLOW_REF'),
    workflowSha: required('GITHUB_WORKFLOW_SHA'),
    sha: required('GITHUB_SHA'),
  };
  for (const commit of [run.workflowSha, run.sha])
    if (!COMMIT.test(commit)) throw new Error('a commit of the run is not a full commit');
  if (gitText(['rev-parse', 'HEAD']) !== run.workflowSha)
    throw new Error("the checkout is not the workflow's own commit");
  gitText(['cat-file', '-e', `${run.sha}^{commit}`]);
  const event = parseExactJson(sources.eventText());

  // The running wrapper must read itself whole at S; otherwise it is broken.
  const atSource = (path: string) => blob(run.workflowSha, path);
  if (launcherGraph(SELF, atSource, sources.readModule, true).reasons.length > 0)
    throw new Error("the wrapper's own files are not whole at its commit");
  const ownStage = stageOf(atSource(CONFIG_PATH));
  if ('reason' in ownStage)
    throw new Error(`the configuration at the workflow's commit: ${ownStage.reason}`);

  const subjectGit: SubjectGit = {
    parents: (commit) => gitText(['rev-list', '--parents', '-n', '1', commit]).split(' ').slice(1),
    isAncestor: (older, newer) =>
      sources.git(['merge-base', '--is-ancestor', older, newer]).status === 0,
    mainTip: gitText(['rev-parse', 'refs/remotes/origin/main^{commit}']),
  };
  const mode = run.eventName === 'merge_group' ? 'queue' : 'pull_request';
  const readSubject = (rules: RulesRead): SubjectReason[] => {
    if (run.eventName === 'merge_group')
      return queueSubject(run, mergeGroupOf(event), rules, subjectGit);
    if (run.eventName === 'pull_request')
      return pullRequestSubject(run, pullRequestBaseOf(event), rules, subjectGit);
    return ['subject_event'];
  };
  const subjectFirst = readSubject(workflowEntries(await rulesOfMain()));

  // The one shadow run the check may ask for is the run on S; it is read before the check.
  const shadowName = SHADOW_PATH.slice(SHADOW_PATH.lastIndexOf('/') + 1);
  let shadowGreen = false;
  try {
    const answer = await sources.api(
      `/actions/workflows/${shadowName}/runs?event=merge_group&head_sha=${run.workflowSha}&per_page=${PAGE}`,
    );
    const apiUrl = sources.env('GITHUB_API_URL') || 'https://api.github.com';
    shadowGreen =
      answer.status === 200 &&
      shadowRunGreenOf(
        parseExactJson(answer.text),
        run.workflowSha,
        `${apiUrl}/repos/${run.repository}/actions/workflows`,
      );
  } catch {
    shadowGreen = false;
  }
  const wouldRunReasons = wouldRun(
    { source: run.workflowSha, subject: run.sha, launcher: SELF },
    {
      blob,
      readModule: sources.readModule,
      tagCommit,
      shadowRunGreen: (commit) => commit === run.workflowSha && shadowGreen,
    },
  );
  const pins = mode === 'queue' ? pinReasons(atSource(PIN_PATH), tagCommit) : [];

  // The subject again, right before the result: the rules are read once more.
  const lastRules = await rulesOfMain();
  const subjectReasons = unique([...subjectFirst, ...readSubject(workflowEntries(lastRules))]);
  const outcome = decide(mode, ownStage.stage, subjectReasons, pins, wouldRunReasons);
  const base = mode === 'queue' ? mergeGroupOf(event).baseSha : '(none)';
  const lines = [
    `- mode: ${mode}; stage of the queue gate at the workflow's commit: ${outcome.stage}`,
    `- workflow commit S ${run.workflowSha}; commit under test ${run.sha}; base ${base}`,
    `- workflow ref ${run.workflowRef}; run ${sources.env('GITHUB_RUN_ID') ?? '?'} attempt ${sources.env('GITHUB_RUN_ATTEMPT') ?? '?'}`,
    `- would-decision: **${outcome.decision}**`,
    `- subject: ${subjectReasons.join(', ') || 'bound'}`,
    `- pin: ${pins.join(', ') || 'not read in a pull request run'}`,
    `- would-run: ${wouldRunReasons.join(', ') || 'holds'}`,
    `- result: ${outcome.red ? 'red' : 'green'}; observing-no-merge-guarantee`,
    '',
    '### Active rules of main, as the job token reads them',
    ...rulesSummary(lastRules),
  ];
  return { lines, outcome };
}

// ---- The live sources: the run's environment, Git and the GitHub API -------------------------

function liveSources(): WrapperSources {
  return {
    env: (name) => process.env[name],
    eventText: () => {
      const file = process.env.GITHUB_EVENT_PATH;
      if (file === undefined || file === '') throw new Error('GITHUB_EVENT_PATH is not set');
      return readFileSync(file, 'utf8');
    },
    git: (args) => {
      const result = spawnSync('git', [...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024 * 1024,
      });
      if (result.error) throw new Error('Git could not be started');
      return { status: result.status, stdout: result.stdout };
    },
    readModule,
    api: async (path) => {
      const apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com';
      const token = process.env.GITHUB_TOKEN;
      const repository = process.env.GITHUB_REPOSITORY;
      if (!token || !repository) throw new Error('GITHUB_TOKEN or GITHUB_REPOSITORY is not set');
      const response = await fetch(`${apiUrl}/repos/${repository}${path}`, {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      return { status: response.status, text: await response.text() };
    },
  };
}

async function main(): Promise<void> {
  const run = await execute(liveSources());
  const text = `${run.lines.join('\n')}\n`;
  process.stdout.write(text);
  process.stdout.write(`${JSON.stringify({ wrapper: VERSION, outcome: run.outcome })}\n`);
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile) appendFileSync(summaryFile, text);
  process.exitCode = run.exitCode;
}

if (import.meta.main) await main();
