import assert from 'node:assert/strict';
import { verifyRules } from '../src/commands/team.ts';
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
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { gitPath } from './support/world.ts';
import { git } from './support/gate-world.ts';
import { command, configuration, commitAll } from './support/test-command.ts';
import { adapter } from './support/queue-world.ts';
import { project, file, workflowPath, fixture } from './support/team-runner.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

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
  assert.doesNotThrow(() => resolveConfig({ project: JSON.stringify(project()) }));
  for (const teamCheck of ['unknown', false, null, {}]) {
    assert.throws(() => resolveConfig({ project: JSON.stringify({ ...project(), teamCheck }) }), {
      code: 'team_check_unknown',
    });
  }
});

test('only the project can choose the runner check beside the other version 10 settings', () => {
  const settings = {
    ...configuration([command({ paths: ['src/'] })]),
    observation: { collectAfterDelivery: false },
    agents: [{ agent: 'helper', client: 'claude-code', callerModel: true }],
    review: { writtenBy: [] },
  };
  const original = resolveConfig({ project: JSON.stringify(settings) });
  assert.ok(!('teamCheck' in original));
  for (const teamCheck of ['workflow-pr', 'workflow-queue']) {
    const project = JSON.stringify({ ...settings, teamCheck });
    assert.deepEqual(resolveConfig({ project }), { ...original, teamCheck });
    assert.throws(
      () => resolveConfig({ project, override: JSON.stringify({ schemaVersion: 10, teamCheck }) }),
      { code: 'protected_override' },
    );
  }
});

test('own-base verification requires the exact event, checkout and base even for identical files', async (t) => {
  const f = fixture(t, project('workflow-pr', 'fails'));
  const repo = { repository: f.repository, git: gitPath() };
  const event = teamEvent(f.environment, () => JSON.stringify(f.pull));
  const other = git(f.repository, [
    'commit-tree',
    git(f.repository, ['write-tree']),
    '-p',
    f.base,
    '-m',
    'Same files',
  ]);
  const host = {
    ...f.host,
    environment: f.environment,
    execution: (slot: Parameters<typeof f.host.execution>[0]) =>
      slot.endsWith('adapter') ? adapter : f.host.execution(slot),
  };
  const check = async (base: string, commit: string) =>
    verifyRules(host, repo, { ...event, commit }, base, 'change', 'command');
  for (const [base, commit] of [
    [other, f.commit],
    [f.commit, other],
  ] as const) {
    const result = await check(base, commit);
    assert.equal(result.reason, 'no_change', JSON.stringify(result));
  }
  git(f.repository, ['checkout', '--quiet', '--detach', other]);
  assert.equal((await check(f.commit, f.commit)).reason, 'no_change');
  assert.throws(f.calls);
  git(f.repository, ['checkout', '--quiet', '--detach', f.commit]);
  const matching = await check(f.commit, f.commit);
  assert.equal(matching.reason, 'red_evidence', JSON.stringify(matching));
  assert.deepEqual(f.calls(), ['fails false', 'fails false']);
});

const examplePackage = 'sk-' + 'language-pack-examples';

test('PR prose cannot block a valid event or excuse duplicate binding keys', async (t) => {
  const f = fixture(t, project('workflow-queue'));
  const body = 'Update ' + examplePackage;
  const item = { ...f.pull.pull_request, body, title: body };
  const answer = await f.check({ pull_request: item });
  assert.equal(answer.outcome, 'admitted');
  assert.ok(!JSON.stringify(answer).includes(body));
  assert.ok(!readFileSync(f.summary, 'utf8').includes(body));
  const duplicate = JSON.stringify(item).replace('"head":', '"h\\u0065ad":{},"head":');
  assert.throws(() => teamEvent(f.environment, () => '{"pull_request":' + duplicate + '}'), {
    reason: 'state_mismatch',
  });
});

