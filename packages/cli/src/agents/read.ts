// The project folder and its two configurations, as both `temrax agents` commands read them.
import { diagnoseMissingOrigin, missingOriginNextStep, originDefault } from '../origin-default.ts';
import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { PARTIAL_SANDBOX_ADVICE } from '../mac-advice.ts';
import { temraxCommand } from '../cli-name.ts';
import { ConfigRefusal, loadConfig, readConfigSource } from '@temrax/core/config';
import type { ConfigSource, EffectiveConfig } from '@temrax/core/config';
import {
  blobBytes,
  fileBlob,
  gitEnvironment,
  gitSettings,
  isAncestor,
  resolveCommit,
} from '@temrax/verify';
import { readSingleOriginUrl } from '../collection.ts';
import { parsePushOrigin, resolveSshConfigHost } from '../git-push.ts';
import { pinnedGithubHost } from '../github-site.ts';
import type { Host } from '../host.ts';
import { checkoutOf } from '../observe-root.ts';
import { hostPath } from '../options.ts';
import type { ParsedOptions } from '../options.ts';
import { CliRefusal } from '../outcome.ts';
import { criterionLine } from '../procedure.ts';
import type { Reading } from './text.ts';

type NotRead = Exclude<Reading, { readonly state: 'read' }>;
export type FileRead =
  | {
      readonly state: 'read';
      readonly config: EffectiveConfig;
      readonly fingerprint: string;
      readonly budgetInFile: boolean;
      readonly routeInFile: boolean;
      readonly reviewRounds: number | undefined;
    }
  | NotRead;

export function checkout(host: Host, options: ParsedOptions): string {
  const given = options.value('--repository');
  const folder = given === undefined ? process.cwd() : hostPath(host, given, '--repository');
  let found: string | null = null;
  try {
    found = checkoutOf(realpathSync.native(folder));
  } catch {
    /* Use the fixed diagnostic below. */
  }
  if (found === null)
    throw new CliRefusal(
      'checkout_refused',
      'Type temrax agents in a project folder, or name the project with --repository.',
    );
  return found;
}

// Git may check the same file out with other line ends.
export const fingerprintOf = (text: string) =>
  createHash('sha256').update(text.replaceAll('\r\n', '\n'), 'utf8').digest('hex').slice(0, 12);

export async function readFile(
  source: ConfigSource,
  missing: string,
  refused: string,
): Promise<FileRead> {
  let text = '';
  const read = async (from: ConfigSource) => (text = await readConfigSource(from));
  try {
    const config = await loadConfig({ source }, { read });
    const raw = JSON.parse(text) as { router?: unknown; review?: { rounds?: number } } | null;
    const router = raw?.router;
    const hasSetting = (name: string) =>
      router !== null && typeof router === 'object' && Object.hasOwn(router, name);
    return {
      state: 'read',
      config,
      fingerprint: fingerprintOf(text),
      budgetInFile: hasSetting('maxBudgetUsd'),
      routeInFile: hasSetting('route'),
      reviewRounds: raw?.review?.rounds,
    };
  } catch (error) {
    if (!(error instanceof ConfigRefusal)) throw error;
    const { code, issue } = error;
    return code === 'source_unavailable'
      ? { state: 'missing', code, cause: 'There is no temrax.config.json.', next: missing }
      : {
          state: 'refused',
          code,
          cause: 'Temrax does not accept temrax.config.json.' + (issue ? ' ' + issue.message : ''),
          ...(issue ? { place: issue.place } : {}),
          next:
            code === 'agent_routed'
              ? 'Temrax starts an agent of the section agents itself. Set its models in router.assignments only.'
              : refused,
        };
  }
}

export async function readMain(repository: string, git: string) {
  let denied = false;
  const noteDenial = () => {
    denied = true;
  };
  const target = await originDefault(repository, git, noteDenial);
  if (target === null) {
    const diagnosis = diagnoseMissingOrigin(repository, git, noteDenial);
    const advice = denied
      ? { cause: 'Windows refused to start Git.', next: PARTIAL_SANDBOX_ADVICE }
      : missingOriginNextStep(diagnosis, temraxCommand('init'));
    return {
      branch: null,
      commit: null,
      file: {
        state: 'unknown',
        code: 'repository_unreadable',
        cause: advice.cause,
        next: advice.next,
      } satisfies FileRead,
    };
  }
  const { ref, commit } = target;
  const hasLocalConfig =
    lstatSync(join(repository, 'temrax.config.json'), { throwIfNoEntry: false })?.isFile() ?? false;
  const file = await readFile(
    { kind: 'base', repository, commit, gitExecutable: git },
    hasLocalConfig
      ? 'Bring the file to the main branch, then run git fetch.'
      : `Run ${temraxCommand('init')}, bring temrax.config.json to the main branch, then run git fetch.`,
    'Correct the file and bring it to the main branch.',
  );
  return { branch: ref.replace('refs/remotes/', ''), commit, file };
}

