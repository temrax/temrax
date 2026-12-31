// A toy project in a temporary Git repository, with invented steps, groups and contract heads.
import '../../../supervisor/test/support/work-home.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse, relative } from 'node:path';
import type { TestContext } from 'node:test';
import type { CaseInventory, ContractHeadV1 } from '@temrax/schema/verify';
import { testGit } from '../../../supervisor/test/support/real-git.ts';
import type { AdapterGroup, PathClass, StepDraft } from '../../src/index.ts';
import { plainHead, withoutMaintenance } from '../../../supervisor/test/support/fixture-git.ts';

export const gitExecutable = testGit;

const gitEnvironment = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  ),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  ...withoutMaintenance,
  GIT_AUTHOR_NAME: 'Toy Author',
  GIT_AUTHOR_EMAIL: 'toy@example.invalid',
  GIT_COMMITTER_NAME: 'Toy Author',
  GIT_COMMITTER_EMAIL: 'toy@example.invalid',
};

export function temporaryFolder(context: TestContext, label: string): string {
  const folder = mkdtempSync(join(tmpdir(), `temrax-verify-${label}-`));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

export interface ToyRepository {
  readonly repository: string;
  readonly git: string;
  run(...args: string[]): string;
  /** Runs Git with the text on standard input. */
  feed(input: string, ...args: string[]): string;
  write(files: Readonly<Record<string, string>>): void;
  commit(files: Readonly<Record<string, string>>, message?: string): string;
}

/** A repository with one commit holding the toy sources and configuration. */
export function toyRepository(
  context: TestContext,
  files: Readonly<Record<string, string>> = toyFiles(),
  objectFormat: 'sha1' | 'sha256' = 'sha1',
): ToyRepository {
  const repository = join(temporaryFolder(context, 'repository'), 'toy');
  mkdirSync(repository);
  const run = (...args: string[]) =>
    plainHead(repository, args) ??
    execFileSync(gitExecutable, ['-C', repository, ...args], {
      encoding: 'utf8',
      env: gitEnvironment,
    }).trim();
  const feed = (input: string, ...args: string[]) =>
    execFileSync(gitExecutable, ['-C', repository, ...args], {
      input,
      encoding: 'utf8',
      env: gitEnvironment,
    }).trim();
  const write = (entries: Readonly<Record<string, string>>) => {
    for (const [path, text] of Object.entries(entries)) {
      mkdirSync(dirname(join(repository, path)), { recursive: true });
      writeFileSync(join(repository, path), text);
    }
  };
  const commit = (entries: Readonly<Record<string, string>>, message = 'Toy change') => {
    write(entries);
    run('add', '--all');
    run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', message);
    return run('rev-parse', 'HEAD');
  };
  run('init', '--quiet', `--object-format=${objectFormat}`);
  run('config', 'core.autocrlf', 'false');
  commit(files, 'Toy base');
  return { repository, git: gitExecutable, run, feed, write, commit };
}

/** A base that requires review of the toy product sources. */
export const toyReview = {
  schemaVersion: 5,
  review: { required: [{ role: 'review', paths: ['toy/src/'] }] },
};

/**
 * The toy files. `configuration` adds top-level sections to the toy configuration, its
 * `schemaVersion` included (a version-5 configuration for the gate's tests).
 */
export function toyFiles(
  unknown: 'broad' | 'block' = 'broad',
  verify: Readonly<Record<string, unknown>> = {},
  configuration: Readonly<Record<string, unknown>> = {},
): Record<string, string> {
  return {
    'temrax.config.json': JSON.stringify({
      schemaVersion: 4,
      evidence: {
        verify: { unknown, ...verify },
        git: { approvalRef: 'refs/temrax/approvals' },
      },
      ...configuration,
    }),
    '.gitignore': 'toy-build-output/\n',
    'docs/toy.md': '# Toy\n\nThe toy library.\nIt adds two numbers.\n',
    'toy/src/alpha.ts': 'export const alpha = 1;\n',
    'toy/src/beta.ts': 'export const beta = 2;\n',
    'toy/test/alpha.test.ts': '// alpha\nassertAlpha();\n',
    'toy/test/beta.test.ts': '// beta\nassertBeta();\n',
  };
}

const noNeeds = { window: false, capture: false };

export function buildStep(overrides: Partial<StepDraft> = {}): StepDraft {
  return {
    label: 'toy-build',
    class: 'build',
    testKind: null,
    runner: null,
    members: [],
    command: { tool: 'toy-compiler', args: ['--project', 'toy'], cwd: 'toy' },
    inputs: 'repository',
    outputs: ['toy/dist/'],
    resources: [],
    needs: noNeeds,
    fixed: true,
    risks: [],
    criteria: [],
    ...overrides,
  };
}

export function testStep(member: string, overrides: Partial<StepDraft> = {}): StepDraft {
  return {
    label: 'toy-test',
    class: 'test',
    testKind: 'unit',
    runner: 'toy-runner',
    members: [member],
    command: { tool: 'node', args: ['--test', member], cwd: '.' },
    inputs: ['toy/'],
    outputs: [],
    resources: [],
    needs: noNeeds,
    fixed: false,
    risks: [],
    criteria: [],
    ...overrides,
  };
}

/** Three groups: the fixed build, the alpha tests (covering a risk class) and the beta tests. */
export function toyGroups(): AdapterGroup[] {
  return [
    { group: 'toy-build', steps: [buildStep()] },
    {
      group: 'toy-alpha',
      steps: [testStep('toy/test/alpha.test.ts', { risks: ['toy-risk'] })],
    },
    { group: 'toy-beta', steps: [testStep('toy/test/beta.test.ts')] },
  ];
}

export function toyContract(overrides: Partial<ContractHeadV1> = {}): ContractHeadV1 {
  return {
    schemaVersion: 1,
    kind: 'contract-head',
    package: 'TOY-1',
    scope: ['docs/toy.md', 'toy/'],
    risks: ['toy-risk'],
    criteria: [],
    protective: false,
    ...overrides,
  };
}

export function toyInventory(groups: readonly string[], cases = 3): CaseInventory {
  return {
    total: cases * groups.length,
    kinds: [{ testKind: 'unit', cases: cases * groups.length }],
    groups: groups.map((group) => ({ group, cases })),
  };
}

export const toyProfile = 'e'.repeat(64);

/** A toy layout as a stack adapter answers it: toy sources and tests are mapped, the rest is not. */
export function toyLayout(changed: readonly string[]): PathClass[] {
  return changed.map((path) => ({
    path,
    class: path.startsWith('toy/src/') ? 'source' : path.startsWith('toy/test/') ? 'test' : null,
  }));
}

/**
 * A junction on Windows that names its target by volume and not by drive. Node takes it for a folder.
 */
export function volumeJunction(target: string, place: string): void {
  const system = join(process.env.SystemRoot!, 'System32');
  const { root } = parse(target);
  const volume = execFileSync(join(system, 'mountvol.exe'), [root, '/L'], { encoding: 'utf8' });
  const words = ['/d', '/c', 'mklink', '/J', place, volume.trim() + relative(root, target)];
  execFileSync(join(system, 'cmd.exe'), words, { stdio: 'pipe' });
  assert.equal(lstatSync(place).isDirectory(), true, place);
}
