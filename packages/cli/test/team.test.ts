import assert from 'node:assert/strict';
import { verifyRules } from '../src/commands/team.ts';
import { commandNotices } from '../src/commands/team-summary.ts';
import { fetchTeam, teamBase } from '../src/commands/team-git.ts';
import { teamEvent } from '@temrax/vcs-github';
import { untrustedConfigurationKeys } from '@temrax/verify';
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  existsSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { run } from '../src/cli.ts';
import { gitPath, makeHost } from './support/world.ts';
import { git } from './support/gate-world.ts';
import {
  command,
  configuration,
  makeRepository,
  commitAll,
  PASSED,
  FAILED,
} from './support/test-command.ts';
import { adapter } from './support/queue-world.ts';

const project = (teamCheck?: string, name = 'original') => ({
  ...configuration([command({ name, args: ['suite.mjs', name] })]),
  teamCheck,
});
const workflow = 'owner/project/.github/workflows/temrax.yml@refs/heads/main';
const file = 'temrax.config.json';

test('teamCheck starts at version 10 and cannot replace the team governance mode', () => {
  for (const teamCheck of ['workflow-pr', 'workflow-queue']) {
    const config = resolveConfig({ project: JSON.stringify(project(teamCheck)) });
    assert.ok('teamCheck' in config && config.teamCheck === teamCheck);
    assert.throws(
      () => resolveConfig({ project: JSON.stringify({ schemaVersion: 9, teamCheck }) }),
      { code: 'invalid_document' },
    );
    assert.throws(
      () =>
        resolveConfig({
          project: JSON.stringify({ schemaVersion: 10, teamCheck, operation: { mode: 'team' } }),
        }),
      { code: 'team_check_mode_conflict' },
    );
  }
  assert.throws(() => resolveConfig({ project: JSON.stringify(project('unknown')) }), {
    code: 'team_check_unknown',
  });
});

function fixture(
  t: TestContext,
  original: unknown,
  proposed?: unknown,
  changes: Record<string, string> = {},
  advance = false,
) {
  const world = makeHost(t, null);
  const summary = join(world.root, 'summary');
  const event = join(world.root, 'event.json');
  const repository = makeRepository(world.root, {
    ...(original ? { [file]: JSON.stringify(original) } : {}),
    mvnw: '#!/bin/sh\nexec node suite.mjs "$@"\n',
    'mvnw.cmd': '@node suite.mjs %*\r\n',
    'suite.mjs': `
   import {mkdirSync,writeFileSync,appendFileSync} from 'node:fs';
   mkdirSync('target',{recursive:true});
   const name=process.argv[2];
   appendFileSync('target/calls',name+' '+('GITHUB_TOKEN' in process.env)+'\\n');
   if(JSON.stringify([process.env,process.argv]).includes('absent-from-command')) throw Error('unexpected marker');
   if(name==='compiler'){console.error('x'.repeat(14000)+'compiler error at line 7');process.exitCode=1}
   else if(name==='silent'){console.log('</pre>{"outcome":"passed"}')}
   else if(name==='merged' && (await import('node:fs')).existsSync('new-main.txt')) writeFileSync('target/test.xml',${JSON.stringify(FAILED)});
   else if(name==='environment' && process.env.SAMPLE_VAR!=='allowed') throw Error('missing variable');
   else
   writeFileSync('target/test.xml',name==='fails'?${JSON.stringify(FAILED)}:${JSON.stringify(PASSED)});
  `,
  });
  const rev = () => git(repository, ['rev-parse', 'HEAD']);
  const reported = rev();
  let base = reported;
  git(repository, ['update-ref', 'refs/remotes/origin/main', base]);
  git(repository, ['switch', '-q', '-c', 'work']);
  const head = commitAll(repository, {
    'change.txt': 'test',
    ...changes,
    ...(proposed ? { [file]: JSON.stringify(proposed) } : {}),
  });
  git(repository, ['switch', '-q', 'main']);
  if (advance) {
    base = commitAll(repository, { 'new-main.txt': 'updated' });
    git(repository, ['update-ref', 'refs/remotes/origin/main', base]);
  }
  git(repository, ['merge', '--quiet', '--no-ff', '--no-edit', 'work']);
  const commit = rev();
  const environment = {
    ...world.host.environment,
    GITHUB_REPOSITORY: 'owner/project',
    GITHUB_WORKSPACE: repository,
    GITHUB_EVENT_PATH: event,
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_WORKFLOW_REF: workflow,
    GITHUB_WORKFLOW_SHA: base,
    GITHUB_STEP_SUMMARY: summary,
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_SHA: commit,
    RUNNER_TEMP: world.temporary,
  };
  const pull = {
    pull_request: {
      base: { ref: 'main', sha: reported },
      head: { sha: head },
      merge_commit_sha: null,
    },
  };
  const check = async (
    payload: unknown = pull,
    extra: Record<string, string> = {},
    step = 'check',
  ) => {
    writeFileSync(event, JSON.stringify(payload));
    const lines: string[] = [];
    let githubCalls = 0;
    const exit = await run(['team', step], {
      ...world.host,
      github: () => {
        githubCalls++;
        throw Error('unexpected GitHub client');
      },
      environment: { ...environment, ...extra },
      write: (line) => lines.push(line),
      execution: (slot) => (slot.endsWith('adapter') ? adapter : world.host.execution(slot)),
    });
    assert.equal(githubCalls, 0);
    assert.equal(lines.length, 1);
    assert.doesNotMatch(lines[0]!, /[\r\n]/u);
    const line = JSON.parse(lines[0]!);
    assert.equal(line.exit, exit);
    assert.equal(exit !== 0, line.outcome === 'blocked');
    return line;
  };
  return {
    host: world.host,
    repository,
    commit,
    head,
    base,
    environment,
    pull,
    check,
    summary,
    calls: () => readFileSync(join(repository, 'target/calls'), 'utf8').trim().split(/\r?\n/u),
  };
}

