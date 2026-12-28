// The project folder and its two configurations, as both `temrax agents` commands read them.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { ConfigRefusal, loadConfig, readConfigSource } from '@temrax/core/config';
import type { ConfigSource, EffectiveConfig } from '@temrax/core/config';
import { gitEnvironment, gitSettings, resolveCommit } from '@temrax/verify';
import type { Host } from '../host.ts';
import { checkoutOf } from '../observe-root.ts';
import { hostPath } from '../options.ts';
import type { ParsedOptions } from '../options.ts';
import { CliRefusal } from '../outcome.ts';
import type { Reading } from './text.ts';

type NotRead = Exclude<Reading, { readonly state: 'read' }>;
export type FileRead =
  | { readonly state: 'read'; readonly config: EffectiveConfig; readonly fingerprint: string }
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
    return { state: 'read', config, fingerprint: fingerprintOf(text) };
  } catch (error) {
    if (!(error instanceof ConfigRefusal)) throw error;
    const { code } = error;
    return code === 'source_unavailable'
      ? { state: 'missing', code, cause: 'There is no temrax.config.json.', next: missing }
      : {
          state: 'refused',
          code,
          cause: 'Temrax does not accept temrax.config.json.',
          next:
            code === 'agent_routed'
              ? 'Temrax starts an agent of the section agents itself. Set its models in router.assignments only.'
              : refused,
        };
  }
}

/** The main branch of `origin`, as a clone or `git remote set-head` recorded it, or `null` without such a record. */
function mainOfOrigin(repository: string, git: string): string | null {
  const { status, stdout } = spawnSync(
    git,
    [...gitSettings, 'symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'],
    { cwd: repository, env: gitEnvironment(), encoding: 'utf8', windowsHide: true },
  );
  const ref = status === 0 ? stdout.trimEnd() : '';
  return /^refs\/remotes\/origin\/[A-Za-z0-9._/-]{1,240}$/u.test(ref) ? ref : null;
}

export async function readMain(repository: string, git: string) {
  const ref = mainOfOrigin(repository, git);
  const commit = ref === null ? null : await resolveCommit({ repository, git }, ref);
  if (ref === null || commit === null)
    return {
      branch: null,
      commit: null,
      file: {
        state: 'unknown',
        code: 'repository_unreadable',
        cause: 'Git has no record of the main branch of origin.',
        next: 'Run git remote set-head origin --auto.',
      } satisfies FileRead,
    };
  const file = await readFile(
    { kind: 'base', repository, commit, gitExecutable: git },
    'Bring the file to the main branch, then run git fetch.',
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
