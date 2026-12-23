import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  githubDefaultBranch,
  isBranchName,
  LocalGitFailure,
  mergeTree,
  readPersonalTarget,
} from '@temrax/vcs-github';
import { ghCommand } from '@temrax/core';
import {
  fromVersion8,
  mergeGovernanceSettings,
  operationSettings,
  type EffectiveConfig,
} from '@temrax/core/config';
import { collectsAfterDelivery } from '@temrax/core/observation';
import { otherOrigin } from '@temrax/observer';
import { AdapterRefusal } from '@temrax/core/vcs';
import {
  checkProvenance,
  githubCheckout,
  changedPaths,
  mergeBase,
  repositoryHead,
  verifierLocation,
} from '@temrax/verify';
import { startCollection } from './collection.ts';
import { commandsOf } from './commands/settings.ts';
import { imageStop } from './commands/image-delivery.ts';
import { gateVerified } from './gate.ts';
import type { Host } from './host.ts';
import { baseBranchMessage } from './init-advice.ts';
import { parseOptions } from './options.ts';
import { baseCure, cures, gateCure } from './cures.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import { checkedPythonEnvironment } from './python-env.ts';
import { gitCure, isGitFailure, mergeRefused } from './git-version.ts';
import { gitExecutable } from './settings.ts';
import { checkedBase, PlanStopped } from './verify-plan.ts';
import { verifyMerge } from './verify.ts';

// Never select a project executable through PATH, including a package manager's bin directory.
export function installedProgram(paths: readonly string[]) {
  for (const path of paths) {
    try {
      const program = realpathSync(path);
      accessSync(program, constants.X_OK);
      if (statSync(program).isFile()) return program;
    } catch {
      /* Try the next installation location. */
    }
  }
}

