// `temrax verify` end to end on an invented project: a whole `plan`, `approve`, `run` through the
// installed adapter, the supervisor and the slots, with the result read back by the telemetry source
// (REQ-VERIFY-021); a run under an approval the store does not hold; the rules taken from the base
// and never from the candidate (claim 11). The command lines are in verify.test.ts, the shared
// fixtures in support/verify.ts. No network, no port; every name and value is invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  readFileSync,
  readdirSync,
  existsSync,
  unlinkSync,
  mkdirSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { readTelemetryRecord, verifyResultSource } from '@temrax/telemetry';
import { parseVerifyResult } from '@temrax/schema/verify-result';
import { readPublishedApprovals, storeApproval } from '@temrax/verify';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { APPROVE, PROJECT, verifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';

test('a team run still needs an approval even when the candidate claims single-user mode', async (t) => {
  const world = verifyWorld(
    t,
    { schemaVersion: 5, ...teamProject },
    {
      ...PROJECT,
      'temrax.config.json': JSON.stringify({ schemaVersion: 5 }),
    },
  );
  assert.equal(await run(['verify', 'run', ...world.shared()], world.host), EXIT.refused);
  assert.equal(world.line().refusal, 'missing_option');
});

test('a full run cannot omit known failures without approval', async (t) => {
  const world = verifyWorld(t);
  const args = ['verify', 'run', ...world.shared(), '--known-failing', 'a'.repeat(64)];
  assert.equal(await run(args, world.host), EXIT.refused);
  assert.equal(world.line().refusal, 'missing_option');
});

test('plan, approve and run: a green run and its result read by telemetry', async (t) => {
  const world = verifyWorld(t);
  assert.equal(await run(['verify', 'plan', ...world.shared()], world.host), EXIT.passed);
  const planned = world.line();
  assert.equal(planned.plan.head, world.candidate);
  assert.equal(await run(['verify', 'approve', ...world.shared(), ...APPROVE], world.host), 0);
  const approved = world.line();
  assert.equal(approved.outcome, 'approved');
  assert.equal(approved.scaffold, planned.scaffold);
  assert.deepEqual(
    approved.decisions.map((entry: any) => [entry.group, entry.decision, entry.reason]),
    [['node', 'run', 'broad']],
  );
  assert.deepEqual(approved.growth, {
    initial: approved.scaffold,
    previous: null,
    decision: 'within',
    approver: false,
  });

  assert.equal(
    await run(['verify', 'run', ...world.shared(), '--approval', approved.approval], world.host),
    EXIT.passed,
  );
  const ran = world.line();
  assert.deepEqual(
    [ran.outcome, ran.reason, ran.mode, ran.blocks],
    ['passed', null, 'observing', false],
  );
  assert.equal(ran.reuse, 'tier_unqualified');
  assert.deepEqual(ran.counts, {
    obligations: 1,
    fresh: 1,
    reused: 0,
    passed: 1,
    failed: 0,
    blocked: 0,
    cases: 2,
  });
  assert.match(ran.green, /^[0-9a-f]{64}$/u);
  // The result file holds the recorded bytes; the telemetry source reads it as one outcome.
  const bytes = readFileSync(ran.resultFile);
  const result = parseVerifyResult(bytes.toString('utf8'));
  assert.equal(result.candidate, world.candidate);
  const lines = readTelemetryRecord(
    verifyResultSource,
    { bytes },
    {
      stream: 'operational',
      observedAt: '2030-01-01T00:00:00Z',
      context: { delivery: 'TOY.1' },
    },
  );
  const [event] = lines.map((line) => JSON.parse(line));
  assert.equal(event.kind, 'verification_outcome');
  assert.deepEqual(event.source, {
    adapter: 'verify-result',
    adapterVersion: 3,
    clientVersion: null,
    formatVersion: '1',
  });
  assert.deepEqual(
    [event.payload.status, event.payload.complete, event.payload.candidate],
    ['passed', true, world.candidate],
  );
  // The evidence store holds the same bytes under their digest.
  assert.equal(
    readFileSync(join(world.state, 'evidence', ran.recorded.slice(0, 2), ran.recorded)).toString(),
    bytes.toString(),
  );
});

test('a run under an approval the store does not hold is blocked and recorded; required blocks', async (t) => {
  const world = verifyWorld(t, {
    schemaVersion: 4,
    evidence: { verify: { effectLevel: 'required' } },
  });
  const line = ['verify', 'run', ...world.shared(), '--approval', 'e'.repeat(64)];
  assert.equal(await run(line, world.host), EXIT.domainBlocked);
  const ran = world.line();
  assert.deepEqual(
    [ran.outcome, ran.reason, ran.mode, ran.blocks, ran.stopped],
    ['blocked', 'unbound_plan', 'required', true, 'admission'],
  );
  assert.equal(ran.counts.obligations, 0);
  const result = parseVerifyResult(readFileSync(ran.resultFile, 'utf8'));
  assert.deepEqual(
    [result.plan.bound, result.gateValid, result.schemaVersion, result.reason],
    [false, false, 1, 'unbound_plan'],
  );
  // Nothing ran: the repository's journal folder holds no run.
  const [folder, ...others] = readdirSync(join(world.state, 'journal'));
  assert.deepEqual(others, []);
  assert.deepEqual(readdirSync(join(world.state, 'journal', folder!)), []);
});

// Model an approval from before the early guard. Use the actual plan, inventory and
// environment of this checkout. The same record construction must admit the unmixed twin.
async function priorApproval(world: ReturnType<typeof verifyWorld>) {
  const store = { repository: world.repository, git: gitPath(), ref: 'refs/temrax/approvals' };
  const { records } = await readPublishedApprovals(store);
  const contract = records.find((r) => r.kind === 'contract-head')!;
  const basePlan = records.find((r) => r.kind === 'base-plan')!;
  const scaffold = records.find((r) => r.kind === 'plan-scaffold')!;
  return storeApproval(store, {
    contract: contract.record,
    basePlan: basePlan.record,
    scaffold: scaffold.record,
    approval: {
      schemaVersion: 1,
      kind: 'plan-approval',
      mode: 'single-user',
      binding: scaffold.record.binding,
      scaffold: scaffold.digest,
      approver: { role: 'architect', profile: 'example-architect' },
      growth: { initial: scaffold.digest, previous: null, decision: 'within', approver: null },
      decisions: [
        {
          group: 'node',
          decision: 'run',
          reason: 'broad',
          evidence: [{ path: 'package.json', line: 1 }],
        },
      ],
      approvedAt: new Date().toISOString(),
    },
  });
}

test('claim 11: the configuration of the candidate steers neither the plan nor the run', async (t) => {
  const project = (paths: string[]) =>
    verifyWorld(
      t,
      {
        schemaVersion: 5,
        review: { required: [{ role: 'review', paths }] },
        evidence: { verify: { effectLevel: 'required' } },
      },
      {
        ...PROJECT,
        'temrax.config.json': JSON.stringify({
          schemaVersion: 4,
          evidence: { verify: { effectLevel: 'observing' }, stack: { checks: ['lint'] } },
        }),
      },
    );
  const rule = project(['other.ts']);
  assert.equal(await run(['verify', 'plan', ...rule.shared()], rule.host), EXIT.passed);
  assert.deepEqual(rule.line().plan.checks, []);
  assert.equal(
    await run(['verify', 'approve', ...rule.shared(), ...APPROVE], rule.host),
    EXIT.passed,
  );
  const valid = await priorApproval(rule);
  assert.equal(
    await run(['verify', 'run', ...rule.shared(), '--approval', valid], rule.host),
    EXIT.passed,
    JSON.stringify(rule.line()),
  );
  assert.equal(rule.line().mode, 'required');

  const world = project(['example.ts']);
  for (const args of [['plan'], ['approve', ...APPROVE]]) {
    assert.equal(await run(['verify', ...args, ...world.shared()], world.host), EXIT.domainBlocked);
    assert.deepEqual(world.line().admission, {
      outcome: 'refused',
      reason: 'mixed_change',
      rules: ['temrax.config.json'],
      product: ['example.ts'],
    });
  }
  // The full-selection path stores a counted scaffold but cannot run a mixed step.
  assert.equal(await run(['verify', 'run', ...world.shared()], world.host), EXIT.domainBlocked);
  assert.equal(world.line().admission.reason, 'mixed_change');
  const approval = await priorApproval(world);
  const line = ['verify', 'run', ...world.shared(), '--approval', approval];
  assert.equal(await run(line, world.host), EXIT.domainBlocked);
  const ran = world.line();
  assert.deepEqual(
    [ran.outcome, ran.reason, ran.mode, ran.blocks, ran.admission.reason],
    ['blocked', 'unbound_plan', 'required', true, 'mixed_change'],
  );
  assert.deepEqual(ran.admission.rules, ['temrax.config.json']);
  assert.equal(ran.counts.fresh, 0);
});

test('verify accepts a real CRLF clone and records the precise reason for a later refusal', async (t) => {
  const world = verifyWorld(t, {
    schemaVersion: 4,
    evidence: { verify: { effectLevel: 'required' } },
  });
  const clone = join(world.root, 'converted');
  const system = join(world.root, 'system.gitconfig');
  writeFileSync(system, '[core]\n autocrlf = true\n');
  for (const key of ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM']) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  delete process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_SYSTEM = system;
  process.env.GIT_CONFIG_GLOBAL = join(world.root, 'no-global');
  const git = (...args: string[]) =>
    execFileSync(gitPath(), args, {
      encoding: 'utf8',
    }).trim();
  git('clone', '--quiet', '--no-local', world.repository, clone);
  assert.match(
    git('-C', clone, 'config', '--show-scope', '--get', 'core.autocrlf'),
    /^system\s+true$/u,
  );
  assert.equal(git('-C', clone, 'rev-parse', 'HEAD'), world.candidate);
  assert.equal(git('-C', clone, 'status', '--porcelain'), '');
  assert.match(git('-C', clone, 'ls-files', '--eol', '--', 'test/a.test.mjs'), /^i\/lf\s+w\/crlf/u);
  const snapshot = () =>
    [
      ...git('-C', clone, 'ls-files', '-z').split('\0').filter(Boolean),
      '.git/config',
      '.git/index',
    ].map((path) => readFileSync(join(clone, path)));
  const before = snapshot();
  const args = world.shared();
  args[args.indexOf('--repository') + 1] = clone;
  assert.equal(await run(['verify', 'approve', ...args, ...APPROVE], world.host), EXIT.passed);
  const approval = world.line().approval;
  const verify = () => run(['verify', 'run', ...args, '--approval', approval], world.host);
  const file = join(clone, 'test/a.test.mjs');
  const checkedOut = readFileSync(file, 'utf8');
  assert.match(checkedOut, /\r\n/u);
  assert.equal(await verify(), EXIT.passed, JSON.stringify(world.line().admission));
  const clean = world.line();
  assert.equal(clean.outcome, 'passed');
  assert.ok(clean.green);
  assert.equal(clean.hint, undefined);
  assert.equal(clean.admission, null);
  assert.equal(git('-C', clone, 'rev-parse', 'HEAD'), world.candidate);
  const tree = git('-C', world.repository, 'rev-parse', 'HEAD^{tree}');
  const stored = parseVerifyResult(readFileSync(clean.resultFile, 'utf8'));
  assert.deepEqual(
    [stored.schemaVersion, stored.verdict, stored.candidate, stored.tree],
    [1, 'passed', world.candidate, tree],
  );
  assert.deepEqual(snapshot(), before);

  assert.equal(git('-C', clone, 'status', '--porcelain'), '');
  const mixed = checkedOut.replace('\r\n', '\n');
  assert.match(mixed, /\r\n/u);
  writeFileSync(file, mixed);
  git('-C', clone, 'add', '--', 'test/a.test.mjs');
  assert.equal(git('-C', clone, 'status', '--porcelain'), '');
  assert.equal(await verify(), EXIT.passed, JSON.stringify(world.line().admission));
  assert.equal(readFileSync(file, 'utf8'), mixed);
  for (const [changed, reason] of [
    [mixed, 'dirty_tree_line_endings'],
    ['// changed\r\n' + checkedOut, 'dirty_tree'],
  ] as const) {
    if (changed === mixed) git('-C', clone, 'config', 'core.autocrlf', 'false');
    else writeFileSync(file, changed);
    assert.equal(await verify(), EXIT.domainBlocked);
    if (changed === mixed) git('-C', clone, 'config', '--unset', 'core.autocrlf');
    const refused = world.line();
    const bytes = readFileSync(refused.resultFile);
    const saved = parseVerifyResult(bytes.toString('utf8'));
    assert.deepEqual(
      [saved.candidate, saved.base, saved.tree],
      [world.candidate, world.base, tree],
    );
    assert.deepEqual(
      readFileSync(join(world.state, 'evidence', refused.recorded.slice(0, 2), refused.recorded)),
      bytes,
    );
    const outcomes = readTelemetryRecord(
      verifyResultSource,
      { bytes },
      { stream: 'operational', observedAt: '2030-01-01T00:00:00Z', context: { delivery: 'TOY.1' } },
    );
    assert.equal(outcomes.length, 1);
    const observed = JSON.parse(outcomes[0]!);
    assert.deepEqual(
      [observed.kind, observed.source.formatVersion, observed.payload.status],
      ['verification_outcome', '2', 'blocked'],
    );
    assert.deepEqual(
      [refused.admission.reason, refused.reason, saved.reason],
      [reason, reason, reason],
    );
    assert.deepEqual(
      [saved.schemaVersion, saved.verdict, saved.plan.bound, refused.green],
      [2, 'blocked', false, null],
    );
    assert.deepEqual(refused.obligations, []);
    assert.equal(refused.stopped, 'admission');
    assert.doesNotMatch(JSON.stringify(refused), /git clone -c core\.autocrlf=false/u);
    if (reason === 'dirty_tree_line_endings')
      assert.match(refused.hint, /Line endings.*git ls-files --eol/u);
    else assert.match(refused.hint, /staged, modified and untracked/u);
  }
  assert.equal(
    await run(['verify', 'approve', ...world.shared(), ...APPROVE], world.host),
    EXIT.passed,
  );
  assert.equal(
    await run(
      ['verify', 'run', ...world.shared(), '--approval', world.line().approval],
      world.host,
    ),
    EXIT.passed,
  );
  assert.equal(world.line().outcome, 'passed', JSON.stringify(world.line().admission));
  assert.equal(world.line().hint, undefined);
  assert.deepEqual(world.line().counts, clean.counts);
});

test('two first runs keep a new Node project clean and foreign files still block admission', async (t) => {
  const w = verifyWorld(t, { schemaVersion: 7, evidence: { verify: { effectLevel: 'required' } } });
  const status = () =>
    execFileSync(
      gitPath(),
      ['-C', w.repository, 'status', '--porcelain', '--untracked-files=all', '--ignored'],
      { encoding: 'utf8' },
    ).trimEnd();
  const verify = () =>
    run(
      ['verify', 'run', '--repository', w.repository, '--base', w.base, '--git', gitPath()],
      w.host,
    );
  const exclude = () => readFileSync(join(w.repository, '.git', 'info', 'exclude'), { flag: 'r' });
  const original = existsSync(join(w.repository, '.git', 'info', 'exclude')) ? exclude() : null;
  assert.equal(status(), '');
  for (let i = 0; i < 2; i++) {
    assert.equal(await verify(), EXIT.passed, w.lines.at(-1));
    assert.equal(w.line().outcome, 'passed');
    assert.equal(w.line().counts.cases, 2);
    assert.match(w.line().green, /^[a-f0-9]{64}$/u);
    assert.equal(status(), '');
    assert.equal(existsSync(join(w.repository, '.temrax')), false);
    assert.equal(readFileSync(join(w.repository, '.gitignore'), 'utf8'), '');
    assert.deepEqual(
      existsSync(join(w.repository, '.git', 'info', 'exclude')) ? exclude() : null,
      original,
    );
  }
  for (const path of ['notes.txt', '.temrax/reports/node.xml']) {
    const foreign = join(w.repository, path);
    mkdirSync(dirname(foreign), { recursive: true });
    writeFileSync(foreign, 'foreign');
    assert.equal(status(), '?? ' + path);
    assert.equal(await verify(), EXIT.domainBlocked);
    const answer = w.line();
    assert.deepEqual(answer.admission, { outcome: 'refused', reason: 'dirty_tree' });
    assert.equal(answer.reason, 'dirty_tree');
    assert.doesNotMatch(JSON.stringify(answer), /git clone -c core\.autocrlf=false/u);
    assert.equal(answer.stopped, 'admission');
    assert.deepEqual(answer.obligations, []);
    assert.equal(answer.green, null);
    const saved = parseVerifyResult(readFileSync(answer.resultFile, 'utf8'));
    assert.deepEqual(
      [saved.verdict, saved.reason, saved.plan.bound, saved.gateValid, saved.schemaVersion],
      ['blocked', 'dirty_tree', false, false, 2],
    );
    assert.equal(readFileSync(foreign, 'utf8'), 'foreign');
    assert.equal(status(), '?? ' + path);
    unlinkSync(foreign);
  }
});
