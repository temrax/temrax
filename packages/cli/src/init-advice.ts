import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { untrustedConfigurationKeys } from '@temrax/verify';
import type { Host } from './host.ts';
import { parseOptions } from './options.ts';
import { CliRefusal } from './outcome.ts';
import type { PresetCommand } from './presets/types.ts';
import { gitExecutable } from './settings.ts';

export const TECHNOLOGY_HINTS: Readonly<Record<string, string>> = {
  Go: 'Name the test command, for example: temrax init --test-command "go test -json -count=1 ./..." --test-format go-json --test-reports stdout.',
  '.NET':
    'Name the test command, for example: temrax init --test-command "dotnet test --no-restore --results-directory {reports} --logger trx" --test-format trx --test-reports "{reports}/**/*.trx".',
  'Java or Kotlin':
    'Name the test command, for example: temrax init --test-command "mvn --batch-mode verify" --test-reports "**/target/surefire-reports/TEST-*.xml".',
  Rust: 'Name the test command, for example: temrax init --test-command "cargo nextest run --frozen --profile ci --no-tests fail" --test-reports "target/nextest/ci/junit.xml".',
  JavaScript:
    'Name the test command, for example: temrax init --test-command "npx --no-install jest --ci --json --outputFile={reports}/jest.json" --test-format jest-json --test-reports "{reports}/jest.json".',
  Python:
    'Name the test command, for example: temrax init --test-command "pytest -p no:cacheprovider --junitxml={reports}/pytest.xml" --test-reports "{reports}/pytest.xml".',
  PHP: 'Name the test command, for example: temrax init --test-command "php vendor/bin/phpunit --do-not-cache-result --log-junit {reports}/phpunit.xml" --test-reports "{reports}/phpunit.xml".',
  Ruby: 'Name the test command, for example: temrax init --test-command "bundle exec rspec --format json --out {reports}/rspec.json" --test-format rspec-json --test-reports "{reports}/rspec.json".',
  'C or C++':
    'Name the test command, for example: temrax init --test-command "ctest --output-junit {reports}/ctest.xml" --test-reports "{reports}/ctest.xml".',
  Scala:
    'Name the test command, for example: temrax init --test-command "sbt test" --test-reports "**/target/test-reports/TEST-*.xml".',
  Swift:
    'Name the test command, for example: temrax init --test-command "swift test --parallel --xunit-output {reports}/swift.xml" --test-reports "{reports}/swift*.xml".',
  Elixir:
    'Name the test command, for example: temrax init --test-command "mix test" --test-reports "_build/test/**/test-junit-report.xml" --test-environment MIX_HOME --test-environment HEX_HOME.',
  'Dart or Flutter':
    'Name the test command, for example: temrax init --test-command "dart run tool/test_junit.dart {reports}/junit.xml" --test-reports "{reports}/junit.xml" --test-environment PUB_CACHE --test-environment DART_SDK.',
};

export const GENERAL_COMMAND_HINT =
  'Name the test command with --test-command and --test-reports, for example: temrax init --test-command "<command>" --test-reports "<path/to/junit.xml>".';

export const unknownProject = () =>
  new CliRefusal('stack_unknown', `Temrax recognizes no project here. ${GENERAL_COMMAND_HINT}`);

export const lowercaseFirst = (text: string) =>
  text.length > 0 ? text[0]!.toLowerCase() + text.slice(1) : text;

export function hintForTechnology(title: string, sample?: PresetCommand): string {
  const knownHint = TECHNOLOGY_HINTS[title];
  if (knownHint) return knownHint;
  if (sample) {
    const line = [sample.tool, ...(sample.args ?? [])].join(' ');
    const reports =
      sample.reports === 'stdout' ? 'stdout' : (sample.reports[0]?.files ?? '{reports}/tests.xml');
    const format = sample.format === 'junit-xml' ? '' : ` --test-format ${sample.format}`;
    return `Name the test command, for example: temrax init --test-command ${JSON.stringify(line)}${format} --test-reports ${JSON.stringify(reports)}.`;
  }
  return GENERAL_COMMAND_HINT;
}

