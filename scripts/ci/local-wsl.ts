// Only the local preview starts WSL. Keep its repository and process environment separate
// from both the host checkout and the distribution user's home.
import { execFile, execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, sep, win32 } from 'node:path';
import type { RepositoryTree } from './select.ts';

const CONCURRENCY = 3;
const PART_MS = 10 * 60_000;
const SETUP_MS = 30_000;
const LINUX_PATH = 'PATH=/usr/local/bin:/usr/bin:/bin';
export const COMPILER_TESTS: ReadonlySet<string> = new Set([
  'packages/bench/test/directions.test.ts',
  'packages/core/test/packed.test.ts',
  'packages/router/test/readme-example.test.ts',
  'packages/stack-node/test/checks.test.ts',
]);

/** Resolve the optional package from the compiler's location. A workspace-only
 * checkout lacks even the wrapper, and a package above the checkout does not count. */
export function missingCompiler(root: string): string | undefined {
  const name = `@typescript/typescript-linux-${process.arch}`;
  const modules = join(realpathSync(root), 'node_modules');
  const wrapper = join(modules, 'typescript', 'package.json');
  if (!statSync(wrapper, { throwIfNoEntry: false })?.isFile()) return name;
  const compiler = createRequire(realpathSync(wrapper));
  let manifest: string;
  try {
    manifest = compiler.resolve(`${name}/package.json`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND') return name;
    throw error;
  }
  if (!manifest.startsWith(modules + sep)) return name;
  const binary = join(dirname(manifest), 'lib', 'tsc');
  return statSync(binary, { throwIfNoEntry: false })?.isFile() ? undefined : name;
}

export function readCompilerProbe(answer: string): string | undefined {
  if (answer === 'present') return undefined;
  if (/^@typescript\/typescript-linux-\w+$/u.test(answer)) return answer;
  throw new Error('unexpected WSL compiler probe result');
}

export function wslDistribution(args: readonly string[]): string | undefined {
  if (!args.length) return undefined;
  const [option, name] = args;
  if (args.length !== 2 || option !== '--wsl' || !name || !/^[\w][\w.-]*$/u.test(name))
    throw new Error('usage: node scripts/ci/local-selection.ts [--wsl <distribution>]');
  return name;
}

/** The frozen install links each member's direct dependencies to other workspace members.
 * Check the targets and send only relative names. No host module or absolute link crosses. */
export function installedLinks(
  tree: RepositoryTree,
  resolve: (link: string) => string = realpathSync,
) {
  const links: string[] = [];
  const files = new Set(tree.files);
  for (const file of files) {
    const folder = /^(packages\/[\w-]+)\/package\.json$/u.exec(file)?.[1];
    if (!folder) continue;
    const manifest = JSON.parse(tree.read(file)) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    for (const [name, version] of Object.entries({
      ...manifest.dependencies,
      ...manifest.devDependencies,
    })) {
      const member = /^@temrax\/([\w-]+)$/u.exec(name)?.[1];
      const target = `packages/${member}`;
      const link = `${folder}/node_modules/${name}`;
      if (!member || !version.startsWith('workspace:') || !files.has(`${target}/package.json`))
        throw new Error(`expected a workspace dependency: ${name} in ${file}`);
      if (relative(target, resolve(link)) !== '')
        throw new Error(`unexpected workspace link: ${link}`);
      links.push(link);
    }
  }
  return links;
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
    LINUX_PATH,
    ...(folder ? ['HOME=/dev/null', `TMPDIR=${folder}/tmp`] : []),
  ];
}

function setup(launch: Launch, args: string[], input?: Buffer): string {
  return execFileSync(executable(launch), [...wslArguments(launch.distribution), ...args], {
    env: launch.env,
    input,
    encoding: 'utf8',
    windowsHide: true,
    timeout: SETUP_MS,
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

// Only the fixed program is shell text. The folder, head and validated links are arguments.
const PREPARE = `
cd "$1"
mkdir tmp
export HOME=/dev/null TMPDIR="$1/tmp" GIT_CONFIG_NOSYSTEM=1
git init -q --template= repo
cd repo
git unpack-objects -q
echo "$2" > .git/shallow
git checkout -q --detach "$2"
test "$(git rev-parse HEAD)" = "$2"
shift 2
for link do
  mkdir -p "\${link%/*}"
  ln -s "../../../\${link##*/}" "$link"
done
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
    readonly links: readonly string[];
    readonly files: readonly string[];
  },
) {
  const deadline = performance.now() + PART_MS;
  const folder = setup(input, ['mktemp', '-d', '/tmp/local-selection-XXXXXXXXXX']);
  if (!/^\/tmp\/local-selection-[a-zA-Z0-9]{10}$/u.test(folder))
    throw new Error('unexpected WSL scratch path');
  try {
    const probe = setup(
      input,
      ['/bin/sh', '-ec', PREPARE, 'prepare', folder, input.head, ...input.links],
      input.pack,
    );
    return await runWslFiles(
      input.files,
      (file, time) => runFile(input, folder, file, time),
      console.log,
      { deadline, missing: readCompilerProbe(probe) },
    );
  } finally {
    setup(input, ['rm', '-r', '--', folder]);
  }
}
