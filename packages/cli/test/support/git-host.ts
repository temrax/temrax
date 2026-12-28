import { execFile } from 'node:child_process';
import fs, { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join, posix } from 'node:path';
import type { TestContext } from 'node:test';
import { run } from '../../src/cli.ts';
import type { GitPushInvocation, GitPushResult, GitPushRunner } from '../../src/git-push.ts';
import type { Host } from '../../src/host.ts';
import { projectText } from '../../../gate/test/support/world.ts';
import { VERIFIED_PROJECT } from './claim-7.ts';
import { BASE_FILES, DELIVERY, git } from './gate-world.ts';
import { adapter } from './queue-world.ts';
import { typedIn } from './typed-in.ts';
import { makeHost } from './world.ts';

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, text] of Object.entries(files)) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
}

export function inProcessAdapterHost(host: Host): Host {
  return {
    ...host,
    execution: (slot) => (basename(slot) === 'adapter' ? adapter : host.execution(slot)),
  };
}

export function typedWithoutGh(t: TestContext, folder: string): void {
  const original = fs.realpathSync;
  const ghCandidates =
    process.platform === 'win32'
      ? new Set(['C:\\Program Files\\GitHub CLI\\gh.exe'])
      : new Set([
          '/usr/bin/gh',
          '/usr/local/bin/gh',
          '/opt/homebrew/bin/gh',
          '/snap/bin/gh',
          posix.join('/home', 'linuxbrew', '.linuxbrew', 'bin', 'gh'),
          '/run/current-system/sw/bin/gh',
          '/nix/var/nix/profiles/default/bin/gh',
        ]);
  const isBlockedGh = (target: string) =>
    ghCandidates.has(target) ||
    (process.platform === 'win32' && /\\scoop\\apps\\gh\\current\\bin\\gh\.exe$/iu.test(target));
  fs.realpathSync = new Proxy(original, {
    apply(fn, self, args) {
      if (typeof args[0] === 'string' && isBlockedGh(args[0])) {
        const error = new Error(
          `ENOENT: no such file or directory, lstat '${args[0]}'`,
        ) as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
      return Reflect.apply(fn, self, args);
    },
  });
  syncBuiltinESMExports();
  t.mock.method(process, 'cwd', () => folder);
  t.after(() => {
    fs.realpathSync = original;
    syncBuiltinESMExports();
  });
}

export function runRealGit(
  gitBin: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<GitPushResult> {
  return new Promise((resolve) => {
    const child = execFile(
      gitBin,
      args,
      {
        cwd,
        env,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error && (typeof error.code !== 'number' || error.signal)) {
          resolve({ exit: null, stdout: stdout ?? '', stderr: stderr ?? '' });
          return;
        }
        resolve({
          exit: typeof error?.code === 'number' ? error.code : 0,
          stdout: stdout ?? '',
          stderr: stderr ?? '',
        });
      },
    );
    child.stdin?.on('error', () => undefined);
    child.stdin?.end();
  });
}

export async function gitHostSetup(
  t: TestContext,
  options: {
    readonly origin?: string;
    readonly branch?: string;
    readonly defaultBranch?: string;
    readonly testFile?: string;
    readonly extraConfig?: Record<string, unknown>;
    readonly requiredReviews?: readonly {
      readonly role: string;
      readonly paths: readonly string[];
    }[];
    readonly approvers?: readonly string[];
    readonly configVersion?: 6 | 8 | 9 | 10;
    readonly nativeAdapter?: true;
  } = {},
) {
  const originUrl = options.origin ?? 'https://gitlab.example/team/sub/app.git';
  const branch = options.branch ?? 'feature/add-login';
  const defaultBranch = options.defaultBranch ?? 'main';
  const hostWorld = makeHost(t);
  const host = options.nativeAdapter ? hostWorld.host : inProcessAdapterHost(hostWorld.host);
  const work = join(hostWorld.root, 'work');
  mkdirSync(work);
  git(work, ['init', '--quiet', '--initial-branch', 'main']);
  const commit = (message: string) => {
    git(work, ['add', '--all']);
    git(work, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', message]);
    return git(work, ['rev-parse', 'HEAD']);
  };
  writeFiles(work, {
    ...BASE_FILES,
    ...VERIFIED_PROJECT,
    'test/a.test.mjs':
      options.testFile ??
      [
        "import test from 'node:test';",
        "test('first passing case', () => {});",
        "test('second passing case', () => {});",
      ].join('\n') + '\n',
    'temrax.config.json': projectText({
      ...(options.configVersion === undefined ? {} : { version: options.configVersion }),
      required: options.requiredReviews ?? [],
      approvers: options.approvers ?? [],
      gateEffect: 'required',
      extra: {
        evidence: { verify: { effectLevel: 'required' } },
        ...(options.extraConfig ?? {}),
      },
    }),
  });
  const base = commit('Invented base');
  writeFiles(work, DELIVERY);
  const head = commit('Invented delivery');
  git(work, ['branch', '-m', branch]);
  git(work, ['remote', 'add', 'origin', originUrl]);
  typedIn(t, work);

  const world = {
    world: hostWorld,
    host,
    work,
    base,
    head,
    commitOn(parent: string, files: Readonly<Record<string, string>>, message: string) {
      git(work, ['checkout', '--quiet', '--detach', parent]);
      writeFiles(work, files);
      return commit(message);
    },
  };

  const invoke = async (overrideHost: Host) => {
    const exit = await run(['deliver'], overrideHost);
    return { exit, answer: JSON.parse(hostWorld.lines.at(-1)!) };
  };

  return { world, originUrl, branch, defaultBranch, invoke };
}

export function makeFakeRemote(state: {
  defaultBranch: string;
  targetTip: string;
  branchName: string;
  branchTip: string | null;
  pushOutcome?: (inv: GitPushInvocation) => GitPushResult;
  confirmOutcome?: (inv: GitPushInvocation) => GitPushResult;
  lsRemoteOutcome?: (inv: GitPushInvocation) => GitPushResult;
}) {
  const invocations: GitPushInvocation[] = [];
  const pushInvocations: GitPushInvocation[] = [];
  const confirmInvocations: GitPushInvocation[] = [];
  let sawAlternates = false;
  let sawRoomDir = '';

  const runner: GitPushRunner = {
    async run(invocation) {
      invocations.push(invocation);
      const cIndex = invocation.args.indexOf('-C');
      const roomDir = cIndex >= 0 ? invocation.args[cIndex + 1]! : invocation.cwd;
      sawRoomDir = roomDir;
      const altPath = join(roomDir, 'objects', 'info', 'alternates');
      if (existsSync(altPath) && readFileSync(altPath, 'utf8').trim() !== '') sawAlternates = true;

      const subcommand = invocation.args[cIndex + 2];
      if (subcommand === 'ls-remote') {
        if (invocation.args.includes('--symref') && invocation.args.at(-1) !== 'HEAD') {
          if (state.lsRemoteOutcome) return state.lsRemoteOutcome(invocation);
          const lines = [
            `ref: refs/heads/${state.defaultBranch}\tHEAD`,
            `${state.targetTip}\tHEAD`,
            ...(state.branchTip ? [`${state.branchTip}\trefs/heads/${state.branchName}`] : []),
          ];
          return { exit: 0, stdout: lines.join('\n') + '\n', stderr: '' };
        }
        confirmInvocations.push(invocation);
        if (state.confirmOutcome) return state.confirmOutcome(invocation);
        if (invocation.args.includes('--symref')) {
          const ref = 'refs/heads/' + state.defaultBranch;
          return {
            exit: 0,
            stdout:
              [
                'ref: ' + ref + '\tHEAD',
                state.targetTip + '\tHEAD',
                ...(invocation.args.includes(ref) ? [state.targetTip + '\t' + ref] : []),
              ].join('\n') + '\n',
            stderr: '',
          };
        }
        return {
          exit: 0,
          stdout: `${state.targetTip}\trefs/heads/${state.defaultBranch}\n`,
          stderr: '',
        };
      }
      if (subcommand === 'push') {
        pushInvocations.push(invocation);
        if (state.pushOutcome) return state.pushOutcome(invocation);
        const refspec = invocation.args.at(-1)!;
        const [newHead, targetRef] = refspec.split(':');
        const leaseArg = invocation.args.find((arg) => arg.startsWith('--force-with-lease='));
        const expectedBase = leaseArg?.split(':').at(-1);
        if (expectedBase !== state.targetTip) {
          return {
            exit: 1,
            stdout: `!\t${newHead}:${targetRef}\t[rejected] (stale info)\n`,
            stderr: 'error: failed to push some refs\n',
          };
        }
        state.targetTip = newHead!;
        return {
          exit: 0,
          stdout: ` \t${newHead}:${targetRef}\t${expectedBase.slice(0, 7)}..${newHead!.slice(0, 7)}\n`,
          stderr: '',
        };
      }
      throw new Error(`Unexpected git subcommand: ${String(subcommand)}`);
    },
  };

  return {
    runner,
    invocations,
    pushInvocations,
    confirmInvocations,
    sawAlternates: () => sawAlternates,
    sawRoomDir: () => sawRoomDir,
  };
}