test('admission starts nothing, validates proposed rules and checks event and state first', async (t) => {
  const f = fixture(t, project('workflow-queue'));
  const admission = await f.check();
  assert.equal(admission.outcome, 'admitted');
  assert.equal(admission.commands, undefined);
  assert.equal(admission.runs, undefined);
  assert.match(readFileSync(f.summary, 'utf8'), /Event commit:/u);
  assert.doesNotMatch(readFileSync(f.summary, 'utf8'), /Tested commit:/u);
  assert.match(readFileSync(f.summary, 'utf8'), /## Temrax \d+\.\d+\.\d+ · admitted/u);
  const sameTree = git(f.repository, [
    'commit-tree',
    git(f.repository, ['write-tree']),
    '-p',
    f.base,
    '-p',
    f.head,
    '-m',
    'Same content',
  ]);
  assert.equal((await f.check(undefined, { GITHUB_SHA: sameTree })).reason, 'state_mismatch');
  assert.equal(
    (await f.check({ ...f.pull, repository: { full_name: 'owner/other' } })).reason,
    'state_mismatch',
  );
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
    (await f.check({ ...f.pull, status: 'success' }, { GITHUB_WORKFLOW_REF: 'change' })).reason,
    'source_not_main',
  );
  assert.match(
    readFileSync(f.summary, 'utf8'),
    /import the organization ruleset.*\(source_not_main\)/u,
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
  for (const [first, second, reason] of [
    [f.base, unrelated, 'state_parents'],
    [unrelated, f.head, 'base_not_on_main'],
  ] as const) {
    const merge = git(f.repository, [
      'commit-tree',
      git(f.repository, ['write-tree']),
      '-p',
      first,
      '-p',
      second,
      '-m',
      'Different parent',
    ]);
    git(f.repository, ['checkout', '--quiet', '--detach', merge]);
    assert.equal((await f.check(undefined, { GITHUB_SHA: merge })).reason, reason);
  }
  git(f.repository, ['checkout', '--quiet', '--detach', f.commit]);
  git(f.repository, ['update-ref', 'refs/remotes/origin/main', unrelated]);
  assert.equal((await f.check()).reason, 'base_not_on_main');
  assert.throws(f.calls);
  const bad = fixture(t, project('workflow-queue'), project('bad'));
  const refusal = await bad.check();
  assert.equal(refusal.reason, 'new_configuration_refused');
  assert.equal(refusal.detail, 'team_check_unknown');
  assert.throws(bad.calls);
  const invalid = fixture(t, project('workflow-pr'), project('bad'));
  assert.equal((await invalid.check()).reason, 'new_configuration_refused');
  assert.throws(invalid.calls);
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
    assert.equal(git(f.repository, ['ls-tree', '--name-only', f.head, 'new-main.txt']), '');
    assert.equal(
      git(f.repository, ['ls-tree', '--name-only', f.commit, 'new-main.txt']),
      'new-main.txt',
    );
  }
});

test('removing a single-user configuration leaves the team check unset', async (t) => {
  const f = fixture(t, project(), null);
  assert.equal((await f.check()).outcome, 'not_set_up');
  assert.throws(f.calls);
  const active = fixture(t, project('workflow-pr'), null);
  assert.equal((await active.check()).reason, 'new_configuration_refused');
  assert.throws(active.calls);
});

test('single-user wrapper edits leave the team check unset', async (t) => {
  const proposed = configuration([command({ tool: './mvnw', wrapper: ['mvnw', 'mvnw.cmd'] })]);
  const change = { mvnw: '#!/bin/sh\nexit 0\n' };
  const f = fixture(t, undefined, proposed, change);
  assert.equal((await f.check()).outcome, 'not_set_up');
  assert.throws(f.calls);
  const setup = fixture(t, undefined, { ...proposed, teamCheck: 'workflow-pr' }, change);
  assert.equal((await setup.check()).reason, 'wrapper_changed');
  assert.throws(setup.calls);
});

