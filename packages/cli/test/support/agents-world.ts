// The projects of the `temrax agents` tests: the file the manual shows, a computer that lacks nothing,
// and a clone whose main branch is not called main.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import type { EffectiveConfig } from '@temrax/core/config';
import { assignReview } from '@temrax/review';
import { candidate, inputOf } from '../../../review/test/support/world.ts';
import { run } from '../../src/cli.ts';
import { jobProfiles } from '../../src/review.ts';
import type { Computer } from '../../src/agents/computer.ts';
import type { Pairing } from '../../src/agents/matrix.ts';
import { gitPath, makeHost } from './world.ts';

const manual = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
/** The file the manual shows: Claude Code writes and Codex reviews. */
export const example = () =>
  JSON.parse(/## Turn on review[\s\S]*?\n```json\r?\n([\s\S]*?)```/u.exec(manual)![1]!);

export const READY: Computer = {
  clients: { claude: true, codex: true, agy: true },
  subscriptions: ['anthropic', 'google', 'openai'],
  ci: false,
  keys: { TEMRAX_OPENAI_API_KEY: 'set' },
  checked: { 'gpt-6.1-sol:xhigh': 1 },
};

/** The reviewer, the fallback and the refusal `review run` has for this author, from its own rules. */
export function chosenBy(
  config: EffectiveConfig,
  role: string,
  { family, model }: Pairing['author'],
) {
  // Without a name it is any other model of the family.
  const author = { kind: 'author', family, model: model ?? 'example-model' } as const;
  const answer = assignReview(inputOf({ role, authors: { candidate, entries: [author] } }), config);
  const chosen = answer.status === 'assigned' ? jobProfiles(answer.eligible, null) : [];
  return [chosen[0]?.id, chosen[1]?.id, answer.status === 'blocked' ? answer.reason.code : null];
}

/** Runs a printed command in a shell of this system, as somebody who copies it does. */
export function runPrinted(folder: string, line: string, shell: 'usual' | 'cmd' = 'usual') {
  const [program, ...args] =
    process.platform !== 'win32'
      ? ['/bin/sh', '-c', line]
      : shell === 'cmd'
        ? ['cmd.exe', '/d', '/s', '/c', `"${line}"`]
        : [
            'powershell.exe',
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `${line}; exit $LASTEXITCODE`,
          ];
  const { PATH, Path, ...others } = process.env;
  const { status, stderr } = spawnSync(program!, args, {
    cwd: folder,
    env: { ...others, PATH: [dirname(gitPath()), PATH ?? Path].join(delimiter) },
    encoding: 'utf8',
    windowsHide: true,
    windowsVerbatimArguments: program === 'cmd.exe',
  });
  if (status !== 0) throw new Error(`${program}: ${line}\n${stderr}`);
}

/** What `temrax init` writes for a project of Node.js. */
export const verifyOnly = {
  schemaVersion: 7,
  operation: { mode: 'single-user' },
  evidence: { verify: { effectLevel: 'required' } },
  mergeGovernance: { gate: { effectLevel: 'required' } },
};

/** A clone whose main branch is `trunk`, with the given file on it. */
export function makeProject(t: TestContext, file: object) {
  const world = makeHost(t, ['openai']);
  const origin = join(world.root, 'origin.git');
  const folder = join(world.root, 'project');
  const git = (...args: string[]) =>
    execFileSync(
      gitPath(),
      ['-c', 'user.name=Example', '-c', 'user.email=e@example.invalid', ...args],
      {
        stdio: 'pipe',
      },
    );
  git('init', '--quiet', '--initial-branch', 'trunk', folder);
  const write = (value: object) =>
    writeFileSync(join(folder, 'temrax.config.json'), JSON.stringify(value, null, 2) + '\n');
  write(file);
  git('-C', folder, 'add', '--all');
  git('-C', folder, 'commit', '--quiet', '--message', 'start');
  git('clone', '--quiet', '--bare', folder, origin);
  git('-C', folder, 'remote', 'add', 'origin', origin);
  git('-C', folder, 'fetch', '--quiet');
  // Newer versions of Git record the main branch on the first fetch, older ones on request.
  const recordMain = (option: '--auto' | '--delete') =>
    git('-C', folder, 'remote', 'set-head', 'origin', option);
  recordMain('--auto');
  const show = async (environment: Record<string, string> = {}, ...options: string[]) => {
    const host = { ...world.host, environment: { ...world.host.environment, ...environment } };
    const exit = await run(['agents', '--repository', folder, ...options], host);
    return { exit, text: world.lines.at(-1)! };
  };
  const runCommand = async (...argv: string[]) => {
    const exit = await run(argv, world.host);
    return { exit, text: world.lines.at(-1)! };
  };
  return { ...world, folder, write, recordMain, show, run: runCommand };
}
