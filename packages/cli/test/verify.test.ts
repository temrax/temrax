// `temrax verify` end to end on an invented project (REQ-CORE-005 verify part): the option
// allow-list of each operation with its case pairs, the contract file read exactly, the rules taken
// from the base and never from the candidate (claim 11), and a whole `plan`, `approve`, `run`
// through the installed adapter, the supervisor and the slots, with the result read back by the
// telemetry source (REQ-VERIFY-021). No network, no port; every name and value is invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { readTelemetryRecord, verifyResultSource } from '@temrax/telemetry';
import { parseVerifyResult } from '@temrax/schema/verify-result';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { MAXIMUM_CONTRACT_BYTES } from '../src/verify.ts';
import { gitPath, makeWorld, type World } from './support/world.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

const passing =
  "import test from 'node:test';\ntest('adds', () => {});\ntest('keeps', () => {});\n";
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

interface VerifyWorld extends World {
  readonly contract: string;
  readonly state: string;
  line(): Record<string, any>;
  shared(): string[];
}

function verifyWorld(
  t: TestContext,
  config: unknown = { schemaVersion: 4 },
  candidateFiles: Record<string, string> = PROJECT,
): VerifyWorld {
  const world = makeWorld(t, { config, candidateFiles });
  const contract = world.file('contract.json', JSON.stringify(CONTRACT));
  return {
    ...world,
    contract,
    state: join(world.home, '.temrax', 'state', 'verify'),
    line: () => JSON.parse(world.lines.at(-1)!),
    shared: () => [
      '--repository',
      world.repository,
      '--base',
      world.base,
      '--contract',
      contract,
      '--git',
      gitPath(),
    ],
  };
}

const APPROVE = ['--approver-profile', 'example-architect', '--evidence', 'package.json:1'];

test(
  'verify takes one of its operations, each with its own options',
  helperOptions(),
  async (t) => {
    const world = verifyWorld(t);
    for (const line of [['verify'], ['verify', 'check'], ['verify', '--repository', world.root]]) {
      assert.equal(await run(line, world.host), EXIT.refused, line.join(' '));
      assert.equal(world.line().refusal, 'invalid_option');
    }
    // `run` takes no approver, `plan` no approval.
    for (const [operation, extra] of [
      ['run', APPROVE],
      ['plan', ['--approval', 'a'.repeat(64)]],
    ] as const) {
      assert.equal(await run(['verify', operation, ...world.shared(), ...extra], world.host), 3);
      assert.equal(world.line().refusal, 'invalid_option');
    }
    assert.equal(existsSync(world.state), false, 'nothing is written before the line is accepted');
  },
);

test(
  'claim 8 at the command line: each invalid line is refused, its valid twin plans',
  helperOptions(),
  async (t) => {
    const world = verifyWorld(t);
    const base = world.shared();
    const swap = (name: string, value: string) => {
      const line = [...base];
      line[line.indexOf(name) + 1] = value;
      return line;
    };
    const without = (name: string) => {
      const line = [...base];
      line.splice(line.indexOf(name), 2);
      return line;
    };
    const refused: [readonly string[], string][] = [
      [[...base, '--unknown', 'x'], 'invalid_option'],
      [[...base, 'positional'], 'invalid_option'],
      [[...base, `--node=${process.execPath}`], 'invalid_option'],
      [[...base, '--base', world.base], 'invalid_option'],
      [without('--repository'), 'missing_option'],
      [without('--base'), 'missing_option'],
      [without('--contract'), 'missing_option'],
      [swap('--repository', 'relative/folder'), 'invalid_option'],
      [swap('--base', world.base.slice(0, 12)), 'invalid_option'],
      [swap('--base', world.base.toUpperCase()), 'invalid_option'],
      [swap('--base', 'HEAD'), 'invalid_option'],
      [[...base, '--python', join(world.root, 'missing-python')], 'invalid_option'],
      [[...base, '--node', world.root], 'invalid_option'],
      [[...base, '--git'], 'invalid_option'],
    ];
    for (const [line, code] of refused) {
      assert.equal(
        await run(['verify', 'plan', ...line], world.host),
        EXIT.refused,
        line.join(' '),
      );
      assert.equal(world.line().refusal, code, line.join(' '));
    }
    assert.equal(existsSync(world.state), false);
    // The valid twin plans the invented project.
    assert.equal(await run(['verify', 'plan', ...base], world.host), EXIT.passed);
    const planned = world.line();
    assert.equal(planned.outcome, 'planned');
    assert.deepEqual(planned.plan.adapter, { name: 'node', version: 1 });
    assert.deepEqual(
      planned.plan.groups.map((group: any) => [group.group, group.mandatory]),
      // The invented project has no compiler settings (no fixed step), and its unmapped files make
      // the selection unknown: the whole suite runs, and no approval may exclude it.
      [['node', 'unknown']],
    );
    assert.match(planned.scaffold, /^[0-9a-f]{64}$/u);
  },
);

