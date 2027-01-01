import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { teamCheck } from '@temrax/core/config';
import {
  changedPaths,
  VerifyRefusal,
  treePaths,
  repositoryHead,
  resolveCommit,
  type CommandSelection,
  type GitRepository,
} from '@temrax/verify';
import { teamEvent, TeamBlocked, type TeamEvent } from '@temrax/vcs-github';
import { pythonProgram } from '../deliver.ts';
import type { Host } from '../host.ts';
import { parseOptions } from '../options.ts';
import { CliRefusal, EXIT } from '../outcome.ts';
import { gitExecutable } from '../settings.ts';
import { checkedBase, PlanStopped } from '../verify-plan.ts';
import { verifyMerge } from '../verify.ts';
import { checkWrappers } from './profile.ts';
import { teamDiagnostics, type CommandAnswer } from './answer.ts';
import { commandsOf } from './settings.ts';
import { fetchTeam, checkWorkflow, teamBase } from './team-git.ts';
import {
  commandNotices,
  commandLog,
  endLines,
  summary,
  type Origin,
  type TeamCommand,
  type TeamResult,
  type TeamStep,
} from './team-summary.ts';

const configPath = 'temrax.config.json';

class ConfigurationBlocked extends TeamBlocked {
  readonly issue: PlanStopped['issue'];

  constructor(reason: string, issue: PlanStopped['issue'], detail?: string) {
    super(reason, detail);
    this.issue = issue;
  }
}

const blocked = (reason: string): TeamResult => ({ outcome: 'blocked', reason });

async function configuration(repo: GitRepository, commit: string, optional: boolean) {
  try {
    return await checkedBase(repo, commit);
  } catch (error) {
    if (!(error instanceof PlanStopped)) throw error;
    const code = error.detail.code;
    if (
      optional &&
      code === 'source_unavailable' &&
      !(await treePaths(repo, commit)).includes(configPath)
    )
      return null;
    if (
      code === 'team_check_mode_conflict' ||
      code === 'team_check_unknown' ||
      code === 'team_check_host'
    )
      throw new ConfigurationBlocked(code, error.issue);
    if (error.stop === 'commands_unsupported' || error.stop === 'format_unknown')
      throw new TeamBlocked(error.stop, typeof code === 'string' ? code : error.stop);
    throw new ConfigurationBlocked(
      'configuration_refused',
      error.issue,
      typeof code === 'string' ? code : error.stop,
    );
  }
}