/** `temrax-agents`, or the first name behind it that neither this repository nor its origin has. */
export async function freeBranch(repository: string, git: string): Promise<string> {
  for (let next = 1; ; next += 1) {
    const name = next === 1 ? 'temrax-agents' : `temrax-agents-${next}`;
    const refs = [`refs/heads/${name}`, `refs/remotes/origin/${name}`];
    const found = await Promise.all(refs.map((ref) => resolveCommit({ repository, git }, ref)));
    if (found.every((commit) => commit === null)) return name;
  }
}

/** Whether the commit has a configuration, accepted or not. */
export async function isCommitted(repository: string, commit: string, git: string) {
  try {
    await readConfigSource({ kind: 'base', repository, commit, gitExecutable: git });
    return true;
  } catch (error) {
    if (error instanceof ConfigRefusal) return error.code !== 'source_unavailable';
    throw error;
  }
}

/** Whether `HEAD` holds no commit outside `base`, using isolated Git plumbing (fail-closed). */
export async function headInBase(
  repository: string,
  head: string | null,
  base: string | null,
  git: string,
): Promise<boolean> {
  if (head === null || base === null) return false;
  if (head === base) return true;
  try {
    return await isAncestor({ repository, git }, head, base);
  } catch {
    return false;
  }
}

/** Whether the base commit's instructions name criteria — the same question `temrax deliver` asks. */
export async function baseKnowsCriteria(
  repository: string,
  commit: string | null,
  git: string,
): Promise<boolean> {
  if (commit === null) return false;
  const repo = { repository, git };
  const file = await fileBlob(repo, commit, 'AGENTS.md');
  return file !== null && (await blobBytes(repo, file)).includes(criterionLine);
}

/** Short name of the current branch (works on unborn `HEAD` too), or `null` when detached or unreadable. */
export function currentBranch(repository: string, git: string): string | null {
  const { status, stdout } = spawnSync(
    git,
    [...gitSettings, 'symbolic-ref', '--quiet', '--short', 'HEAD'],
    { cwd: repository, env: gitEnvironment(), windowsHide: true },
  );
  if (status !== 0 || !isUtf8(stdout)) return null;
  const name = stdout.toString('utf8').replace(/\r?\n$/u, '');
  return name.length > 0 && !/[\0\r\n]/u.test(name) ? name : null;
}

/** True when Git has a configured `origin` remote URL. */
export function hasOriginRemote(repository: string, git: string): boolean {
  const remote = spawnSync(git, [...gitSettings, 'remote', 'get-url', 'origin'], {
    cwd: repository,
    env: gitEnvironment(),
    windowsHide: true,
  });
  return remote.status === 0;
}

/** True only when `origin` is configured and Git holds zero `refs/remotes/origin/*` tracking refs yet. */
export function isUnpushedOrigin(repository: string, git: string): boolean {
  if (!hasOriginRemote(repository, git)) return false;
  const refs = spawnSync(
    git,
    [...gitSettings, 'for-each-ref', '--count=1', 'refs/remotes/origin'],
    { cwd: repository, env: gitEnvironment(), windowsHide: true },
  );
  return refs.status === 0 && isUtf8(refs.stdout) && refs.stdout.toString('utf8').trim() === '';
}

/** Whether `origin` points to a non-GitHub remote host (never true for github.com, GHE, or local fixture paths). */
export async function isNonGithubOrigin(
  repository: string,
  git: string,
  home: string,
): Promise<boolean> {
  const address = readSingleOriginUrl(repository, git);
  if (address === null) return false;
  if (isAbsolute(address) || /^[a-z]:[\\/]/iu.test(address) || address.startsWith('.'))
    return false;
  const parsed = parsePushOrigin(address, (alias) => resolveSshConfigHost(home, alias));
  if (parsed.kind === 'github') return false;
  if ((await pinnedGithubHost({ repository, git })) !== null) return false;
  return true;
}
