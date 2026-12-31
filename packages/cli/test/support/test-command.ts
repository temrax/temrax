// Projects with their own test command for the tests of `docs/design/test-commands.md`. The tool is
// a small Node program that does what a plan file of the project says, so no real build tool and no
// network is needed. Every name is invented. Tests are registered in the test files, never here.
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { identifyStep } from '@temrax/core/evidence';
import type { TestCommandConfig } from '@temrax/schema/config';
import type { StackRequest } from '@temrax/schema/stack-protocol';
import { run } from '../../src/cli.ts';
import { commandStack } from '../../src/commands/adapter.ts';
import { indexPath } from '../../src/commands/judge.ts';
import { runCommand, type RunnableCommand } from '../../src/commands/run-command.ts';
import type { Host } from '../../src/host.ts';
import { git } from './gate-world.ts';
import { adapter } from './queue-world.ts';
import { withSmallNode } from './small-node.ts';
import { gitPath, makeHost, removeAll } from './world.ts';

export const suite = (cases: string, attributes = '') =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="example"${attributes}>${cases}</testsuite>\n`;
export const PASSED = suite('<testcase classname="Sum" name="adds"/>');
export const FAILED = suite('<testcase name="adds"/><testcase name="keeps"><failure/></testcase>');

/** What one run of the invented tool does. */
export interface ToolPlan {
  /** Files it writes, relative to its folder or below `{reports}/`. */
  readonly write?: Readonly<Record<string, string>>;
  readonly print?: string;
  /** The same for its error output. */
  readonly complain?: string;
  /** A file that gets the further arguments as they arrived. */
  readonly args?: string;
  readonly exit?: number;
  /** A file outside the checkout that gets one line per run. */
  readonly witness?: string;
  /** It leaves a process behind and writes its number to this file outside the checkout. */
  readonly leave?: string;
  /** A folder it makes unreadable at the end; only where folders have such a mode. */
  readonly lock?: string;
  /** It does not end by itself. */
  readonly hang?: boolean;
  /** What it does instead as long as the file `until` is not there; it writes that file then. */
  readonly first?: ToolPlan & { readonly until: string };
}

/** The files below `folder` that hold `text`. */
export const holding = (folder: string, text: string) =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => readFileSync(file).includes(text));

export const TOOL = `import { spawn } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const [file, reports] = process.argv.slice(2);
let plan = JSON.parse(readFileSync(file, 'utf8'));
if (plan.first && !statSync(plan.first.until, { throwIfNoEntry: false })) {
  writeFileSync(plan.first.until, '');
  plan = plan.first;
}
for (const [name, text] of Object.entries(plan.write ?? {})) {
  const path = name.replace('{reports}', reports);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
if (plan.args) writeFileSync(plan.args, JSON.stringify(process.argv.slice(3)));
// An interrupt may follow the witness immediately. Finish both writes first.
if (plan.print) await new Promise(resolve => process.stdout.write(plan.print, resolve));
if (plan.complain) await new Promise(resolve => process.stderr.write(plan.complain, resolve));
if (plan.witness)
  appendFileSync(plan.witness, JSON.stringify([file, process.env.JAVA_HOME ?? null]) + '\\n');
if (plan.leave) {
  const args = ['-e', 'setTimeout(() => {}, 120000)'];
  const left = spawn(process.execPath, args, { detached: true, stdio: 'ignore' });
  left.unref();
  writeFileSync(plan.leave, String(left.pid));
}
if (plan.lock) chmodSync(plan.lock, 0);
if (plan.hang) setInterval(() => {}, 1000);
process.exitCode = plan.exit ?? 0;
`;

export const command = (change: Partial<TestCommandConfig> = {}): TestCommandConfig => ({
  name: 'tests',
  tool: 'node',
  args: ['tool.mjs', 'plan.json', '{reports}'],
  format: 'junit-xml',
  reports: [{ files: 'target/*.xml' }],
  ...change,
});

export const configuration = (commands: readonly TestCommandConfig[], environment?: string[]) => ({
  schemaVersion: 10,
  evidence: {
    verify: { effectLevel: 'required' },
    stack: { adapter: 'command', commands, ...(environment ? { environment } : {}) },
  },
  mergeGovernance: { gate: { effectLevel: 'required' } },
});

export type Files = Readonly<Record<string, string>>;

export function writeFiles(folder: string, files: Files): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), text);
    if (basename(name) === 'mvnw') chmodSync(join(folder, name), 0o755);
  }
}

export function commitAll(repository: string, files: Files): string {
  writeFiles(repository, files);
  git(repository, ['add', '--all']);
  git(repository, ['commit', '--quiet', '--allow-empty', '--message', 'Invented change']);
  return git(repository, ['rev-parse', 'HEAD']);
}

export function makeRepository(root: string, files: Files): string {
  const repository = join(root, 'repository');
  mkdirSync(repository);
  git(repository, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(repository, {
    '.gitignore': 'target/\n.temrax/\n',
    'tool.mjs': TOOL,
    ...files,
  });
  return repository;
}

/** What the runner starts and the file the plan found behind it. */
type Program = Pick<RunnableCommand, 'start' | 'file'>;

/** Runs the command runner on a project and asks the adapter what its reports prove. */
export async function runOnce(
  t: TestContext,
  own: TestCommandConfig,
  files: Files,
  before: (repository: string, root: string) => Program | void = () => undefined,
) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-command-')));
  t.after(() => removeAll(root));
  const repository = makeRepository(root, files);
  const program = before(repository, root) ?? { start: process.execPath, file: null };
  const reports = join(root, 'private');
  const index = join(reports, ...indexPath(own.name).split('/'));
  mkdirSync(dirname(index), { recursive: true });
  const { name, cwd = '.', args = [] } = own;
  const exit = await runCommand(
    { name, cwd, args, ...program, format: own.format, reports: own.reports, git: gitPath() },
    index,
    repository,
  );
  return { root, repository, reports, exit, evidence: evidenceOf(own, reports, exit) };
}

function evidenceOf({ name, format }: TestCommandConfig, reports: string, exit: number) {
  const stack = commandStack([{ name, format }], reports);
  const ask = (operation: string, input: unknown) =>
    stack.answer({
      protocol: 'temrax-stack',
      version: 1,
      operation,
      tree: 'a'.repeat(40),
      input,
    } as StackRequest) as { outcome: string; reason?: string; output?: any };
  const members = [`.temrax/commands/${name}`];
  const { step } = ask('steps', { groups: [{ group: name, members }] }).output.steps[0];
  const answer = ask('evidence', { step: identifyStep(step), report: indexPath(name), exit });
  return answer.outcome === 'answered' ? answer.output.cases : answer.reason;
}

/** A project whose `change` is verified against its base with `temrax verify run`. */
export function commandWorld(t: TestContext, files: Files, config: unknown, change: Files = {}) {
  const world = withSmallNode(makeHost(t));
  const repository = makeRepository(world.root, {
    'temrax.config.json': JSON.stringify(config),
    ...files,
  });
  const base = git(repository, ['rev-parse', 'HEAD']);
  const head = commitAll(repository, { 'src/value.txt': 'changed\n', ...change });
  const host: Host = {
    ...world.host,
    // The adapter's own process has tests of its own; the commands run under the supervisor.
    execution: (slot) => (basename(slot) === 'adapter' ? adapter : world.host.execution(slot)),
  };
  return {
    ...world,
    host,
    repository,
    base,
    head,
    async verify(
      environment: Readonly<Record<string, string>> = {},
      own: Partial<Host> = {},
      operation: 'run' | 'plan' = 'run',
    ) {
      const exit = await run(
        ['verify', operation, '--repository', repository, '--base', base, '--git', gitPath()],
        { ...host, ...own, environment: { ...host.environment, ...environment } },
      );
      return { exit, line: JSON.parse(world.lines.at(-1)!) as Record<string, any> };
    },
  };
}
