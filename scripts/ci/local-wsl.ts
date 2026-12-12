// Only the local preview starts WSL. Keep its repository and process environment separate
// from both the host checkout and the distribution user's home.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, sep, win32 } from 'node:path';
import type { RepositoryTree } from './select.ts';

const CONCURRENCY = 3;
const PART_MS = 10 * 60_000;
const SETUP_MS = 30_000;
const INSTALL_MS = 120_000;
const LINUX_PATH = '/usr/local/bin:/usr/bin:/bin';
const COMPILER_TESTS = new Set([
  'packages/bench/test/directions.test.ts',
  'packages/core/test/packed.test.ts',
  'packages/router/test/readme-example.test.ts',
  'packages/stack-node/test/checks.test.ts',
]);

export function wslDistribution(args: readonly string[]): string | undefined {
  if (!args.length) return undefined;
  const [option, name] = args;
  if (args.length !== 2 || option !== '--wsl' || !name || !/^[\w][\w.-]*$/u.test(name))
    throw new Error('usage: node scripts/ci/local-selection.ts [--wsl <distribution>]');
  return name;
}

/** A distribution without pnpm can run the pinned JavaScript CLI already cached by Corepack. */
export function cachedPnpm(tree: RepositoryTree, env: NodeJS.ProcessEnv): string {
  const { packageManager } = JSON.parse(tree.read('package.json')) as { packageManager?: unknown };
  const version =
    typeof packageManager === 'string' && /^pnpm@(\d+\.\d+\.\d+)$/u.exec(packageManager)?.[1];
  if (!version) throw new Error('expected an exact pnpm version');
  const cache = env.XDG_CACHE_HOME ?? env['LOCALAPPDATA'];
  const home = env.COREPACK_HOME ?? (cache && win32.join(cache, 'node', 'corepack'));
  return home ? win32.join(home, 'v1', 'pnpm', version, 'bin', 'pnpm.mjs') : '';
}

/** pnpm may omit an optional package. Resolve it from TypeScript's real location,
 * rejecting a copy inherited from a parent directory outside the scratch install. */
export function missingCompiler(root: string): string | undefined {
  const modules = realpathSync(join(root, 'node_modules'));
  const compiler = createRequire(realpathSync(join(modules, 'typescript', 'package.json')));
  const name = `@typescript/typescript-linux-${process.arch}`;
  let manifest: string;
  try {
    manifest = compiler.resolve(`${name}/package.json`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND') return name;
    throw error;
  }
  if (!manifest.startsWith(modules + sep) || !existsSync(join(dirname(manifest), 'lib', 'tsc')))
    return name;
  return undefined;
}

interface Launch {
  readonly distribution: string;
  readonly env: NodeJS.ProcessEnv;
}

function executable({ env }: Launch): string {
  if (!env.SystemRoot) throw new Error('the WSL option requires Windows');
  return win32.join(env.SystemRoot, 'System32', 'wsl.exe');
}

function wslArguments(distribution: string, folder?: string): string[] {
  return [
    '--distribution',
    distribution,
    '--cd',
    folder ? `${folder}/repo` : '/',
    '--exec',
    '/usr/bin/env',
    '-i',
    `PATH=${folder ? folder + '/bin:' : ''}${LINUX_PATH}`,
    ...(folder ? [`HOME=${folder}/home`, `TMPDIR=${folder}/tmp`, 'COREPACK_ENABLE_NETWORK=0'] : []),
  ];
}

function setup(launch: Launch, args: string[], input?: Buffer, timeout = SETUP_MS): string {
  return execFileSync(executable(launch), [...wslArguments(launch.distribution), ...args], {
    env: launch.env,
    input,
    stdio: 'pipe',
    encoding: 'utf8',
    windowsHide: true,
    timeout,
  }).trimEnd();
}

export interface WslTools {
  readonly gitleaks: boolean;
  readonly gh: boolean;
}

export function probeWslTools(distribution: string, env: NodeJS.ProcessEnv): WslTools {
  const answer = setup({ distribution, env }, [
    '/bin/sh',
    '-ec',
    `if command -v gitleaks >/dev/null; then printf 1; else printf 0; fi
     if test -x /usr/bin/gh; then printf 1; else printf 0; fi`,
  ]);
  if (!/^[01]{2}$/u.test(answer)) throw new Error('WSL tool probe failed');
  return { gitleaks: answer[0] === '1', gh: answer[1] === '1' };
}

// Only the fixed programs are shell text. Paths and the head are positional arguments.
const PREPARE = `
cd "$1"
mkdir home tmp bin
export HOME="$1/home" TMPDIR="$1/tmp" GIT_CONFIG_NOSYSTEM=1
git init -q --template= repo
cd repo
git unpack-objects -q
echo "$2" > .git/shallow
git checkout -q --detach "$2"
test "$(git rev-parse HEAD)" = "$2"
`;

// Keep the store and all generated links in Linux. Never bootstrap a package manager.
const INSTALL = `
cd "$1/repo"
export HOME="$1/home" TMPDIR="$1/tmp" GIT_CONFIG_NOSYSTEM=1 CI=true COREPACK_ENABLE_NETWORK=0
if ! command -v pnpm >/dev/null; then
  if ! test -n "$2" || ! cli=$(wslpath -u "$2") || ! test -f "$cli" || ! test -x "$cli"; then
    echo 'WSL needs pnpm on PATH or in the Windows Corepack cache' >&2
    exit 1
  fi
  ln -s "$cli" "$1/bin/pnpm"
  export PATH="$1/bin:$PATH"
fi
pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile --pm-on-fail=error >&2

node --input-type=module -e '
  import { missingCompiler } from "./scripts/ci/local-wsl.ts";
  console.log(missingCompiler(process.cwd()) ?? "present");
'
`;

export function wslTestArguments(
  distribution: string,
  folder: string,
  file: string,
  remaining: number,
): string[] {
  // Limit the Linux process group itself, even if the Windows client stops responding.
  return [
    ...wslArguments(distribution, folder),
    'timeout',
    '--kill-after=5',
    `${remaining / 1000}s`,
    'node',
    '--test',
    '--test-isolation=none',
    file,
  ];
}

function runFile(
  launch: Launch,
  folder: string,
  file: string,
  remaining: number,
): Promise<boolean> {
  const args = wslTestArguments(launch.distribution, folder, file, remaining);
  return new Promise((resolve) => {
    execFile(
      executable(launch),
      args,
      {
        env: launch.env,
        windowsHide: true,
        timeout: remaining + SETUP_MS,
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error)
          console.error(
            `WSL ${file}: ${error.signal ?? error.code ?? error.message}`,
            stdout,
            stderr,
          );
        resolve(!error);
      },
    ).stdin?.end();
  });
}