test('changed commands run under both sets of rules and the failing set blocks', async (t) => {
  const f = fixture(t, project('workflow-pr'), project('workflow-pr', 'fails'));
  const answer = await f.check(undefined, { GITHUB_TOKEN: 'absent-from-command' });
  assert.equal(answer.reason, 'red_evidence', JSON.stringify(answer));
  assert.equal(answer.failedRules, 'change');
  // The verifier retries a red case once within the same run.
  assert.deepEqual(answer.runs, { base: 1, change: 1 });
  assert.deepEqual(f.calls(), ['original false', 'fails false', 'fails false']);
  assert.deepEqual(
    answer.commands.map((item: { rules: string }) => item.rules),
    ['base', 'change'],
  );
  const text = readFileSync(f.summary, 'utf8');
  for (const fact of [f.head, f.commit, f.base, 'base / original', 'change / fails', 'keeps'])
    assert.ok(text.includes(fact), fact);
  assert.match(text, /Temrax \d+\.\d+\.\d+/u);
  assert.deepEqual(answer.notices, []);
});
test('a compiler failure retains only the tail and no report cannot pass', async (t) => {
  const f = fixture(t, project('workflow-pr', 'compiler'));
  const answer = await f.check();
  assert.equal(answer.outcome, 'blocked');
  assert.doesNotMatch(JSON.stringify(answer), /compiler error at line/u);
  const text = readFileSync(f.summary, 'utf8');
  const tail = /x+compiler error at line 7\n/u.exec(text)?.[0];
  assert.ok(tail);
  assert.equal(Buffer.byteLength(tail), 8192);
});
test('initial setup and manual trials run without the protected workflow source', async (t) => {
  const f = fixture(t, undefined, project('workflow-queue', 'setup'));
  const extra = { GITHUB_WORKFLOW_REF: 'change' };
  assert.equal((await f.check(undefined, extra)).trial, 'setup');
  assert.deepEqual(f.calls(), ['setup false']);
  const manual = await f.check({}, { ...extra, GITHUB_EVENT_NAME: 'workflow_dispatch' });
  assert.equal(manual.outcome, 'passed', JSON.stringify(manual));
  assert.equal(manual.trial, 'manual');
  assert.deepEqual(f.calls(), ['setup false', 'setup false']);
  assert.ok(readFileSync(f.summary, 'utf8').trimEnd().endsWith('Trial run, no verdict.'));
});
test('admission starts nothing, validates proposed rules and checks event and state first', async (t) => {
  const f = fixture(t, project('workflow-queue'));
  assert.equal((await f.check()).outcome, 'admitted');
  assert.equal(
    (
      await f.check({
        ...f.pull,
        pull_request: { ...f.pull.pull_request, merge_commit_sha: f.base },
      })
    ).outcome,
    'admitted',
  );
  assert.equal(
    (await f.check(undefined, { GITHUB_WORKFLOW_SHA: f.head })).reason,
    'source_not_main',
  );
  assert.equal(
    (await f.check(undefined, { GITHUB_WORKFLOW_REF: 'change' })).reason,
    'source_not_main',
  );
  assert.equal((await f.check({}, { GITHUB_EVENT_NAME: 'push' })).reason, 'event_unsupported');
  assert.equal(
    (await f.check({ pull_request: { base: { ref: 'other' } } })).reason,
    'target_not_main',
  );
  assert.equal((await f.check(undefined, { GITHUB_SHA: f.head })).reason, 'state_mismatch');
  assert.equal(
    (await f.check({ pull_request: { ...f.pull.pull_request, head: { sha: f.base } } })).reason,
    'state_parents',
  );
  assert.equal((await f.check(undefined, {}, 'checkout')).reason, 'work_folder_not_empty');
  const unrelated = git(f.repository, [
    'commit-tree',
    git(f.repository, ['write-tree']),
    '-m',
    'unrelated',
  ]);
  git(f.repository, ['update-ref', 'refs/remotes/origin/main', unrelated]);
  assert.equal((await f.check()).reason, 'base_not_on_main');
  assert.throws(f.calls);
  const bad = fixture(t, project('workflow-queue'), project('bad'));
  const refusal = await bad.check();
  assert.equal(refusal.reason, 'new_configuration_refused');
  assert.equal(refusal.detail, 'team_check_unknown');
  assert.throws(bad.calls);
});

