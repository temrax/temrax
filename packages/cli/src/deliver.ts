import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { LocalGitFailure, mergeTree, readPersonalTarget } from '@temrax/vcs-github';
import { ghCommand } from '@temrax/core';
import {
  mergeGovernanceSettings,
  operationSettings,
  type EffectiveConfig,
} from '@temrax/core/config';
import { collectsAfterDelivery } from '@temrax/core/observation';
import { AdapterRefusal } from '@temrax/core/vcs';
import {
  checkProvenance,
  githubCheckout,
  changedPaths,
  mergeBase,
  repositoryHead,
  untrustedConfigurationKeys,
  verifierLocation,
} from '@temrax/verify';
import { startCollection } from './collection.ts';
import { commandsOf } from './commands/settings.ts';
import { gateVerified } from './gate.ts';
import type { Host } from './host.ts';
import { parseOptions } from './options.ts';
import { baseCure, cures, deliveryMergedMessage } from './cures.ts';
import type { VerifiedCases } from './red-steps.ts';
import { CliRefusal, EXIT } from './outcome.ts';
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

// The verifier hashes a regular file. Resolving an environment's link to its base
// interpreter would run a different set of packages.
export function pythonProgram(host: Host, root: string) {
  const { TEMRAX_PYTHON, VIRTUAL_ENV } = host.environment;
  const program =
    TEMRAX_PYTHON ??
    (VIRTUAL_ENV &&
      join(VIRTUAL_ENV, host.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'));
  if (program && isAbsolute(program)) {
    try {
      checkProvenance(root, [
        { role: 'adapter', location: dirname(program) },
        { role: 'adapter', location: program },
      ]);
      accessSync(program, constants.X_OK);
      if (lstatSync(program).isFile()) return program;
    } catch {
      // Do not disclose local paths.
    }
  }
  throw new CliRefusal(
    'missing_python',
    'Activate a trusted external Python environment made with venv --copies. Use a regular interpreter file.',
  );
}

/** Every program that snap installed is a link to `snap`, which starts the one that it is called by. */
const SNAP_GH = '/snap/bin/gh';

/** GitHub CLI at one of its usual places. `installed` looks for the file; tests replace it. */
export function githubProgram({ platform }: Pick<Host, 'platform'>, installed = installedProgram) {
  const places =
    platform === 'win32'
      ? ['C:\\Program Files\\GitHub CLI\\gh.exe']
      : ['/usr/bin/gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh'];
  const gh = installed(places);
  if (gh !== undefined) return gh;
  if (platform !== 'win32') {
    if (installed([SNAP_GH]) !== undefined) return SNAP_GH;
    places.push(SNAP_GH);
  }
  throw new CliRefusal(
    'missing_gh',
    `Install GitHub CLI and sign in with "gh auth login". Temrax looks for it only at ${places.join(', ')}.`,
  );
}

export async function project(host: Host, root: string, gh = githubProgram(host)) {
  const git = gitExecutable(host, parseOptions([], {}));
  const repo = { repository: root, git };
  let keys: readonly string[] = [];
  try {
    checkProvenance(root, [
      { role: 'verifier', location: verifierLocation },
      { role: 'git', location: git },
      { role: 'git', location: gh },
    ]);
    keys = await untrustedConfigurationKeys(repo);
    const checkout = keys.length > 0 ? null : await githubCheckout(repo);
    if (checkout) return { ...checkout, repo, gh };
  } catch {
    /* Neither remote strings nor local paths belong in a refusal. */
  }
  throw new CliRefusal(
    'checkout_refused',
    keys.length > 0
      ? cures.gitSettings(keys)
      : 'Use the root of a trusted GitHub checkout with a branch, one origin and tools outside the checkout.',
  );
}

type Project = Awaited<ReturnType<typeof project>>;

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
  throw new CliRefusal(
    'github_unavailable',
    'Check GitHub CLI sign-in and repository access. Run "gh auth login".',
  );
}

export async function checkDefaultBranch(host: Host, target: Project) {
  if (
    target.branch !== 'main' ||
    (await readGithub(host, target, 'branches/main', '.commit.sha | @json')) !== target.head
  )
    throw new CliRefusal('base_changed', 'Start on the current main branch of the GitHub project.');
}

export async function checkoutPull(host: Host, target: Project, purpose: 'deliver' | 'qa') {
  const { name, branch, head } = target;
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
    pull.ref !== 'main' ||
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
      purpose === 'qa'
        ? 'Push this branch and open one pull request to main in the same repository.'
        : 'Push this branch and make exactly one same-repository pull request to main ready.',
    );
  return {
    number: pull.number as number,
    base: pull.base as string,
    head,
    ref: pull.ref as string,
  };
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
async function checkLanding(
  host: Host,
  { name, gh, repo }: Project,
  base: string,
  python?: string,
) {
  try {
    const runner = host.github?.(gh) ?? ghCommand({ program: gh });
    await readPersonalTarget({ repository: name, runner });
  } catch (error) {
    if (error instanceof AdapterRefusal && error.reason === 'queue_required')
      throw new CliRefusal(
        error.reason,
        `${cures.queueRequired} The command for this change: temrax verify run --repository "${repo.repository}" --base ${base}${python === undefined ? '' : ` --python "${python}"`}`,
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
        `The configuration on main cannot be used: ${JSON.stringify(error.detail)}`,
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
        'Include the current main configuration before delivery.',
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
        'Include overlapping changes from main before delivery.',
      );
  }
  const python =
    configuration.settings.stack.adapter === 'python'
      ? pythonProgram(host, repo.repository)
      : undefined;
  await checkLanding(host, target, base, python);
  configured(configuration.config, pull.number);
  host.terminal?.()?.show(cures.deliveryStartNotice);
  // Verify against the branch point. Only the gate can accept the actual merge
  // after checking every path moved by the current base for test impact.
  let original: string | null = null;
  let originalCases: VerifiedCases | null = null;
  let line = '{}';
  const verification = await verifyMerge(
    host,
    repo,
    base,
    repositoryHead(),
    python,
    (digest, cases) => {
      original = digest;
      originalCases = cases;
    },
    (written) => {
      line = written;
    },
  );
  // The user sees what verification knows: where it stopped, why, what failed and what to do next.
  const { stage, stopped, reason, detail, hint, environmentHint, failures, commands, retried } =
    JSON.parse(line);
  const found = {
    ...(commands === undefined ? {} : { commands }),
    ...(retried === undefined ? {} : { retried }),
  };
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
        ...(environmentHint === undefined ? {} : { environmentHint }),
        failures,
        ...found,
      }),
    );
    return EXIT.domainBlocked;
  }
  if (verification && verification.result.candidate !== head)
    throw new CliRefusal('head_changed', 'The verified checkout moved. Start delivery again.');
  let verifiedCases: VerifiedCases | null = originalCases;
  if (verifiedCases === null && verification?.execution?.outcome === 'executed') {
    let passed = 0;
    let skipped = 0;
    let counted = false;
    for (const entry of verification.execution.obligations) {
      if ('cases' in entry && entry.cases !== null) {
        passed += entry.cases.passed;
        skipped += entry.cases.skipped;
        counted = true;
      }
    }
    if (counted) verifiedCases = { passed, skipped };
  }
  const answering: Host = {
    ...host,
    write: (answer) => {
      const parsed = JSON.parse(answer) as Record<string, unknown>;
      const message =
        parsed['outcome'] === 'merged'
          ? deliveryMergedMessage({
              cases: verifiedCases,
              head,
              pullRequest: pull.number,
              branch: pull.ref,
            })
          : undefined;
      const rawReport = parsed['report'];
      const report =
        rawReport !== null &&
        typeof rawReport === 'object' &&
        !Array.isArray(rawReport) &&
        'status' in rawReport &&
        (rawReport.status === 'reported' || rawReport.status === 'repeated')
          ? {
              ...rawReport,
              where: `local Git ref refs/temrax/reports/${pull.number} (not a pull request comment)`,
            }
          : rawReport;
      host.write(
        JSON.stringify({
          ...(message === undefined ? {} : { message }),
          ...parsed,
          ...(rawReport === undefined ? {} : { report }),
          ...found,
        }),
      );
    },
  };
  return gateVerified(answering, repo, name, gh, pull, green);
}