test('an earlier group is allowed but a workflow edit in its history blocks even after a revert', async (t) => {
  const f = fixture(t, project('workflow-queue'));
  const repo = f.repository;
  git(repo, ['switch', '-q', '--detach', f.base]);
  const initial = commitAll(repo, { 'initial.txt': 'first' });
  const groupEnv = { GITHUB_SHA: initial, GITHUB_EVENT_NAME: 'merge_group' };
  for (const base_sha of [undefined, 'bad', f.head]) {
    const merge_group = { base_ref: 'refs/heads/main', base_sha, head_sha: initial };
    const rejected = await f.check({ merge_group }, groupEnv);
    assert.equal(rejected.reason, base_sha === f.head ? 'state_parents' : 'state_mismatch');
    assert.equal(rejected.runs, undefined);
  }
  for (const [base_ref, head_sha, reason] of [
    ['refs/heads/other', initial, 'target_not_main'],
    ['refs/heads/main', f.head, 'state_mismatch'],
  ])
    assert.equal(
      (await f.check({ merge_group: { base_ref, head_sha, base_sha: f.base } }, groupEnv)).reason,
      reason,
    );
  const unrelated = git(repo, ['commit-tree', git(repo, ['write-tree']), '-m', 'Unrelated']);
  git(repo, ['update-ref', 'refs/remotes/origin/main', unrelated]);
  assert.equal(
    (
      await f.check(
        { merge_group: { base_ref: 'refs/heads/main', base_sha: f.base, head_sha: initial } },
        groupEnv,
      )
    ).reason,
    'base_not_on_main',
  );
  git(repo, ['update-ref', 'refs/remotes/origin/main', f.base]);
  assert.throws(f.calls);
  const first = await f.check(
    { merge_group: { base_ref: 'refs/heads/main', base_sha: f.base, head_sha: initial } },
    { GITHUB_SHA: initial, GITHUB_EVENT_NAME: 'merge_group' },
  );
  assert.equal(first.outcome, 'passed', JSON.stringify(first));
  assert.equal(first.base, f.base);
  assert.deepEqual(f.calls(), ['original false']);
  const parent = commitAll(repo, {
    'previous.txt': 'earlier group',
    [file]: JSON.stringify(project('workflow-queue', 'merged')),
  });
  const check = (commit: string) =>
    f.check(
      { merge_group: { base_ref: 'refs/heads/main', base_sha: f.base, head_sha: commit } },
      { GITHUB_SHA: commit, GITHUB_EVENT_NAME: 'merge_group' },
    );
  assert.equal((await check(f.commit)).reason, 'state_mismatch');
  const group = commitAll(repo, { 'new-main.txt': 'current group' });
  const answer = await check(group);
  assert.equal(answer.reason, 'red_evidence', JSON.stringify(answer));
  assert.equal(answer.base, parent);
  assert.deepEqual(f.calls(), ['original false', 'merged false', 'merged false']);
  git(repo, ['rm', '-q', 'new-main.txt']);
  const repaired = await check(commitAll(repo, {}));
  assert.equal(repaired.outcome, 'passed', JSON.stringify(repaired));
  assert.equal(repaired.base, group);
  const calls = f.calls();
  assert.deepEqual(calls, ['original false', 'merged false', 'merged false', 'merged false']);
  commitAll(repo, { [workflowPath]: 'edited' });
  assert.equal(
    (await check(commitAll(repo, { 'ahead.txt': 'while changed' }))).reason,
    'workflow_changed_ahead',
  );
  commitAll(repo, { [workflowPath]: 'required' });
  assert.equal(
    (await check(commitAll(repo, { 'other.txt': 'after revert' }))).reason,
    'workflow_changed_ahead',
  );
  assert.deepEqual(f.calls(), calls);
});

for (const stacked of [false, true]) {
  test(
    'a workflow edit on fetched main blocks a stale ' +
      (stacked ? 'stacked group' : 'pull request'),
    async (t) => {
      const f = fixture(t, project('workflow-queue'));
      const repo = f.repository;
      git(repo, ['switch', '-q', '--detach', f.base]);
      const advance = commitAll(repo, { 'other.txt': 'new on main' });
      const edit = commitAll(repo, { [workflowPath]: 'edited' });
      const revert = commitAll(repo, { [workflowPath]: 'required' });
      git(repo, ['switch', '-q', '--detach', stacked ? f.base : f.commit]);
      if (stacked) commitAll(repo, { 'group.txt': 'earlier' });
      const commit = stacked ? commitAll(repo, { 'current.txt': 'now' }) : f.commit;
      const check = (tip: string) => {
        git(repo, ['update-ref', 'refs/remotes/origin/main', tip]);
        return stacked
          ? f.check(
              { merge_group: { base_ref: 'refs/heads/main', base_sha: f.base, head_sha: commit } },
              { GITHUB_SHA: commit, GITHUB_EVENT_NAME: 'merge_group' },
            )
          : f.check();
      };
      assert.equal((await check(advance)).outcome, stacked ? 'passed' : 'admitted');
      for (const tip of [edit, revert])
        assert.equal((await check(tip)).reason, 'workflow_changed_ahead');
      if (stacked) assert.deepEqual(f.calls(), ['original false']);
      else assert.throws(f.calls);
    },
  );
}