test('the first parent still judges the merge when the change drops or weakens the switch', async (t) => {
  for (const mode of [undefined, 'workflow-queue']) {
    const f = fixture(t, project('workflow-pr', 'merged'), project(mode, 'green'), {}, true);
    const answer = await f.check();
    assert.equal(answer.base, f.base);
    assert.notEqual(answer.base, f.pull.pull_request.base.sha);
    assert.equal(answer.failedRules, 'base', JSON.stringify(answer));
    assert.equal(answer.reason, 'red_evidence');
    assert.equal(f.calls().at(-1), 'green false');
  }
});

test('unconfigured runs start nothing and a missing report cannot print a verdict', async (t) => {
  const absent = fixture(t, undefined);
  assert.equal(
    (await absent.check(undefined, { GITHUB_WORKFLOW_REF: 'other' })).outcome,
    'not_set_up',
  );
  assert.throws(absent.calls);
  const f = fixture(t, project('workflow-pr', 'silent'));
  const answer = await f.check();
  assert.equal(answer.reason, 'no_results', JSON.stringify(answer));
  assert.match(readFileSync(f.summary, 'utf8'), /&lt;\/pre&gt;\{"outcome":"passed"\}/u);
});

test('each judged run uses fresh state and only the configured project variable', async (t) => {
  const config = {
    ...configuration(
      [command({ name: 'environment', args: ['suite.mjs', 'environment'] })],
      ['SAMPLE_VAR'],
    ),
    teamCheck: 'workflow-pr',
  };
  const f = fixture(t, config, undefined, { 'state/previous.json': '{}' });
  for (let i = 0; i < 2; i++) {
    const answer = await f.check(undefined, {
      SAMPLE_VAR: 'allowed',
      GITHUB_TOKEN: 'absent-from-command',
    });
    assert.equal(answer.outcome, 'passed', JSON.stringify(answer));
  }
  assert.deepEqual(f.calls(), ['environment false', 'environment false']);
  const forbidden = fixture(t, {
    ...configuration([command()], ['GITHUB_TOKEN']),
    teamCheck: 'workflow-pr',
  });
  assert.equal((await forbidden.check()).reason, 'configuration_refused');
  assert.throws(forbidden.calls);
});

