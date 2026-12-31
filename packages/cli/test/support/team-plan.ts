import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { type TestContext } from 'node:test';
import type { Slots } from '@temrax/slots';
import { fetchTeam as fetchCheckout } from '../../src/commands/team-git.ts';
import type { Host } from '../../src/host.ts';
import { verifyPlaces, type OwnedPlaces } from '../../src/verify-plan.ts';
import { git } from './gate-world.ts';
import { adapter } from './queue-world.ts';
import { withSmallNode } from './small-node.ts';
import {
  command,
  configuration,
  makeRepository,
  commitAll,
  PASSED,
  FAILED,
  suite,
} from './test-command.ts';
import { CONFIG, MODEL, gitPath, makeHost } from './world.ts';

// Only the private CLI instances below see the local fetch and process seams.
export { checkWorkflow, teamBase } from '../../src/commands/team-git.ts';
export const fetchTeam: typeof fetchCheckout = (repo, event, server, token) =>
  fetchCheckout(repo, event, server, token, ({ repository }, args, extra) => {
    if (!extra) return git(repository, args);
    // Supply the local fixture's objects and main ref in place of the remote transfer.
    const source = join(repository, '..', 'repository');
    cpSync(join(source, '.git', 'objects'), join(repository, '.git', 'objects'), {
      recursive: true,
    });
    return git(repository, ['update-ref', main, git(source, ['rev-parse', 'main'])]);
  });

export function places(home: string) {
  return { ...verifyPlaces(home), jobs: join(home, 'jobs'), reports: join(home, 'reports') };
}
export const ownCheckout = <T>(
  host: Host,
  _repository: string,
  run: (p: OwnedPlaces) => Promise<T>,
) => run(places(host.home));
export const hostSupervisor = { recover: () => undefined };
export const policyContext = () => null;
export { jobArtifact } from '@temrax/supervisor/host';
export const runningStep = () => null;

// Start the actual command runner with the verifier's exact environment, without a keeper.
export const notedSlots = (slots: Slots): Slots => ({
  ...slots,
  async reap() {
    return { released: [], kept: [] };
  },
  async acquire({ request }) {
    return {
      acquisition: randomBytes(16).toString('hex'),
      entry: request === 'exclusive' ? 'window' : 'load',
      slots: request === 'exclusive' ? [] : [1],
      deadline: Date.now() + 60000,
      environment: {},
      async cancelRequested() {
        return false;
      },
      async release() {},
      async run({ executable, args, cwd, env, inherit }) {
        assert.equal(inherit, false);
        assert.ok(env);
        const result = spawnSync(executable, args, { cwd, env, windowsHide: true, timeout: 30000 });
        assert.equal(result.error, undefined);
        assert.notEqual(result.status, null);
        return { outcome: 'ended', exitCode: result.status!, output: 'complete', cancel: null };
      },
    };
  },
});

async function localCli(): Promise<typeof import('../../src/cli.ts')> {
  const cli = import.meta.resolve('../../src/cli.ts?rows614');
  const team = import.meta.resolve('../../src/commands/team.ts?rows614');
  const verify = import.meta.resolve('../../src/verify.ts?rows614');
  const hook = registerHooks({
    resolve(specifier, context, next) {
      const { parentURL } = context;
      const source = specifier.replace(/\.js$/, '.ts');
      if (parentURL === cli && source === './commands/team.ts')
        return { url: team, shortCircuit: true };
      if ((parentURL === cli || parentURL === team) && source.endsWith('/verify.ts'))
        return { url: verify, shortCircuit: true };
      if (
        (parentURL === verify &&
          (source === './checkout-owner.ts' || source === '@temrax/supervisor/host')) ||
        (parentURL === team && source === './team-git.ts')
      )
        return { url: import.meta.url, shortCircuit: true };
      return next(specifier, context);
    },
  });
  try {
    return await import(cli);
  } finally {
    hook.deregister();
  }
}

let cli: ReturnType<typeof localCli> | undefined;
export const file = 'temrax.config.json';
export const workflow = '.github/workflows/temrax.yml';
export const main = 'refs/remotes/origin/main';
export const pr = 'workflow-pr';
export const queue = 'workflow-queue';
export const task = (name: string, mode = 'pass', paths?: string[]) =>
  command({ name, args: ['suite.mjs', name, mode], paths });
export const project = (commands = [task('alpha')], teamCheck: string | null = pr) => ({
  ...configuration(commands),
  teamCheck: teamCheck ?? undefined,
});
export const omitted = (name: string) => ({
  name,
  reason: 'No changed path matched this command.',
});
export const skipped = (name: string) => ({ ...omitted(name), rules: 'base' });

