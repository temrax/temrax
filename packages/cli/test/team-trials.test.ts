import assert from 'node:assert/strict';
import { verifyRules } from '../src/commands/team.ts';
import { summary } from '../src/commands/team-summary.ts';
import { teamEvent } from '@temrax/vcs-github';
import { readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { gitPath } from './support/world.ts';
import { git } from './support/gate-world.ts';
import { command, configuration, PASSED } from './support/test-command.ts';
import { project, fixture } from './support/team-runner.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('initial setup and manual trials run without the protected workflow source', async (t) => {
  const f = fixture(t, undefined, project('workflow-queue', 'setup'));
  const extra = { GITHUB_WORKFLOW_REF: 'change' };
  assert.equal((await f.check(undefined, extra)).trial, 'setup');
  assert.match(readFileSync(f.summary, 'utf8'), /Setup trial:.*commands of this pull request/u);
  assert.deepEqual(f.calls(), ['setup false']);
  const manual = await f.check({}, { ...extra, GITHUB_EVENT_NAME: 'workflow_dispatch' });
  assert.equal(manual.outcome, 'passed', JSON.stringify(manual));
  assert.equal(manual.trial, 'manual');
  assert.deepEqual(f.calls(), ['setup false', 'setup false']);
  assert.match(
    readFileSync(f.summary, 'utf8'),
    /Run by hand: this run does not count for any merge\./u,
  );
  const failing = fixture(t, project('workflow-pr', 'fails'));
  const dispatch = { GITHUB_EVENT_NAME: 'workflow_dispatch' };
  const trial = await failing.check({}, dispatch);
  assert.equal(trial.reason, 'red_evidence');
  assert.equal(trial.trial, 'manual');
  assert.equal(trial.base, failing.commit);
  assert.ok(failing.calls().includes('fails false'));
  const another = git(failing.repository, [
    'commit-tree',
    git(failing.repository, ['write-tree']),
    '-p',
    failing.base,
    '-m',
    'Same content',
  ]);
  const starts = failing.calls();
  assert.equal(
    (await failing.check({}, { ...dispatch, GITHUB_SHA: another })).reason,
    'state_mismatch',
  );
  assert.deepEqual(failing.calls(), starts);
});
test('an unreadable deleted path affects only manual notices', async (t) => {
  const f = fixture(t, project('workflow-pr'));
  const repo = f.repository;
  const blob = git(repo, ['hash-object', '-w', '--stdin'], 'old');
  const tree = git(repo, ['mktree'], '100644 blob ' + blob + '\t"\\377"\n');
  const parent = git(repo, ['commit-tree', tree, '-m', 'Old name']);
  const commit = git(repo, [
    'commit-tree',
    git(repo, ['write-tree']),
    '-p',
    parent,
    '-m',
    'Remove old name',
  ]);
  git(repo, ['switch', '--detach', commit]);
  const result = await f.check({}, { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_SHA: commit });
  assert.equal(result.outcome, 'passed', JSON.stringify(result));
  assert.equal(result.trial, 'manual');
  assert.deepEqual(result.notices, []);
  assert.deepEqual(f.calls(), ['original false']);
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

test('an earlier pass and its report cannot stand in for a missing report on the same commit', async (t) => {
  const f = fixture(t, project('workflow-pr', 'refresh'));
  const flag = join(f.repository, 'target', 'no-report');
  const report = join(f.repository, 'target', 'test.xml');
  assert.equal((await f.check()).outcome, 'passed');
  assert.equal(readFileSync(report, 'utf8'), PASSED);
  writeFileSync(flag, '');
  const stale = await f.check();
  assert.equal(stale.reason, 'no_results', JSON.stringify(stale));
  assert.ok(!existsSync(report));
  unlinkSync(flag);
  assert.equal((await f.check()).outcome, 'passed');
  assert.deepEqual(f.calls(), Array(3).fill('refresh false'));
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
      async (_host, _repo, _base, _contract, program, _check, write) => {
        assert.equal(program, process.execPath);
        write?.(
          JSON.stringify({
            reason: 'inventory_missing',
            hint: 'Check the selected tests.',
            detail: { step: 'collect' },
          }),
        );
        return null;
      },
    );
  const missing = await trial();
  assert.equal(missing.reason, 'missing_python');
  summary(f.summary, f.commit, f.base, { outcome: 'blocked', ...missing });
  const create = process.platform === 'win32' ? 'python -m venv .venv' : 'python3 -m venv .venv';
  assert.equal(
    missing.hint,
    `Activate a trusted Python virtual environment with pytest (or create an ignored one in this checkout with "${create}").`,
  );
  assert.ok(readFileSync(f.summary, 'utf8').includes(missing.hint));
  const result = await trial(process.execPath);
  assert.equal(result.reason, 'inventory_missing');
  summary(f.summary, f.commit, f.base, { outcome: 'blocked', ...result });
  const text = readFileSync(f.summary, 'utf8');
  assert.match(text, /Check the selected tests\. \(inventory_missing\)/u);
  assert.match(text, /collect/u);
});