test('fetch failures stop and a local fetch leaves no credential or extra setting', async (t) => {
  const f = fixture(t, project('workflow-pr'));
  const folder = join(f.repository, '..', 'checkout');
  mkdirSync(folder);
  const target = { repository: folder, git: gitPath() };
  const event = teamEvent(f.environment, () => JSON.stringify(f.pull));
  const server = f.environment.GITHUB_SERVER_URL;
  const marker = 'absent-from-command';
  const existing = join(folder, '.keep');
  writeFileSync(existing, 'untouched');
  let attempts = 0;
  assert.throws(
    () =>
      fetchTeam(target, event, server, marker, () => {
        attempts++;
        return '';
      }),
    {
      reason: 'work_folder_not_empty',
    },
  );
  assert.equal(attempts, 0);
  assert.equal(readFileSync(existing, 'utf8'), 'untouched');
  assert.ok(!existsSync(join(folder, '.git')));
  unlinkSync(existing);
  assert.throws(
    () =>
      fetchTeam(target, event, 'https://other.invalid', marker, () => {
        attempts++;
        return '';
      }),
    {
      reason: 'team_check_host',
    },
  );
  assert.equal(attempts, 0);
  const address = new URL(server);
  for (const part of ['username', 'password'] as const) {
    address.username = '';
    address.password = '';
    address[part] = marker;
    assert.throws(() => fetchTeam(target, event, address.href.slice(0, -1), marker), {
      reason: 'fetch_failed',
    });
  }
  assert.deepEqual(readdirSync(folder), []);
  const download = (destination: string, source: string) => {
    let authenticated = 0;
    fetchTeam(
      { ...target, repository: destination },
      event,
      server,
      marker,
      (repo, args, extra) => {
        assert.ok(!args.join(' ').includes(marker));
        if (extra) {
          authenticated++;
          assert.ok(extra.TEMRAX_FETCH_HEADER);
          assert.ok(args.includes('fetch'));
          const start = args.indexOf('fetch');
          const local = args
            .slice(start)
            .map((value) => (value.startsWith('https:') ? source : value));
          return git(repo.repository, local);
        }
        return git(repo.repository, args);
      },
    );
    assert.equal(authenticated, 1);
  };
  const offline = join(f.repository, '..', 'offline');
  mkdirSync(offline);
  assert.throws(() => download(offline, join(offline, 'absent')), {
    reason: 'fetch_failed',
    message: 'fetch_failed',
  });
  assert.ok(existsSync(join(offline, '.git')));
  download(folder, f.repository);
  assert.equal(git(folder, ['rev-parse', 'HEAD']), f.commit);
  for (const root of [offline, folder]) {
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const bytes = readFileSync(join(entry.parentPath, entry.name));
      assert.ok(
        !bytes.includes(marker) &&
          !bytes.includes(Buffer.from('x-access-token:' + marker).toString('base64')),
      );
    }
    assert.doesNotMatch(
      git(root, ['config', '--local', '--list']),
      /absent-from-command|http\.|credential/iu,
    );
  }
  assert.deepEqual(await untrustedConfigurationKeys(target), []);
  assert.equal(git(folder, ['remote', 'get-url', 'origin']), server + '/owner/project.git');
  assert.equal(await teamBase(target, event), f.base);
  const judged = await f.check(undefined, { GITHUB_WORKSPACE: folder, GITHUB_TOKEN: marker });
  assert.equal(judged.outcome, 'passed', JSON.stringify(judged));
  assert.equal(readFileSync(join(folder, 'target/calls'), 'utf8').trim(), 'original false');
  assert.throws(f.calls);
  assert.ok(!readFileSync(f.summary, 'utf8').includes(marker));
  assert.ok(!f.output.stderr.includes(marker));
});

test('queue, manual and pull bindings discard unused prose wherever it appears', () => {
  const commit = 'a'.repeat(40);
  const repository = 'org/app';
  const prose = 'Docs: ' + examplePackage;
  const group = { head_sha: commit, base_sha: 'b'.repeat(40), base_ref: 'refs/heads/main' };
  const pull = { base: { ref: 'main' }, head: { sha: commit } };
  for (const [event, payload] of [
    [
      'pull_request',
      { pull_request: { ...pull, body: prose, title: prose, labels: [{ name: prose }] } },
    ],
    ['merge_group', { merge_group: { ...group, head_commit: { message: prose + ' (#42)' } } }],
    ['workflow_dispatch', { inputs: { note: prose } }],
  ] as const) {
    const env = { GITHUB_SHA: commit, GITHUB_REPOSITORY: repository, GITHUB_EVENT_NAME: event };
    const input = { ...payload, repository: { full_name: repository, description: prose } };
    const read = (value: unknown) => teamEvent(env, () => JSON.stringify(value));
    const state = read(input);
    assert.equal(state.commit, commit);
    assert.equal(state.repository, repository);
    assert.ok(!JSON.stringify(state).includes(prose));
    assert.deepEqual(
      read({ ...input, other: { description: prose, nested: [{ text: prose }] } }),
      state,
    );
    assert.throws(
      () => read({ ...input, repository: { ...input.repository, full_name: 'org/other' } }),
      { reason: 'state_mismatch' },
    );
    assert.throws(
      () =>
        teamEvent(env, () =>
          JSON.stringify(input).replace('"description":', '"description":"plain","description":'),
        ),
      { reason: 'state_mismatch' },
    );
  }
});