test(
  'approve refuses an invalid approver, evidence, exclusion or growth basis',
  helperOptions(),
  async (t) => {
    const world = verifyWorld(t);
    const base = world.shared();
    const refused: [readonly string[], string][] = [
      [[...base], 'missing_option'],
      [[...base, '--approver-profile', 'example-architect'], 'missing_option'],
      [[...base, ...APPROVE.slice(0, 2), '--evidence', 'package.json'], 'invalid_option'],
      [[...base, ...APPROVE.slice(0, 2), '--evidence', 'package.json:0'], 'invalid_option'],
      [[...base, ...APPROVE.slice(0, 2), '--evidence', ':3'], 'invalid_option'],
      [[...base, ...APPROVE.slice(0, 2), '--evidence', 'a:99999999999'], 'invalid_option'],
      [
        [...base, '--approver-profile', 'Example', '--evidence', 'package.json:1'],
        'invalid_option',
      ],
      [[...base, ...APPROVE, '--growth-initial', 'f'.repeat(63)], 'invalid_option'],
      [[...base, ...APPROVE, '--growth-previous', 'G'.repeat(64)], 'invalid_option'],
      [[...base, ...APPROVE, '--exclude', 'example', '--exclude', 'example'], 'invalid_option'],
      [[...base, ...APPROVE, '--exclude', 'Node'], 'invalid_option'],
      // Read against the plan: a group the plan does not have, and a mandatory group.
      [[...base, ...APPROVE, '--exclude', 'example-group'], 'invalid_option'],
      [[...base, ...APPROVE, '--exclude', 'node'], 'invalid_option'],
    ];
    for (const [line, code] of refused) {
      assert.equal(
        await run(['verify', 'approve', ...line], world.host),
        EXIT.refused,
        line.join(' '),
      );
      assert.equal(world.line().refusal, code, line.join(' '));
    }
    // Nothing was stored under the approval ref.
    assert.throws(() =>
      execFileSync(
        gitPath(),
        ['-C', world.repository, 'rev-parse', '--verify', 'refs/temrax/approvals'],
        {
          stdio: 'ignore',
        },
      ),
    );
  },
);

test(
  'the contract file is read exactly: a file, bounded, UTF-8, a contract head',
  helperOptions(),
  async (t) => {
    const world = verifyWorld(t);
    const plan = (path: string) =>
      run(
        ['verify', 'plan', ...world.shared().slice(0, 4), '--contract', path, '--git', gitPath()],
        world.host,
      );
    const text = JSON.stringify(CONTRACT);
    const cases: [string, string | Buffer, string][] = [
      ['kind.json', JSON.stringify({ ...CONTRACT, kind: 'plan-approval' }), 'contract_refused'],
      ['extra.json', JSON.stringify({ ...CONTRACT, note: 'example' }), 'contract_refused'],
      ['version.json', JSON.stringify({ ...CONTRACT, schemaVersion: 2 }), 'contract_refused'],
      ['package.json', JSON.stringify({ ...CONTRACT, package: '../up' }), 'contract_refused'],
      ['partial.json', text.slice(0, -3), 'contract_refused'],
      ['latin.json', Buffer.from([0x7b, 0xe9, 0x7d]), 'contract_refused'],
      ['bom.json', '﻿' + text, 'contract_refused'],
      [
        'large.json',
        text.replace('{', '{' + ' '.repeat(MAXIMUM_CONTRACT_BYTES)),
        'contract_refused',
      ],
    ];
    for (const [name, content, code] of cases) {
      const path = join(world.root, 'contracts', name);
      mkdirSync(join(world.root, 'contracts'), { recursive: true });
      writeFileSync(path, content);
      assert.equal(await plan(path), EXIT.refused, name);
      assert.equal(world.line().refusal, code, name);
    }
    assert.equal(await plan(join(world.root, 'contracts')), EXIT.refused);
    assert.equal(world.line().refusal, 'contract_unreadable');
    assert.equal(await plan(join(world.root, 'contracts', 'missing.json')), EXIT.refused);
    assert.equal(world.line().refusal, 'contract_unreadable');
    // The valid twin, written with white space, is read.
    const valid = join(world.root, 'contracts', 'valid.json');
    writeFileSync(valid, JSON.stringify(CONTRACT, null, 2) + '\n');
    assert.equal(await plan(valid), EXIT.passed);
  },
);

test(
  'plan, approve and run: a green run and its result read by telemetry',
  helperOptions(),
  async (t) => {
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
        context: {},
      },
    );
    const [event] = lines.map((line) => JSON.parse(line));
    assert.equal(event.kind, 'verification_outcome');
    assert.deepEqual(event.source, {
      adapter: 'verify-result',
      adapterVersion: 2,
      formatVersion: '1',
    });
    assert.deepEqual(
      [event.payload.status, event.payload.complete, event.payload.candidate],
      ['passed', true, world.candidate],
    );
    // The evidence store holds the same bytes under their digest.
    assert.equal(
      readFileSync(
        join(world.state, 'evidence', ran.recorded.slice(0, 2), ran.recorded),
      ).toString(),
      bytes.toString(),
    );
  },
);