/** Runs Git read-only with `core.fsmonitor=false` so repository hooks/monitors never run. */
export function runGit(host: Host, root: string, args: readonly string[]): string | null {
  try {
    const git = gitExecutable(host, parseOptions([], {}));
    return execFileSync(git, ['-C', root, '-c', 'core.fsmonitor=false', ...args], {
      env: { ...host.environment, GIT_TERMINAL_PROMPT: '0' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
  } catch {
    return null;
  }
}

export const SUBFOLDER_ADVICE =
  'Run "temrax init" from the root folder of your Git repository, not a subfolder.';

/** Whether `root` lies below the top folder of a Git repository. */
export function isBelowRepositoryRoot(host: Host, root: string): boolean {
  const prefix = runGit(host, root, ['rev-parse', '--show-prefix']);
  return prefix !== null && prefix.trim() !== '';
}

// The part between section and name can be an address, and an address can hold a password.
const withoutSubsection = (key: string) => {
  const parts = key.split('.');
  return parts.length > 2 ? `${parts[0]}.*.${parts.at(-1)}` : key;
};

/**
 * What to do about settings of the clone that Temrax refuses, or `null` when it holds none. Temrax
 * never reads the user's own configuration, so a setting can move there.
 */
export async function cloneSettingsAdvice(host: Host, root: string): Promise<string | null> {
  const git = gitExecutable(host, parseOptions([], {}));
  const keys = await untrustedConfigurationKeys({ repository: root, git }).catch(() => []);
  if (keys.length === 0) return null;
  const names = [...new Set(keys.map(withoutSubsection))].join(', ');
  return `The Git configuration of this clone holds settings that Temrax does not accept there: ${names}. Move each one to your own configuration with "git config --global <name> <value>" and take it out of the clone with "git config --local --unset-all <name>", then run "temrax init" again.`;
}

export function diagnoseCheckoutRefusal(host: Host, root: string, fallback: string): string {
  const top = runGit(host, root, ['rev-parse', '--show-toplevel']);
  if (top === null)
    return 'This folder is not a Git repository. Clone your GitHub repository first (or run "git init" and add a GitHub "origin" remote), then run "temrax init" in its root folder.';
  try {
    if (realpathSync.native(top.trim()) !== realpathSync.native(root))
      return SUBFOLDER_ADVICE;
  } catch {
    /* Fall through to remote check. */
  }
  const remote = runGit(host, root, ['remote', 'get-url', 'origin']);
  if (remote === null || remote.trim() === '')
    return 'This repository has no "origin" remote. Connect it to GitHub with "git remote add origin https://github.com/<owner>/<repo>.git" and push "main", then run "temrax init".';
  // Never echo the remote URL itself in case it contains credentials.
  if (
    !/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)/iu.test(remote.trim())
  )
    return 'The "origin" remote is not a GitHub repository. Temrax works with GitHub repositories on github.com.';
  if (runGit(host, root, ['symbolic-ref', '--short', 'HEAD']) === null)
    return 'This checkout is on a detached HEAD, not a branch. Run "git switch main" and "git pull --ff-only", then run "temrax init" again.';
  return fallback;
}

export function baseBranchMessage(branch: string): string {
  return branch !== 'main'
    ? `You are on branch "${branch}", not the default branch "main". Run "git switch main" and "git pull --ff-only", then run "temrax init" again.`
    : 'Branch "main" does not match the current main branch on GitHub. Run "git fetch origin" and "git pull --ff-only", then run "temrax init" again.';
}

export interface UncommittedState {
  readonly files: ReadonlySet<string>;
  readonly dirs: ReadonlySet<string>;
}

export function uncommittedPaths(host: Host, root: string): UncommittedState | null {
  if (!lstatSync(join(root, '.git'), { throwIfNoEntry: false })) return null;
  const output = runGit(host, root, ['status', '--porcelain=v1', '-z']);
  if (output === null) return null;
  const norm = (path: string) => (host.platform === 'win32' ? path.toLowerCase() : path);
  const files = new Set<string>();
  const dirs = new Set<string>();
  const parts = output.split('\0');
  for (let index = 0; index < parts.length; index += 1) {
    const entry = parts[index]!;
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    if (path.endsWith('/')) dirs.add(norm(path));
    else files.add(norm(path));
    if (status.includes('R') || status.includes('C')) {
      const origin = parts[index + 1];
      if (origin) files.add(norm(origin));
      index += 1;
    }
  }
  return { files, dirs };
}
