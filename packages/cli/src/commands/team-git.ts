import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dropLive } from '@temrax/core';
import {
  gitEnvironment,
  gitSettings,
  isAncestor,
  mergeBase,
  resolveCommit,
  untrustedConfigurationKeys,
  type GitRepository,
} from '@temrax/verify';
import { TeamBlocked, teamCommitId, workflowFile, type TeamEvent } from '@temrax/vcs-github';

const main = 'refs/remotes/origin/main';
function git(repo: GitRepository, args: string[], extra?: NodeJS.ProcessEnv) {
  const env = gitEnvironment();
  for (const name of Object.keys(env)) if (name.toUpperCase() === 'GITHUB_TOKEN') delete env[name];
  return execFileSync(repo.git, [...gitSettings, ...args], {
    cwd: repo.repository,
    env: { ...env, ...extra },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  }).trim();
}

/** The only network operation. The private header lives for this invocation, never in the URL or checkout. */
export function fetchTeam(
  repo: GitRepository,
  event: TeamEvent,
  server: string | undefined,
  token: string | undefined,
  invoke = git,
) {
  if (readdirSync(repo.repository).length) throw new TeamBlocked('work_folder_not_empty');
  if (server && server !== 'https://github.com' && /^https:\/\/[a-z0-9.-]+$/iu.test(server))
    throw new TeamBlocked('team_check_host');
  if (server !== 'https://github.com' || !token || /[\r\n]/u.test(token))
    throw new TeamBlocked('fetch_failed');
  try {
    invoke(repo, ['init', '--quiet', '--initial-branch=main']);
    const auth = Buffer.from('x-access-token:' + token).toString('base64');
    invoke(
      repo,
      [
        '--config-env=http.extraHeader=TEMRAX_FETCH_HEADER',
        '-c',
        'protocol.https.allow=always',
        '-c',
        'http.followRedirects=false',
        'fetch',
        '--no-tags',
        '--no-recurse-submodules',
        '--no-write-fetch-head',
        server + '/' + event.repository + '.git',
        event.commit,
        'refs/heads/main:' + main,
      ],
      { GIT_ALLOW_PROTOCOL: 'https', TEMRAX_FETCH_HEADER: 'AUTHORIZATION: basic ' + auth },
    );
    invoke(repo, ['remote', 'add', 'origin', server + '/' + event.repository + '.git']);
    invoke(repo, ['checkout', '--quiet', '--detach', event.commit]);
  } catch {
    throw new TeamBlocked('fetch_failed');
  } finally {
    dropLive();
  }
}

/** A group may stand on earlier, single-parent groups above main. */
export async function teamBase(repo: GitRepository, event: TeamEvent) {
  if (
    (await untrustedConfigurationKeys(repo)).length ||
    (await resolveCommit(repo, 'HEAD')) !== event.commit
  )
    throw new TeamBlocked('state_mismatch');
  if (event.manual) return event.commit;
  const [, base, second, ...more] = git(repo, ['rev-list', '--parents', '-1', event.commit]).split(
    ' ',
  );
  if (!base || more.length || second !== event.head) throw new TeamBlocked('state_parents');
  const tip = await resolveCommit(repo, main);
  if (!tip) throw new TeamBlocked('base_not_on_main');
  let groupRoot = base;
  if (!(await isAncestor(repo, base, tip))) {
    const fork = await mergeBase(repo, base, tip);
    if (
      !fork ||
      event.event !== 'merge_group' ||
      git(repo, ['rev-list', '--min-parents=2', '-1', fork + '..' + base])
    )
      throw new TeamBlocked('base_not_on_main');
    groupRoot = fork;
  }
  // A stack can advertise its main fork or the preceding group. Only its
  // immediate parent supplies the rules, even when main moved after the event.
  if (event.event === 'merge_group' && event.groupBase !== base && event.groupBase !== groupRoot)
    throw new TeamBlocked('state_parents');
  return base;
}

export async function checkWorkflow(repo: GitRepository, event: TeamEvent, base: string) {
  const source = event.workflow;
  if (
    !event.mainSource ||
    !teamCommitId.test(source) ||
    !(await resolveCommit(repo, source)) ||
    !(await isAncestor(repo, source, main))
  )
    throw new TeamBlocked('source_not_main');
  // A rerun or stacked group can have an older parent than the fetched main.
  // Inspect both histories even if a later commit restores the file.
  const edited = (range: string) =>
    git(repo, ['rev-list', '--full-history', '-1', range, '--', workflowFile]);
  if ((source !== base && edited(source + '...' + base)) || edited(source + '..' + main))
    throw new TeamBlocked('workflow_changed_ahead');
}