// Keep the virtual environment's own interpreter path so PEP 405 argv[0] selects its packages.
export function pythonProgram(host: Host, root: string) {
  const { TEMRAX_PYTHON, VIRTUAL_ENV } = host.environment;
  const program =
    TEMRAX_PYTHON ??
    (VIRTUAL_ENV &&
      join(VIRTUAL_ENV, host.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'));
  return checkedPythonEnvironment(root, program, host.platform).executable;
}

function githubProgram(host: Host) {
  const gh = installedProgram(
    host.platform === 'win32'
      ? ['C:\\Program Files\\GitHub CLI\\gh.exe']
      : ['/usr/bin/gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh'],
  );
  if (!gh)
    throw new CliRefusal('missing_gh', 'Install GitHub CLI in its standard location and sign in.');
  return gh;
}

export async function project(host: Host, root: string, gh = githubProgram(host)) {
  const git = gitExecutable(host, parseOptions([], {}));
  const repo = { repository: root, git };
  try {
    checkProvenance(root, [
      { role: 'verifier', location: verifierLocation },
      { role: 'git', location: git },
      { role: 'git', location: gh },
    ]);
    const checkout = await githubCheckout(repo);
    if (checkout) return { ...checkout, repo, gh };
  } catch {
    /* Neither remote strings nor local paths belong in a refusal. */
  }
  // The name of the server is the only part of the address that is shown.
  const other = await otherOrigin(root, git);
  if (other !== null) throw new CliRefusal('checkout_refused', cures.otherHost(other.host));
  throw new CliRefusal(
    'checkout_refused',
    'Use the root of a trusted GitHub checkout with a branch, one origin and tools outside the checkout.',
  );
}

type Project = Awaited<ReturnType<typeof project>>;

const githubUnavailable = () =>
  new CliRefusal('github_unavailable', 'Check GitHub CLI sign-in and repository access.');

async function readGithub(
  host: Host,
  target: Project,
  resource: string,
  select: string,
): Promise<unknown> {
  try {
    const runner = host.github?.(target.gh) ?? ghCommand({ program: target.gh });
    const answer = await runner.run(
      ['api', '--hostname', 'github.com', 'repos/' + target.name + '/' + resource, '--jq', select],
      null,
      16384,
    );
    if (answer.exit === 0)
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(answer.stdout));
  } catch {
    /* Use a fixed diagnostic below. */
  }
  throw githubUnavailable();
}

/** The only branch a delivery can land on: the default branch GitHub reports for the repository. */
async function defaultBranch(host: Host, target: Project) {
  const runner = host.github?.(target.gh) ?? ghCommand({ program: target.gh });
  const branch = await githubDefaultBranch({ repository: target.name, runner }).catch(() => null);
  if (!branch) throw githubUnavailable();
  if (!isBranchName(branch.name))
    throw new CliRefusal(
      'branch_unsupported',
      'Temrax accepts a default branch name of ASCII letters, digits, ".", "_", "-" and "/".',
    );
  return branch;
}

export async function checkDefaultBranch(host: Host, target: Project) {
  const { name, tip } = await defaultBranch(host, target);
  if (target.branch !== name || tip !== target.head)
    throw new CliRefusal('base_changed', baseBranchMessage(target.branch, name));
}

export async function checkoutPull(
  host: Host,
  target: Project,
  purpose: 'deliver' | 'qa' | 'review',
) {
  const { name, branch, head } = target;
  // Bound before the pull request is read, so the pull request cannot choose where it lands.
  const { name: main } = await defaultBranch(host, target);
  const selector = encodeURIComponent(name.split('/')[0] + ':' + branch);
  const rows = await readGithub(
    host,
    target,
    'pulls?state=open&per_page=2&head=' + selector,
    '[.[] | {number,state,draft,branch:.head.ref,source:.head.repo.full_name,head:.head.sha,target:.base.repo.full_name,ref:.base.ref,base:.base.sha}]',
  );
  const pull = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
  const refused =
    !pull ||
    !Number.isSafeInteger(pull.number) ||
    pull.number < 1 ||
    pull.state !== 'open' ||
    typeof pull.draft !== 'boolean' ||
    (purpose === 'deliver' && pull.draft) ||
    pull.branch !== branch ||
    typeof pull.source !== 'string' ||
    pull.source.toLowerCase() !== name.toLowerCase() ||
    pull.target !== pull.source ||
    pull.ref !== main ||
    typeof pull.base !== 'string' ||
    !/^[a-f0-9]{40}$/u.test(pull.base) ||
    (purpose === 'deliver' && pull.base === head);
  if (!refused && pull.head !== head)
    throw new CliRefusal(
      'pull_refused',
      'GitHub shows another commit for this pull request than this checkout has. Push your commit. Right after a push wait a few seconds and start again.',
    );
  if (refused)
    throw new CliRefusal(
      'pull_refused',
      purpose === 'deliver'
        ? `Push this branch and make exactly one same-repository pull request to ${main} ready.`
        : `Push this branch and open one pull request to ${main} in the same repository.`,
    );
  return { number: pull.number as number, base: pull.base as string, head, main };
}

export async function deliver(argv: readonly string[], host: Host) {
  parseOptions(argv, {});
  return deliverProject(host, await project(host, process.cwd()));
}

export async function deliverProject(host: Host, target: Project) {
  let pullRequest: number | null = null;
  const exit = await decide(host, target, (config, number) => {
    if (collectsAfterDelivery(config)) pullRequest = number;
  });
  const { repo, name, gh } = target;
  if (pullRequest !== null)
    startCollection(host, { checkout: repo.repository, name, pullRequest, git: repo.git, gh });
  return exit;
}

/**
 * Refuses a protected main without a merge queue before the tests run. The landing itself asks GitHub
 * again. Whatever else this first look finds, or does not find, is left to that one.
 */
async function checkLanding(host: Host, { name, gh, repo }: Project, base: string) {
  try {
    const runner = host.github?.(gh) ?? ghCommand({ program: gh });
    await readPersonalTarget({ repository: name, runner });
  } catch (error) {
    if (error instanceof AdapterRefusal && error.reason === 'queue_required')
      throw new CliRefusal(
        error.reason,
        `${cures.queueRequired} The command for this change: temrax verify run --repository "${repo.repository}" --base ${base}`,
      );
  }
}

async function decide(
  host: Host,
  target: Project,
  configured: (config: EffectiveConfig, pullRequest: number) => void,
) {
  const { repo, name, gh, head } = target;
  const pull = await checkoutPull(host, target, 'deliver');
  let unusable: string | null = null;
  const configuration = await checkedBase(repo, pull.base).catch((error: unknown) => {
    if (isGitFailure(error)) throw new CliRefusal('git_failed', gitCure(repo.git));
    // Fetching the base again does not cure what it says about test commands.
    if (
      error instanceof PlanStopped &&
      (error.stop === 'commands_unsupported' || error.stop === 'format_unknown')
    )
      throw new CliRefusal(
        error.stop,
        `The configuration on ${pull.main} cannot be used: ${JSON.stringify(error.detail)}`,
      );
    // A base that is not here yet has the sentence below. Every other stop names its own cause.
    if (error instanceof PlanStopped && error.stop !== 'base_unresolved')
      unusable = baseCure(error.stop, error.detail);
    return null;
  });
  const base = configuration ? await mergeBase(repo, pull.base, head) : null;
  if (!configuration || !base || base === head)
    throw new CliRefusal(
      'base_changed',
      unusable ?? 'Fetch the current base, include it in this branch and verify again.',
    );
  if (
    operationSettings(configuration.config).mode !== 'single-user' ||
    configuration.settings.verify.effectLevel !== 'required' ||
    mergeGovernanceSettings(configuration.config).gate.effectLevel !== 'required'
  )
    throw new CliRefusal(
      'delivery_mode',
      'Use a single-user base with required verification and gate.',
    );
  if (base !== pull.base) {
    const previous = await checkedBase(repo, base).catch(() => null);
    if (!previous || previous.digest !== configuration.digest)
      throw new CliRefusal(
        'base_changed',
        `Include the current configuration of ${pull.main} before delivery.`,
      );
  }
  // The gate needs this merge in any case. What keeps Git from it is said before the tests.
  const merged = await mergeTree(repo, pull.base, head).catch((error: unknown) => {
    throw error instanceof LocalGitFailure ? mergeRefused(error, repo.git) : error;
  });
  if (base !== pull.base) {
    if ('conflict' in merged) {
      host.write(
        JSON.stringify({
          command: 'deliver',
          exit: EXIT.domainBlocked,
          outcome: 'merge_refused',
          merge: { refused: 'merge_conflict' },
          judgements: 0,
          decision: null,
          report: null,
        }),
      );
      return EXIT.domainBlocked;
    }
    const authored = new Set(await changedPaths(repo, base, head));
    if ((await changedPaths(repo, base, pull.base)).some((path) => authored.has(path)))
      throw new CliRefusal(
        'base_changed',
        `Include overlapping changes from ${pull.main} before delivery.`,
      );
  }
  await checkLanding(host, target, base);
  configured(configuration.config, pull.number);
  const python =
    configuration.settings.stack.adapter === 'python'
      ? pythonProgram(host, repo.repository)
      : undefined;
  // Verify against the branch point. Only the gate can accept the actual merge
  // after checking every path moved by the current base for test impact.
  let original: string | null = null;
  let line = '{}';
  const verification = await verifyMerge(
    host,
    repo,
    base,
    repositoryHead(),
    python,
    (digest) => {
      original = digest;
    },
    (written) => {
      line = written;
    },
  );
  // The user sees what verification knows: where it stopped, why, what failed and what to do next.
  const { stage, stopped, reason, detail, hint, failures, commands } = JSON.parse(line);
  const found = commands === undefined ? {} : { commands };
  const green =
    original ??
    (verification?.result.mode === 'required' && verification.result.verdict === 'passed'
      ? verification.green
      : null);
  if (!green) {
    host.write(
      JSON.stringify({
        command: 'deliver',
        exit: EXIT.domainBlocked,
        outcome: 'blocked',
        stage: stage ?? stopped ?? 'execution',
        reason:
          verification?.admission?.outcome === 'refused'
            ? verification.admission.reason
            : (reason ?? verification?.result.reason ?? 'verification_failed'),
        // JSON leaves out what verification did not say.
        detail,
        hint,
        failures,
        ...found,
      }),
    );
    return EXIT.domainBlocked;
  }
  if (verification && verification.result.candidate !== head)
    throw new CliRefusal('head_changed', 'The verified checkout moved. Start delivery again.');
  const stop = await imageStop(
    host,
    target,
    pull,
    base,
    configuration.config,
    green,
    commandsOf(configuration.settings.stack).length > 0,
  );
  if (stop) {
    host.write(
      JSON.stringify({
        command: 'deliver',
        exit: EXIT.domainBlocked,
        outcome: 'blocked',
        ...stop,
        ...found,
      }),
    );
    return EXIT.domainBlocked;
  }
  const { config } = configuration;
  const planners = fromVersion8(config) ? (config.qa?.required ?? []).map(({ role }) => role) : [];
  const answering: Host = {
    ...host,
    write: (line) => {
      const answer = JSON.parse(line);
      const cure = answer.decision ? gateCure(answer.decision, planners) : null;
      host.write(JSON.stringify({ ...answer, ...found, ...(cure === null ? {} : { hint: cure }) }));
    },
  };
  return gateVerified(answering, repo, name, gh, pull, green);
}
