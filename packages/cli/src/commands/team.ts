import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { teamCheck } from '@temrax/core/config';
import {
  changedPaths,
  treePaths,
  repositoryHead,
  resolveCommit,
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
import { teamCounts, type CommandAnswer } from './answer.ts';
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
} from './team-summary.ts';

const configPath = 'temrax.config.json';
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
    if (code === 'team_check_mode_conflict' || code === 'team_check_unknown')
      throw new TeamBlocked(code);
    if (error.stop === 'commands_unsupported' || error.stop === 'format_unknown')
      throw new TeamBlocked(error.stop, typeof code === 'string' ? code : error.stop);
    throw new TeamBlocked('configuration_refused', typeof code === 'string' ? code : error.stop);
  }
}

function outside(repo: GitRepository, path: string) {
  const rel = relative(realpathSync.native(repo.repository), realpathSync.native(path));
  if (!(isAbsolute(rel) || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')))
    throw new TeamBlocked('state_mismatch');
}

function diagnostic(host: Host, root: string, answer: CommandAnswer, rules: Origin): TeamCommand {
  const outcome =
    answer.failed.length || answer.exit !== 0
      ? 'red'
      : answer.problems.length
        ? 'no_results'
        : 'passed';
  const result: TeamCommand = { ...answer, outcome, rules };
  if (outcome !== 'passed') {
    try {
      const bytes = readFileSync(join(root, answer.name + '.log'));
      result.tail = endLines(bytes, 8192);
      if (bytes.length) host.output('stderr', commandLog(answer.name, bytes));
    } catch {
      /* No output before a launch refusal. */
    }
  }
  return result;
}

/** Supplying no original-result callback disables delivery reuse. Each rule set has its own state. */
export async function verifyRules(
  host: Host,
  repo: GitRepository,
  event: TeamEvent,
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
    const runner: Host & { teamOutput: string } = { ...host, home, teamOutput: home };
    let line: { reason?: string; commands?: CommandAnswer[]; detail?: unknown; hint?: string } = {};
    const counts = new Map<string, { passed: number; skipped: number }>();
    const verification = await teamCounts.run(counts, () =>
      verify(runner, repo, base, repositoryHead(), python, undefined, (text) => {
        line = JSON.parse(text);
      }),
    );
    const commands = (line.commands ?? []).map((answer) => ({
      ...diagnostic(host, home, answer, rules),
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
      reason: valid ? undefined : (reason ?? 'no_results'),
      detail: line.detail,
      hint: line.hint,
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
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
      proposed = await configuration(repo, event.commit, false);
    } catch (error) {
      if (error instanceof TeamBlocked)
        return { ...blocked('new_configuration_refused'), detail: error.detail ?? error.reason };
      throw error;
    }
    if (proposed) {
      try {
        checkWrappers(commandsOf(proposed.settings.stack), changed);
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
  const parent = event.manual ? await resolveCommit(repo, event.commit + '^1') : undefined;
  const notices = commandNotices(
    noticeSource ? commandsOf(noticeSource.settings.stack) : [],
    parent ? await changedPaths(repo, parent, event.commit) : changed,
  );
  if (policy === 'workflow-queue' && event.event === 'pull_request')
    return { outcome: 'admitted', notices };
  const trial = event.manual ? 'manual' : setup ? 'setup' : undefined;
  const sets: Origin[] = setup ? ['change'] : proposed ? ['base', 'change'] : ['base'];
  const commands: TeamCommand[] = [];
  const runs = { base: 0, change: 0 };
  const remaining: Partial<Record<Origin, number>> = {};
  let failure: TeamResult | undefined;
  for (const rules of sets) {
    if ((await resolveCommit(repo, 'HEAD')) !== event.commit)
      throw new TeamBlocked('state_mismatch');
    const source = rules === 'base' ? original : proposed;
    if (!source) throw new TeamBlocked('configuration_refused');
    const result = await verify(
      host,
      repo,
      event,
      rules === 'base' ? base : event.commit,
      rules,
      source.settings.stack.adapter,
    );
    runs[rules]++;
    commands.push(...result.commands);
    const left = commandsOf(source.settings.stack).length - result.commands.length;
    if (left > 0 && result.commands.some((c) => c.outcome !== 'passed')) remaining[rules] = left;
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
    result = { ...blocked(error.reason), detail: error.detail };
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
