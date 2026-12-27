import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { TestContext } from 'node:test';
import type { Execution } from '@temrax/supervisor/execution';
import { run } from '../../src/cli.ts';
import { commandProfile } from '../../src/commands/profile.ts';
import { EXIT } from '../../src/outcome.ts';
import { checkedBase } from '../../src/verify-plan.ts';
import { git } from './gate-world.ts';
import { adapter } from './queue-world.ts';
import { configuration, makeRepository } from './test-command.ts';
import { gitPath, makeHost, makeWorld } from './world.ts';

// Shared fixtures for plan-rows-542*.test.ts (no test registrations).

export function pythonFixture(repository: string, home: string, folder: string, builtIn = true) {
  const windows = process.platform === 'win32';
  const root = join(repository, folder);
  const bin = join(root, windows ? 'Scripts' : 'bin');
  mkdirSync(bin, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(root, 'pyvenv.cfg'), `home = ${home}\n`);
  const program = join(bin, windows ? 'python.exe' : 'python');
  const listing = 'tests/test_number.py::test_rounding\n\n1 test collected in 0.01s\n';
  const xml =
    '<testsuites><testsuite name="pytest" errors="0" failures="0" skipped="0" tests="1"><testcase classname="tests.test_number" name="test_rounding" time="0.01"/></testsuite></testsuites>';
  writeFileSync(
    program,
    [
      '#!/bin/sh',
      'set -eu',
      'test "$1" = -B',
      ...(builtIn
        ? [
            'test "$PYTHONDONTWRITEBYTECODE" = 1',
            'for arg in "$@"; do case "$arg" in cache_dir=*) echo "$arg" >> "$0.cache" ;; esac; done',
          ]
        : []),
      'for arg in "$@"; do',
      ' case "$arg" in',
      ` --collect-only) printf '%s' '${listing}'; exit 0 ;;`,
      ' --junitxml=*) out="${arg#--junitxml=}"; mkdir -p "$(dirname "$out")"',
      '   echo run >> "$0.log"',
      `   if test -f "$0.log.failure"; then printf '%s' '${xml.replace('failures="0"', 'failures="1"').replace('/>', '><failure message="red"/></testcase>')}' > "$out"; exit 1; fi`,
      `   printf '%s' '${xml}' > "$out"; exit 0 ;;`,
      ' esac',
      'done',
      'exit 1',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const list: Execution = async ({ executable, args, env }) => {
    assert.equal(executable, program);
    assert.equal(env['PYTHONDONTWRITEBYTECODE'], '1');
    assert.ok(args.includes('--collect-only'));
    return {
      started: true,
      confirmedEnd: true,
      aborted: false,
      expired: false,
      code: 0,
      stdout: listing,
      stderr: '',
    };
  };
  return {
    execution: (slot: string) => (basename(slot) === 'adapter' ? adapter : list),
    log: program + '.log',
  };
}

export const tool = {
  name: 'run',
  tool: 'tool',
  args: ['--out={reports}/r.xml'],
  reports: [{ files: '{reports}/r.xml' }],
  format: 'junit-xml',
};

export const numbered = (n: number, prefix: string, suffix: string) =>
  Array.from({ length: n }, (_, i) => prefix + i + suffix);

export const nodeFiles = {
  'package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
  'test/sum.test.js': '',
};
export const pyFiles = {
  'pyproject.toml': '[project]\nname="demo"\n',
  'tests/test_sum.py': 'def test_sum(): pass\n',
};

export const bytes = (data: unknown) => Buffer.from(JSON.stringify(data));

export function setupCase(t: TestContext, files: Record<string, string>) {
  const w = makeWorld(t, { config: null, candidateFiles: files });
  const shown: string[] = [];
  const terminal = () => ({
    show: (line: string) => void shown.push(line),
    ask: async () => assert.fail('unexpected prompt'),
  });
  const path = join(w.repository, 'temrax.config.json');
  return {
    ...w,
    config: () => readFileSync(path, 'utf8'),
    shown,
    async start(...args: string[]) {
      const before = w.listing(w.repository);
      shown.length = 0;
      const exit = await run(['init', '--repository', w.repository, ...args], {
        ...w.host,
        terminal,
        execution: () => assert.fail('setup executed a program'),
      });
      const answer = JSON.parse(w.lines.at(-1)!);
      if (exit === EXIT.refused) assert.deepEqual(w.listing(w.repository), before);
      else assert.equal(exit, EXIT.passed, w.lines.at(-1));
      return answer;
    },
  };
}

export async function commandPython(
  t: TestContext,
  tools: string[],
  files: Record<string, string> = {},
  cwd = '.',
) {
  const commands = tools.map((program, index) => ({
    ...tool,
    tool: program,
    name: 'case' + index,
    cwd,
    args: ['-m', 'pytest', '--junitxml={reports}/r.xml'],
  }));
  const config = {
    schemaVersion: 10,
    evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'command', commands } },
    mergeGovernance: { gate: { effectLevel: 'required' } },
  };
  const { host, root } = makeHost(t);
  const repository = makeRepository(root, {
    'temrax.config.json': JSON.stringify(config),
    '.gitignore': '.venv/\nruntime/\n',
    'service/test_sum.py': 'def test_sum(): pass\n',
    ...files,
  });
  const candidate = { repository, git: gitPath() };
  const base = git(repository, ['rev-parse', 'HEAD']).trim();
  const configuration = await checkedBase(candidate, base);
  const home = join(root, 'external');
  const bin = join(home, process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(bin, { recursive: true });
  for (const name of ['python', 'python3'])
    writeFileSync(join(bin, process.platform === 'win32' ? name + '.exe' : name), 'fixture', {
      mode: 0o755,
    });
  const select = (environment: Record<string, string> = {}, checkout = repository) =>
    commandProfile({
      host: { ...host, environment: { PATH: bin, ...environment } },
      candidate: { ...candidate, repository: checkout },
      base,
      configuration,
      tools: new Map(),
      state: join(root, 'state'),
    });
  return { root, repository, home, bin, select };
}

export const posixOnly = { skip: process.platform === 'win32' ? 'POSIX Python stand-in' : false };
