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
// Stage 1a observes. The run is red only when the wrapper itself fails, when the would-run check
// finds a reason, or when the configuration at S sets the queue gate `required` and any reason is
// found. Everything else is reported in the job summary, with `observing-no-merge-guarantee`.
//
// Trust boundaries: the run's environment, the event file, GitHub's answers (rules, runs), the
// answer of `git ls-remote` and the Git objects of S, X and the base are external and read exactly;
// values between these modules are internal.

import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { launcherGraph } from './imports.ts';
import { exactJsonOf, isRecord } from './json.ts';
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
const COMMIT = /^[0-9a-f]{40}$/u;

export type PinReason = 'pin_unknown' | 'pin_unsupported';
export type Reason = SubjectReason | WouldRunReason | PinReason;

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

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

// ---- The live sources: the run's environment, Git and the GitHub API -------------------------

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
}

function git(args: readonly string[]): { status: number | null; stdout: Buffer } {
  const result = spawnSync('git', [...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw new Error('Git could not be started');
  return { status: result.status, stdout: result.stdout };
}

function gitText(args: readonly string[]): string {
  const result = git(args);
  if (result.status !== 0) throw new Error(`git ${args[0]} failed`);
  return result.stdout.toString('utf8').trim();
}

function blob(commit: string, path: string): Uint8Array | null {
  const result = git(['cat-file', 'blob', `${commit}:${path}`]);
  return result.status === 0 ? result.stdout : null;
}

/** The commit a tag names at origin: the peeled line of an annotated tag, else the tag's own. */
export function tagCommitOf(answer: string, tag: string): string | null | 'unreadable' {
  const named = new Map<string, string>();
  for (const line of answer.split('\n').filter((text) => text !== '')) {
    const [commit, ref, ...rest] = line.split('\t');
    if (commit === undefined || ref === undefined || rest.length > 0 || !COMMIT.test(commit))
      return 'unreadable';
    named.set(ref, commit);
  }
  return named.get(`refs/tags/${tag}^{}`) ?? named.get(`refs/tags/${tag}`) ?? null;
}

function tagCommit(tag: string): string | null | 'unreadable' {
  const result = git(['ls-remote', 'origin', `refs/tags/${tag}`, `refs/tags/${tag}^{}`]);
  if (result.status !== 0) return 'unreadable';
  return tagCommitOf(result.stdout.toString('utf8'), tag);
}

/**
 * Whether a launcher text is a TypeScript module Node would load: its types strip (erasable syntax
 * only, a parse error throws), and Node's syntax check accepts the result as a JavaScript module.
 * Node's own check of a `.mts` file with imports does not parse it (seen on Node 24), so the check
 * runs on the stripped text as `.mjs`. Nothing runs.
 */
export function syntaxOk(text: string): boolean {
  let script: string;
  try {
    script = stripTypeScriptTypes(text);
  } catch {
    return false;
  }
  const folder = mkdtempSync(join(tmpdir(), 'queue-gate-'));
  try {
    const file = join(folder, 'check.mjs');
    writeFileSync(file, script);
    return spawnSync(process.execPath, ['--check', file], { stdio: 'ignore' }).status === 0;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

async function api(path: string): Promise<{ status: number; body: unknown }> {
  const apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com';
  const response = await fetch(`${apiUrl}/repos/${required('GITHUB_REPOSITORY')}${path}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${required('GITHUB_TOKEN')}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  let body: unknown = undefined;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  return { status: response.status, body };
}

/** The raw active rules of `main`, or undefined when GitHub does not answer them. */
async function rulesOfMain(): Promise<unknown> {
  try {
    const answer = await api('/rules/branches/main?per_page=100');
    return answer.status === 200 ? answer.body : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the newest run of the shadow as a repository workflow, on `merge_group` with head
 * `commit`, succeeded in its latest attempt. Any doubt answers no.
 */
export function shadowRunGreenOf(answer: unknown, commit: string, workflowsUrl: string): boolean {
  const runs = isRecord(answer) ? answer.workflow_runs : undefined;
  if (!Array.isArray(runs)) return false;
  const matching = runs.filter(
    (run) =>
      isRecord(run) &&
      run.path === SHADOW_PATH &&
      run.event === 'merge_group' &&
      run.head_sha === commit &&
      typeof run.workflow_id === 'number' &&
      run.workflow_url === `${workflowsUrl}/${run.workflow_id}` &&
      typeof run.id === 'number',
  ) as Record<string, unknown>[];
  const newest = matching.sort((a, b) => (b.id as number) - (a.id as number))[0];
  return newest !== undefined && newest.status === 'completed' && newest.conclusion === 'success';
}

async function shadowRunGreenLive(commit: string): Promise<boolean> {
  const name = SHADOW_PATH.slice(SHADOW_PATH.lastIndexOf('/') + 1);
  try {
    const answer = await api(
      `/actions/workflows/${name}/runs?event=merge_group&head_sha=${commit}&per_page=100`,
    );
    const apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com';
    const workflowsUrl = `${apiUrl}/repos/${required('GITHUB_REPOSITORY')}/actions/workflows`;
    return answer.status === 200 && shadowRunGreenOf(answer.body, commit, workflowsUrl);
  } catch {
    return false;
  }
}

/** The rules of `main` in one line per rule: type, source, and each workflows entry. */
function rulesSummary(rules: unknown): string[] {
  if (!Array.isArray(rules)) return ['- the rules of main were not read'];
  return rules.map((rule) => {
    if (!isRecord(rule)) return '- (a rule that is no object)';
    const source = `${String(rule.ruleset_source_type)} ${String(rule.ruleset_id)}`;
    const parameters = isRecord(rule.parameters) ? rule.parameters : {};
    const entries = Array.isArray(parameters.workflows)
      ? `: ${parameters.workflows
          .map((entry) =>
            isRecord(entry)
              ? `{${Object.keys(entry)
                  .sort()
                  .map((key) => `${key}=${String(entry[key])}`)
                  .join(', ')}}`
              : '(no object)',
          )
          .join('; ')}`
      : '';
    return `- ${String(rule.type)} (${source})${entries}`;
  });
}

async function main(): Promise<void> {
  const summary: string[] = [`## queue-gate wrapper ${VERSION}`];
  let outcome: Outcome | undefined;
  try {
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
    const event: unknown = JSON.parse(readFileSync(required('GITHUB_EVENT_PATH'), 'utf8'));

    // The running wrapper must read itself whole at S; otherwise it is broken.
    if (launcherGraph(SELF, (path) => blob(run.workflowSha, path)).reasons.length > 0)
      throw new Error("the wrapper's own files are not whole at its commit");
    const ownStage = stageOf(blob(run.workflowSha, CONFIG_PATH));
    if ('reason' in ownStage)
      throw new Error(`the configuration at the workflow's commit: ${ownStage.reason}`);

    const subjectGit: SubjectGit = {
      parents: (commit) =>
        gitText(['rev-list', '--parents', '-n', '1', commit]).split(' ').slice(1),
      isAncestor: (older, newer) => git(['merge-base', '--is-ancestor', older, newer]).status === 0,
      mainTip: gitText(['rev-parse', 'refs/remotes/origin/main^{commit}']),
    };
    const firstRules = await rulesOfMain();
    const readSubject = (rules: RulesRead): SubjectReason[] => {
      if (run.eventName === 'merge_group')
        return queueSubject(run, mergeGroupOf(event), rules, subjectGit);
      if (run.eventName === 'pull_request')
        return pullRequestSubject(run, pullRequestBaseOf(event), rules, subjectGit);
      return ['subject_event'];
    };
    const mode = run.eventName === 'merge_group' ? 'queue' : 'pull_request';
    const subjectFirst = readSubject(workflowEntries(firstRules));

    // The one shadow run the check may ask for is the run on S; it is read before the check.
    const shadowGreen = await shadowRunGreenLive(run.workflowSha);
    const sources: WouldRunSources = {
      blob,
      syntaxOk,
      tagCommit,
      shadowRunGreen: (commit) => commit === run.workflowSha && shadowGreen,
    };
    const wouldRunReasons = wouldRun(
      { source: run.workflowSha, subject: run.sha, launcher: SELF },
      sources,
    );
    const pins = mode === 'queue' ? pinReasons(blob(run.workflowSha, PIN_PATH), tagCommit) : [];

    // The subject again, right before the result: the rules are read once more.
    const lastRules = await rulesOfMain();
    const subjectReasons = unique([...subjectFirst, ...readSubject(workflowEntries(lastRules))]);
    outcome = decide(mode, ownStage.stage, subjectReasons, pins, wouldRunReasons);

    const base = mode === 'queue' ? mergeGroupOf(event).baseSha : '(none)';
    summary.push(
      `- mode: ${mode}; stage of the queue gate at the workflow's commit: ${outcome.stage}`,
      `- workflow commit S ${run.workflowSha}; commit under test ${run.sha}; base ${base}`,
      `- workflow ref ${run.workflowRef}; run ${process.env.GITHUB_RUN_ID ?? '?'} attempt ${process.env.GITHUB_RUN_ATTEMPT ?? '?'}`,
      `- would-decision: **${outcome.decision}**`,
      `- subject: ${subjectReasons.join(', ') || 'bound'}`,
      `- pin: ${pins.join(', ') || 'not read in a pull request run'}`,
      `- would-run: ${wouldRunReasons.join(', ') || 'holds'}`,
      `- result: ${outcome.red ? 'red' : 'green'}; observing-no-merge-guarantee`,
      '',
      '### Active rules of main, as the job token reads them',
      ...rulesSummary(lastRules),
    );
  } catch (error) {
    summary.push(
      `- wrapper_failed: ${error instanceof Error ? error.message : String(error)}`,
      '- result: red',
    );
  }
  const text = `${summary.join('\n')}\n`;
  process.stdout.write(text);
  process.stdout.write(`${JSON.stringify({ wrapper: VERSION, outcome: outcome ?? null })}\n`);
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile) appendFileSync(summaryFile, text);
  if (outcome === undefined || outcome.red) process.exitCode = 1;
}

if (import.meta.main) await main();