function outside(repo: GitRepository, path: string) {
  const rel = relative(realpathSync.native(repo.repository), realpathSync.native(path));
  if (!(isAbsolute(rel) || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')))
    throw new TeamBlocked('state_mismatch');
}

function diagnostic(
  answer: CommandAnswer,
  rules: Origin,
  tail: string | undefined,
  judged?: string,
): TeamCommand {
  const outcome =
    judged === 'blocked' || judged === 'not_run'
      ? 'no_results'
      : judged === 'failed' || answer.failed.length || (answer.exit !== null && answer.exit !== 0)
        ? 'red'
        : answer.exit === null || answer.problems.length
          ? 'no_results'
          : 'passed';
  const result: TeamCommand = { ...answer, outcome, rules };
  if (outcome !== 'passed' && tail) result.tail = tail;
  return result;
}

interface VerifyLine {
  reason?: string;
  commands?: CommandAnswer[];
  skippedCommands?: CommandSelection['skipped'];
  detail?: unknown;
  hint?: string;
  obligations?: {
    label: string | null;
    outcome: string;
    cases: { passed: number; skipped: number } | null;
  }[];
  failures?: { step: string; failed: string[] }[];
}

/** Only the judged counts and case names survive removal of the private evidence store. */
function builtInSteps(line: VerifyLine, rules: Origin): TeamStep[] {
  const steps: TeamStep[] = [];
  for (const { label, outcome, cases } of line.obligations ?? []) {
    if (!label || (outcome !== 'failed' && outcome !== 'passed')) continue;
    steps.push({
      name: label,
      rules,
      outcome: outcome === 'failed' ? 'red' : 'passed',
      failed:
        outcome === 'failed' ? (line.failures?.find((f) => f.step === label)?.failed ?? []) : [],
      ...(cases && { passed: cases.passed, skipped: cases.skipped }),
    });
  }
  return steps;
}

/** Supplying no original-result callback disables delivery reuse. Each rule set has its own state. */
export async function verifyRules(
  host: Host,
  repo: GitRepository,
  event: TeamEvent & { readonly allowedEnvironment?: readonly string[] },
  base: string,
  rules: Origin,
  adapter: string,
  verify = verifyMerge,
) {
  let python: string | undefined;
  if (adapter === 'python') {
    try {
      python = pythonProgram(host, repo.repository);
    } catch (error) {
      if (error instanceof CliRefusal)
        return { commands: [], reason: error.code, hint: error.message };
      throw error;
    }
  }
  const temp = host.environment.RUNNER_TEMP!;
  outside(repo, temp);
  const home = mkdtempSync(join(temp, 'team-'));
  try {
    const runner = { ...host, home };
    let line: VerifyLine = {};
    const counts = new Map<string, { passed: number; skipped: number }>();
    const tails = new Map<string, string>();
    const verification = await teamDiagnostics.run(
      {
        counts,
        log(name, bytes) {
          tails.set(name, endLines(bytes, 8192));
          host.output('stderr', commandLog(name, bytes));
        },
      },
      () =>
        verify(
          runner,
          repo,
          base,
          repositoryHead(),
          python,
          undefined,
          (text) => {
            line = JSON.parse(text);
          },
          rules === 'change' || event.manual ? event.commit : undefined,
          rules === 'change' ? (event.allowedEnvironment ?? []) : undefined,
        ),
    );
    const outcomes = new Map(line.obligations?.map(({ label, outcome }) => [label, outcome]));
    const commands = (line.commands ?? []).map((answer) => ({
      ...diagnostic(answer, rules, tails.get(answer.name), outcomes.get(answer.name)),
      ...counts.get(answer.name),
    }));
    const reason =
      verification?.admission?.outcome === 'refused'
        ? verification.admission.reason
        : (verification?.result.reason ?? line.reason);
    const valid =
      verification?.result.candidate === event.commit &&
      verification.result.verdict === 'passed' &&
      !verification.blocks;
    return {
      commands,
      skippedCommands: line.skippedCommands?.map((command) => ({ ...command, rules })),
      steps: adapter === 'command' ? [] : builtInSteps(line, rules),
      reason: valid ? undefined : (reason ?? 'no_results'),
      detail: line.detail,
      hint: line.hint,
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** A manual trial uses its own rules. Only the input notices need the previous tree. */
async function manualNoticePaths(repo: GitRepository, commit: string) {
  try {
    const parent = await resolveCommit(repo, commit + '^1');
    return parent ? await changedPaths(repo, parent, commit) : [];
  } catch (error) {
    if (error instanceof VerifyRefusal && error.code === 'git_failed') return [];
    throw error;
  }
}

export async function judgeTeam(
  host: Host,
  repo: GitRepository,
  event: TeamEvent,
  base: string,
  verify = verifyRules,
): Promise<TeamResult> {
  const original = await configuration(repo, base, true);
  const policy = original && teamCheck(original.config);
  if (policy && !event.manual) await checkWorkflow(repo, event, base);
  const changed = event.manual ? [] : await changedPaths(repo, base, event.commit);
  let proposed;
  if (changed.includes(configPath)) {
    try {
      proposed = await configuration(repo, event.commit, !policy);
    } catch (error) {
      if (error instanceof TeamBlocked && error.reason === 'team_check_host') throw error;
      if (error instanceof TeamBlocked)
        return {
          ...blocked('new_configuration_refused'),
          detail: error.detail ?? error.reason,
          ...(error instanceof ConfigurationBlocked ? error.issue : undefined),
        };
      throw error;
    }
    if (proposed && (policy || teamCheck(proposed.config))) {
      try {
        checkWrappers(commandsOf(proposed.settings.stack), changed, 'proposed');
      } catch (error) {
        if (error instanceof PlanStopped)
          return {
            ...blocked(error.stop),
            failedRules: 'change',
            detail: { ...error.detail, rules: 'change' },
          };
        throw error;
      }
    }
  }
  const setup = !policy && proposed && teamCheck(proposed.config);
  if (!setup && (!original || (!policy && !event.manual))) return { outcome: 'not_set_up' };
  const noticeSource = setup ? proposed : original;
  const notices = commandNotices(
    noticeSource ? commandsOf(noticeSource.settings.stack) : [],
    event.manual ? await manualNoticePaths(repo, event.commit) : changed,
  );
  if (policy === 'workflow-queue' && event.event === 'pull_request')
    return { outcome: 'admitted', notices };
  const trial = event.manual ? 'manual' : setup ? 'setup' : undefined;
  const sets: Origin[] = setup ? ['change'] : proposed ? ['base', 'change'] : ['base'];
  const commands: TeamCommand[] = [];
  const steps: TeamStep[] = [];
  const runs = { base: 0, change: 0 };
  const remaining: Partial<Record<Origin, number>> = {};
  const skippedCommands: NonNullable<TeamResult['skippedCommands']> = [];
  let failure: TeamResult | undefined;
  for (const rules of sets) {
    if ((await resolveCommit(repo, 'HEAD')) !== event.commit)
      throw new TeamBlocked('state_mismatch');
    const source = rules === 'base' ? original : proposed;
    if (!source) throw new TeamBlocked('configuration_refused');
    const result = await verify(
      host,
      repo,
      { ...event, allowedEnvironment: original?.settings.stack.environment ?? [] },
      rules === 'base' ? base : event.commit,
      rules,
      source.settings.stack.adapter,
    );
    runs[rules]++;
    commands.push(...result.commands);
    steps.push(...(result.steps ?? []));
    const skipped = result.skippedCommands ?? [];
    skippedCommands.push(...skipped);
    const left = commandsOf(source.settings.stack).length - result.commands.length - skipped.length;
    if (
      left > 0 &&
      result.commands.length > 0 &&
      (result.reason || result.commands.some((c) => c.outcome !== 'passed'))
    )
      remaining[rules] = left;
    if (result.reason && !failure)
      failure = {
        ...blocked(result.reason),
        failedRules: rules,
        detail: result.detail,
        hint: result.hint,
      };
  }
  return {
    ...(failure ?? { outcome: 'passed' }),
    trial,
    commands,
    ...(steps.length ? { steps } : {}),
    ...(skippedCommands.length ? { skippedCommands } : {}),
    runs,
    notices,
    ...(Object.keys(remaining).length ? { remaining } : {}),
  };
}

export async function team(argv: readonly string[], host: Host) {
  const [operation] = argv;
  if (argv.length !== 1 || (operation !== 'checkout' && operation !== 'check'))
    throw new CliRefusal('invalid_option', 'Use team checkout or team check without options.');
  const env = host.environment;
  let base: string | undefined;
  let commit: string | undefined;
  let head: string | undefined;
  let result: TeamResult;
  try {
    const event = teamEvent(env, () =>
      new TextDecoder('utf8', { fatal: true }).decode(readFileSync(env.GITHUB_EVENT_PATH!)),
    );
    commit = event.commit;
    head = event.head;
    const repository = env.GITHUB_WORKSPACE;
    if (!repository || !isAbsolute(repository)) throw new TeamBlocked('state_mismatch');
    const repo = { repository, git: gitExecutable(host, parseOptions([], {})) };
    if (operation === 'checkout') fetchTeam(repo, event, env.GITHUB_SERVER_URL, env.GITHUB_TOKEN);
    base = await teamBase(repo, event);
    if (operation === 'checkout') {
      const original = await configuration(repo, base, true);
      if (!event.manual && original && teamCheck(original.config))
        await checkWorkflow(repo, event, base);
      result = { outcome: 'checked_out' };
    } else result = await judgeTeam(host, repo, event, base);
  } catch (error) {
    if (!(error instanceof TeamBlocked)) throw error;
    result = {
      ...blocked(error.reason),
      detail: error.detail,
      ...(error instanceof ConfigurationBlocked ? error.issue : undefined),
    };
  }
  if (env.GITHUB_STEP_SUMMARY && (operation === 'check' || result.outcome === 'blocked'))
    summary(
      env.GITHUB_STEP_SUMMARY,
      commit ?? 'unavailable',
      base,
      result,
      head,
      env.GITHUB_EVENT_NAME,
    );
  const exit = result.outcome === 'blocked' ? EXIT.domainBlocked : EXIT.passed;
  const { hint: _hint, ...answer } = result;
  host.write(
    JSON.stringify({
      command: 'team',
      operation,
      exit,
      commit,
      base,
      ...answer,
      commands: result.commands?.map(({ tail, ...command }) => command),
    }),
  );
  return exit;
}