test(
  'a run under an approval the store does not hold is blocked and recorded; required blocks',
  helperOptions(),
  async (t) => {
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
    assert.deepEqual([result.plan.bound, result.gateValid], [false, false]);
    // Nothing ran: the repository's journal folder holds no run.
    const [folder, ...others] = readdirSync(join(world.state, 'journal'));
    assert.deepEqual(others, []);
    assert.deepEqual(readdirSync(join(world.state, 'journal', folder!)), []);
  },
);

test(
  'a base whose configuration the loader refuses stops the plan; nothing is planned',
  helperOptions(),
  async (t) => {
    const world = verifyWorld(t, { schemaVersion: 4, evidence: { stack: { adapter: 'Node' } } });
    assert.equal(await run(['verify', 'plan', ...world.shared()], world.host), EXIT.domainBlocked);
    const line = world.line();
    assert.deepEqual(
      [line.outcome, line.stage, line.reason],
      ['blocked', 'plan', 'configuration_refused'],
    );
    // An adapter this installation does not have is refused by name, before any adapter runs.
    const other = verifyWorld(t, { schemaVersion: 4, evidence: { stack: { adapter: 'example' } } });
    assert.equal(await run(['verify', 'plan', ...other.shared()], other.host), EXIT.domainBlocked);
    assert.equal(other.line().reason, 'adapter_unknown');
    // A CI-artifact store belongs to the CI adapter's shard command.
    const ci = verifyWorld(t, {
      schemaVersion: 4,
      evidence: { store: { destination: 'ci-artifact' } },
    });
    assert.equal(await run(['verify', 'plan', ...ci.shared()], ci.host), EXIT.domainBlocked);
    assert.equal(ci.line().reason, 'store_unsupported');
    // Required check kinds the configured adapter has no part for are refused, never dropped.
    const python = verifyWorld(t, {
      schemaVersion: 4,
      evidence: { stack: { adapter: 'python', checks: ['lint'] } },
    });
    assert.equal(
      await run(['verify', 'plan', ...python.shared()], python.host),
      EXIT.domainBlocked,
    );
    assert.deepEqual(
      [python.line().reason, python.line().detail],
      ['checks_unsupported', { checks: ['lint'] }],
    );
  },
);

test(
  'a repository configuration that could steer Git stops the plan before Git reads anything else',
  helperOptions(),
  async (t) => {
    const world = verifyWorld(t);
    execFileSync(gitPath(), ['-C', world.repository, 'config', 'core.pager', 'example-pager']);
    assert.equal(await run(['verify', 'plan', ...world.shared()], world.host), EXIT.domainBlocked);
    const line = world.line();
    assert.deepEqual([line.reason, line.detail.keys], ['unsafe_git_configuration', ['core.pager']]);
  },
);

test(
  'claim 11: the configuration of the candidate steers neither the plan nor the run',
  helperOptions(),
  async (t) => {
    // The candidate asks for a static check and an observing run; the base (required, no check)
    // decides, and a change of rules together with product code is refused at admission.
    const world = verifyWorld(
      t,
      { schemaVersion: 4, evidence: { verify: { effectLevel: 'required' } } },
      {
        ...PROJECT,
        'temrax.config.json': JSON.stringify({
          schemaVersion: 4,
          evidence: { verify: { effectLevel: 'observing' }, stack: { checks: ['lint'] } },
        }),
      },
    );
    assert.equal(await run(['verify', 'plan', ...world.shared()], world.host), EXIT.passed);
    assert.deepEqual(world.line().plan.checks, []);
    assert.equal(await run(['verify', 'approve', ...world.shared(), ...APPROVE], world.host), 0);
    const approval = world.line().approval;
    const line = ['verify', 'run', ...world.shared(), '--approval', approval];
    assert.equal(await run(line, world.host), EXIT.domainBlocked);
    const ran = world.line();
    assert.deepEqual(
      [ran.outcome, ran.reason, ran.mode, ran.blocks, ran.admission.reason],
      ['blocked', 'unbound_plan', 'required', true, 'mixed_change'],
    );
    assert.deepEqual(ran.admission.rules, ['temrax.config.json']);
  },
);

test(
  'green runs of two repositories on one host do not disturb each other',
  helperOptions(),
  async (t) => {
    const first = verifyWorld(t);
    const second = verifyWorld(t);
    // One host: the second repository's commands share the first one's home and state.
    const host = { ...second.host, home: first.home };
    const green = async (world: VerifyWorld, on = world.host) => {
      assert.equal(await run(['verify', 'approve', ...world.shared(), ...APPROVE], on), 0);
      const approval = JSON.parse(world.lines.at(-1)!).approval;
      assert.equal(await run(['verify', 'run', ...world.shared(), '--approval', approval], on), 0);
      const ran = JSON.parse(world.lines.at(-1)!);
      return [ran.outcome, ran.reason, ran.stopped];
    };
    assert.deepEqual(await green(first), ['passed', null, null]);
    assert.deepEqual(await green(second, host), ['passed', null, null]);
    // And again in the first, after the second's green run.
    assert.deepEqual(await green(first), ['passed', null, null]);
  },
);