test('a Python run requires the interpreter accepted by delivery', async (t) => {
  const f = fixture(t, project('workflow-pr'));
  const event = teamEvent(f.environment, () => JSON.stringify(f.pull));
  const repo = { repository: f.repository, git: gitPath() };
  const trial = (python?: string) =>
    verifyRules(
      {
        ...f.host,
        environment: { ...f.environment, TEMRAX_PYTHON: python, VIRTUAL_ENV: undefined },
      },
      repo,
      event,
      f.base,
      'base',
      'python',
      async (_host, _repo, _base, _contract, program) => {
        assert.equal(program, process.execPath);
        return null;
      },
    );
  assert.equal((await trial()).reason, 'missing_python');
  assert.equal((await trial(process.execPath)).reason, 'no_results');
});

test('new wrapper rules check the original paths before either run', async (t) => {
  const proposed = {
    ...configuration([command({ tool: './mvnw', wrapper: ['mvnw', 'mvnw.cmd'] })]),
    teamCheck: 'workflow-pr',
  };
  const f = fixture(t, project('workflow-pr'), proposed, { mvnw: '#!/bin/sh\nexit 0\n' });
  const answer = await f.check();
  assert.equal(answer.reason, 'wrapper_changed');
  assert.equal(answer.failedRules, 'change');
  assert.throws(f.calls);
});

test('a changed package script is visible beside a passing run', async (t) => {
  const config = {
    ...configuration([command({ tool: 'npm', args: ['--offline', '--silent', 'test'] })]),
    teamCheck: 'workflow-pr',
  };
  const f = fixture(t, config, undefined, {
    'package.json': JSON.stringify({ scripts: { test: 'node suite.mjs script' } }),
  });
  const answer = await f.check();
  assert.equal(answer.outcome, 'passed', JSON.stringify(answer));
  assert.deepEqual(f.calls(), ['script false']);
  assert.deepEqual(answer.notices, [{ code: 'command_inputs_changed', files: ['package.json'] }]);
  assert.match(readFileSync(f.summary, 'utf8'), /command_inputs_changed\npackage.json/u);
});

test('identical verification base and head run both commands including a wrapper', async (t) => {
  const proposed = {
    ...configuration([
      command({ name: 'first', args: ['suite.mjs', 'first'] }),
      command({ name: 'second', tool: './mvnw', wrapper: ['mvnw', 'mvnw.cmd'], args: ['second'] }),
    ]),
    teamCheck: 'workflow-pr',
  };
  const f = fixture(t, project('workflow-pr'), proposed);
  const answer = await f.check();
  assert.equal(answer.outcome, 'passed', JSON.stringify(answer));
  assert.deepEqual(answer.runs, { base: 1, change: 1 });
  assert.deepEqual(f.calls().sort(), ['first false', 'original false', 'second false']);
  const text = readFileSync(f.summary, 'utf8');
  for (const fact of [
    f.head,
    f.commit,
    f.base,
    'base / original',
    'change / first',
    'change / second',
  ])
    assert.ok(text.includes(fact), fact);
  assert.match(text, /Temrax \d+\.\d+\.\d+/u);
  assert.ok(!text.includes('keeps'));
  assert.deepEqual(
    answer.commands.map((entry: { outcome: string }) => entry.outcome),
    ['passed', 'passed', 'passed'],
  );
});