export async function runWslFiles(
  files: readonly string[],
  run: (file: string, remaining: number) => Promise<boolean>,
  line: (message: string) => void,
  options: { now?: () => number; deadline?: number; missing?: string } = {},
) {
  const { now = () => performance.now(), deadline = now() + PART_MS, missing } = options;
  const pending = files.values();
  let started = 0;
  let failed = 0;
  let left = 0;
  async function worker() {
    for (const file of pending) {
      if (missing && COMPILER_TESTS.has(file)) {
        line(`left to CI: ${file} (needs ${missing})`);
        left++;
        continue;
      }
      const start = now();
      const remaining = Math.ceil(deadline - start);
      if (remaining > 0) started++;
      const passed = remaining > 0 && (await run(file, remaining));
      if (!passed) failed++;
      const time = remaining > 0 ? `${((now() - start) / 1000).toFixed(2)} s` : 'part timed out';
      line(`${passed ? 'passed' : 'failed'} in WSL: ${file} (${time})`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return { run: started, failed, left };
}

export async function runWsl(
  input: Launch & {
    readonly head: string;
    readonly pack: Buffer;
    readonly pnpm: string;
    readonly files: readonly string[];
  },
) {
  const deadline = performance.now() + PART_MS;
  const folder = setup(input, ['mktemp', '-d', '/tmp/local-selection-XXXXXXXXXX']);
  if (!/^\/tmp\/local-selection-[a-zA-Z0-9]{10}$/u.test(folder))
    throw new Error('unexpected WSL scratch path');
  try {
    setup(input, ['/bin/sh', '-ec', PREPARE, 'prepare', folder, input.head], input.pack);
    const start = performance.now();
    const probe = setup(
      input,
      [
        'timeout',
        '--kill-after=5',
        `${INSTALL_MS / 1000}s`,
        '/bin/sh',
        '-ec',
        INSTALL,
        'install',
        folder,
        input.pnpm,
      ],
      undefined,
      INSTALL_MS + SETUP_MS,
    );
    const missing = probe === 'present' ? undefined : probe;
    if (missing !== undefined && !/^@typescript\/typescript-linux-\w+$/u.test(missing))
      throw new Error('unexpected WSL compiler probe result');
    console.log(`WSL frozen install: ${((performance.now() - start) / 1000).toFixed(2)} s`);
    return await runWslFiles(
      input.files,
      (file, time) => runFile(input, folder, file, time),
      console.log,
      { deadline, missing },
    );
  } finally {
    setup(input, ['rm', '-r', '--', folder]);
  }
}
