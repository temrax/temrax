// Shared fixtures of the verify slot state folder tests (verify-state-dir.test.ts,
// verify-state-dir-twins.test.ts, verify-state-dir-base.test.ts and
// verify-state-dir-wait.test.ts): the invented project, its
// contract head, the configuration around `evidence.verify.stateDir`, and the world that plans,
// runs and asks `temrax doctor`. The tests are registered in those files and never here: Node's
// JUnit reporter names the file that registers a case as its file, and that mapping feeds execution
// evidence (test/support-modules.test.mjs).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { run } from '../../src/cli.ts';
import type { Check, DoctorReport } from '../../src/doctor.ts';
import { EXIT } from '../../src/outcome.ts';
import { placesOf } from '../../src/places.ts';
import { gitPath, makeWorld, type World } from './world.ts';

const passing = "import test from 'node:test';\ntest('adds', () => {});\n";
const PROJECT = {
  'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
  'test/a.test.mjs': passing,
  '.gitignore': '.temrax/\n',
};
const CONTRACT = {
  schemaVersion: 1,
  kind: 'contract-head',
  package: 'EXAMPLE.1',
  scope: 'repository',
  risks: [],
  criteria: [],
  protective: false,
};
export const APPROVE = ['--approver-profile', 'example-architect', '--evidence', 'package.json:1'];
// One load slot in the shared folder, as the pinned-review starter holds it. The deadline is far
// beyond any case: a contender that must wait waits until the holder lets go.
export const SHARED = { load: 1, acquisitionDeadlineMs: 600000, stateDir: 'example-reviews' };
export const config = (verify?: Record<string, unknown>) => ({
  schemaVersion: 4,
  execution: { slots: SHARED },
  ...(verify === undefined ? {} : { evidence: { verify } }),
});

export interface StateWorld extends World {
  readonly state: string;
  /** Commits `temrax.config.json` alone on top of the candidate, which becomes the base. */
  rulesOnlyCandidate(config: unknown): void;
  /** Every entry below `<state>/execution`: slot state folders and the job roots beside them. */
  executionEntries(): string[];
  line(): Record<string, any>;
  verify(operation: string, ...extra: string[]): Promise<number>;
  doctor(): Promise<Check>;
  execution(): string[];
}

export function stateWorld(t: TestContext, baseConfig: unknown, step = passing): StateWorld {
  const world = makeWorld(t, {
    config: baseConfig,
    candidateFiles: { ...PROJECT, 'test/a.test.mjs': step },
  });
  const contract = world.file('contract.json', JSON.stringify(CONTRACT));
  const state = placesOf(world.home).state;
  const line = () => JSON.parse(world.lines.at(-1)!);
  let base = world.base;
  const git = (...args: string[]) =>
    execFileSync(gitPath(), ['-C', world.repository, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      },
    }).trim();
  return {
    ...world,
    state,
    line,
    rulesOnlyCandidate(next) {
      base = git('rev-parse', 'HEAD');
      writeFileSync(join(world.repository, 'temrax.config.json'), JSON.stringify(next, null, 2));
      git('add', 'temrax.config.json');
      git(
        '-c',
        'user.name=Example Author',
        '-c',
        'user.email=author@example.invalid',
        'commit',
        '--quiet',
        '--message',
        'invented rules change',
      );
    },
    executionEntries: () => {
      const folder = join(state, 'execution');
      return existsSync(folder) ? readdirSync(folder).sort() : [];
    },
    verify: (operation, ...extra) =>
      run(
        [
          'verify',
          operation,
          '--repository',
          world.repository,
          '--base',
          base,
          '--contract',
          contract,
          '--git',
          gitPath(),
          ...extra,
        ],
        world.host,
      ),
    async doctor() {
      await run(
        [
          'doctor',
          '--git',
          gitPath(),
          '--verify-repository',
          world.repository,
          '--verify-base',
          base,
        ],
        world.host,
      );
      const report = line() as DoctorReport;
      return report.checks.find((entry) => entry.id === 'verify.configuration')!;
    },
    // The slot state folders below `<state>/execution`, without the job roots beside them.
    execution: () => {
      const folder = join(state, 'execution');
      if (!existsSync(folder)) return [];
      return readdirSync(folder)
        .filter((name) => !name.includes('.'))
        .sort();
    },
  };
}

export async function approveAndRun(world: StateWorld): Promise<Record<string, any>> {
  assert.equal(await world.verify('approve', ...APPROVE), EXIT.passed);
  const approval = world.line().approval;
  await world.verify('run', '--approval', approval);
  return world.line();
}