export const script = `
  import {appendFileSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
  import {execFileSync} from 'node:child_process';
  const [, , name, mode] = process.argv;
  mkdirSync('target',{recursive:true});
  appendFileSync('target/calls', name+'\\n');
  const reports = ${JSON.stringify({ pass: PASSED, fail: FAILED, empty: '<testsuite/>', skip: suite('<testcase name="one"><skipped/></testcase><testcase name="two"><skipped/></testcase><testcase name="three"><skipped/></testcase>') })};
  writeFileSync('target/test.xml', reports[mode] ?? reports.pass);
  if(mode==='stop-'+readFileSync('target/calls','utf8').trim().split('\\n').length) writeFileSync('suite.mjs','changed');
  if(mode==='child') {
    console.log('parent token present: '+('GITHUB_TOKEN' in process.env));
    execFileSync(process.execPath,['-e',"console.log('child token present: '+('GITHUB_TOKEN' in process.env))"],{stdio:'inherit'});
    process.exitCode=7;
  }
`;

export function fixture(
  t: TestContext,
  original: unknown = project(),
  changes: Record<string, string> = { 'change.txt': 'x' },
  files: Record<string, string> = {},
  execution: Host['execution'] = () => adapter,
) {
  const world = withSmallNode(makeHost(t, null));
  const repository = makeRepository(world.root, {
    [file]: JSON.stringify(original),
    [workflow]: 'required',
    'suite.mjs': script,
    ...files,
  });
  const gitRun = (...args: string[]) => git(repository, args);
  const base = gitRun('rev-parse', 'HEAD');
  gitRun('update-ref', main, base);
  gitRun('switch', '-q', '-c', 'work');
  const head = commitAll(repository, changes);
  function commit(...parents: string[]) {
    const sha = gitRun(
      'commit-tree',
      'HEAD^{tree}',
      ...parents.flatMap((p) => ['-p', p]),
      '-m',
      'Event',
    );
    gitRun('switch', '-q', '--detach', sha);
    return sha;
  }
  const merge = commit(base, head);
  const pull = {
    pull_request: { base: { ref: 'main', sha: base }, head: { sha: head }, merge_commit_sha: null },
  };
  const event = join(world.root, 'event.json');
  const report = join(world.root, 'summary');
  const environment = {
    ...world.host.environment,
    GITHUB_REPOSITORY: 'owner/project',
    GITHUB_WORKSPACE: repository,
    GITHUB_EVENT_PATH: event,
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_WORKFLOW_REF: 'owner/project/' + workflow + '@refs/heads/main',
    GITHUB_WORKFLOW_SHA: base,
    GITHUB_SHA: merge,
    GITHUB_STEP_SUMMARY: report,
    GITHUB_SERVER_URL: 'https://github.com',
    RUNNER_TEMP: world.temporary,
  };
  const calls = join(repository, 'target', 'calls');
  const starts = () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []);
  let api = 0;
  const host: Host = {
    ...world.host,
    environment,
    github: () => {
      api++;
      throw Error('unexpected GitHub client');
    },
    execution,
  };
  async function invoke(args: string[], overrides: Partial<Host> = {}) {
    const { run } = await (cli ??= localCli());
    const exit = await run(args, { ...host, ...overrides });
    assert.equal(api, 0);
    assert.equal(world.lines.length, 1);
    const line = JSON.parse(world.lines.pop()!);
    assert.equal(line.exit, exit);
    assert.equal(exit !== 0, line.outcome === 'blocked', JSON.stringify(line));
    return line;
  }
  async function check(
    payload: unknown = pull,
    extra: Record<string, string> = {},
    operation = 'check',
  ) {
    writeFileSync(event, typeof payload === 'string' ? payload : JSON.stringify(payload));
    writeFileSync(report, '');
    return invoke(['team', operation], { environment: { ...environment, ...extra } });
  }
  function group(sha: string, parent: string, repository = 'owner/project') {
    return check(
      {
        repository: { full_name: repository },
        merge_group: { base_ref: 'refs/heads/main', base_sha: parent, head_sha: sha },
      },
      { GITHUB_EVENT_NAME: 'merge_group', GITHUB_SHA: sha },
    );
  }
  const verify = (operation: string, from = base, execution = host.execution) =>
    invoke(['verify', operation, '--repository', repository, '--base', from, '--git', gitPath()], {
      execution,
    });
  return {
    ...world,
    host,
    repository,
    gitRun,
    base,
    head,
    merge,
    commit,
    pull,
    environment,
    starts,
    verify,
    check,
    group,
    text: () => readFileSync(report, 'utf8'),
  };
}

export const settings = {
  ...configuration([task('web', 'pass', ['web/'])], ['SAMPLE_VAR']),
  models: CONFIG.models,
  router: { assignments: [{ role: 'code-review', profiles: ['claude-review'] }] },
  agents: [{ agent: 'helper', client: 'claude-code', profiles: ['claude-review'] }],
  review: {
    familyPolicy: [{ role: 'code-review', policy: 'other-family' }],
    writtenBy: [{ role: 'code-review', model: MODEL, profiles: ['claude-review'] }],
  },
  observation: { collectAfterDelivery: false },
};