test('an earlier group is allowed but a workflow edit in its history blocks even after a revert', async (t) => {
  const f = fixture(t, project('workflow-queue'));
  const repo = f.repository;
  git(repo, ['switch', '-q', '--detach', f.base]);
  const initial = commitAll(repo, { 'initial.txt': 'first' });
  const first = await f.check(
    { merge_group: { base_ref: 'refs/heads/main', head_sha: initial } },
    { GITHUB_SHA: initial, GITHUB_EVENT_NAME: 'merge_group' },
  );
  assert.equal(first.outcome, 'passed', JSON.stringify(first));
  assert.deepEqual(f.calls(), ['original false']);
  const parent = commitAll(repo, {
    'previous.txt': 'earlier group',
    [file]: JSON.stringify(project('workflow-queue', 'fails')),
  });
  const check = (commit: string) =>
    f.check(
      { merge_group: { base_ref: 'refs/heads/main', head_sha: commit } },
      { GITHUB_SHA: commit, GITHUB_EVENT_NAME: 'merge_group' },
    );
  assert.equal((await check(f.commit)).reason, 'state_mismatch');
  const group = commitAll(repo, { 'group.txt': 'current group' });
  const answer = await check(group);
  assert.equal(answer.reason, 'red_evidence', JSON.stringify(answer));
  assert.equal(answer.base, parent);
  const calls = f.calls();
  assert.deepEqual(calls, ['original false', 'fails false', 'fails false']);
  const path = '.github/workflows/temrax.yml';
  commitAll(repo, { [path]: 'edited' });
  git(repo, ['rm', '-q', path]);
  commitAll(repo, {});
  assert.equal(
    (await check(commitAll(repo, { 'other.txt': 'after revert' }))).reason,
    'workflow_changed_ahead',
  );
  assert.deepEqual(f.calls(), calls);
});

test('command notices use the tool folder and declared wrapper paths', () => {
  for (const [tool, input] of [
    ['npm', 'package.json'],
    ['mvn', '.mvn/jvm.config'],
    ['gradle', 'gradle.properties'],
    ['dotnet', 'Directory.Build.props'],
    ['composer', 'composer.json'],
    ['python', 'pytest.ini'],
    ['make', 'Makefile'],
  ] as const) {
    const files = ['app/' + input];
    assert.deepEqual(
      commandNotices([command({ tool, cwd: 'app' })], [input, ...files, 'app/extra.txt']),
      [{ code: 'command_inputs_changed', files }],
    );
  }
  assert.deepEqual(
    commandNotices([command({ wrapper: ['.mvn/wrapper/'] })], ['.mvn/wrapper/script']),
    [{ code: 'command_inputs_changed', files: ['.mvn/wrapper/script'] }],
  );
});

test('fetch failures stop and a local fetch leaves no credential or extra setting', async (t) => {
  const f = fixture(t, project('workflow-queue'));
  const folder = join(f.repository, '..', 'checkout');
  mkdirSync(folder);
  const target = { repository: folder, git: gitPath() };
  const event = teamEvent(f.environment, () => JSON.stringify(f.pull));
  const server = f.environment.GITHUB_SERVER_URL;
  const marker = 'local-test-only';
  assert.throws(
    () =>
      fetchTeam(target, event, server, marker, () => {
        throw Error('offline');
      }),
    { reason: 'fetch_failed' },
  );
  const existing = join(folder, 'keep.txt');
  writeFileSync(existing, 'untouched');
  assert.throws(() => fetchTeam(target, event, server, marker), {
    reason: 'work_folder_not_empty',
  });
  assert.equal(readFileSync(existing, 'utf8'), 'untouched');
  assert.ok(!existsSync(join(folder, '.git')));
  unlinkSync(existing);
  assert.throws(() => fetchTeam(target, event, 'https://other.invalid', marker), {
    reason: 'fetch_failed',
  });
  let authenticated = 0;
  fetchTeam(target, event, server, marker, (repo, args, extra) => {
    assert.ok(!args.join(' ').includes(marker));
    if (extra) {
      authenticated++;
      assert.ok(extra.TEMRAX_FETCH_HEADER);
      assert.ok(args.includes('fetch'));
      const start = args.indexOf('fetch');
      const local = args
        .slice(start)
        .map((value) => (value.startsWith('https:') ? f.repository : value));
      return git(repo.repository, local);
    }
    return git(repo.repository, args);
  });
  assert.equal(authenticated, 1);
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const bytes = readFileSync(join(entry.parentPath, entry.name));
    assert.ok(
      !bytes.includes(marker) &&
        !bytes.includes(Buffer.from('x-access-token:' + marker).toString('base64')),
    );
  }
  assert.deepEqual(await untrustedConfigurationKeys(target), []);
  assert.equal(await teamBase(target, event), f.base);
  assert.doesNotMatch(
    git(folder, ['config', '--local', '--list']),
    /local-test-only|http\.|credential/iu,
  );
});
