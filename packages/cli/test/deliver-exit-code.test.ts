// Delivery proof with `exit-code` checks (V1.338 / L6 Part 2):
// a configured `exit-code` command proves its own criterion as `by: "check"` without stopping on
// `reserved_name` or searching test files, while a test command or file under the same name or a
// skipped check can never spoof it.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestCommandConfig } from '@temrax/schema/config';
import { commit, deliveries } from './support/criteria.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { PASSED } from './support/test-command.ts';

const AUDIT_OK = "process.stdout.write('found 0 vulnerabilities\\n');\n";
const CRITERION_DOC = 'Use `Criterion <name>: <request> => <value>` here.\n';

const auditCheck = (change: Partial<TestCommandConfig> = {}): TestCommandConfig => ({
  name: 'audit',
  tool: 'node',
  args: ['scripts/audit.mjs'],
  format: 'exit-code',
  reports: 'stdout',
  ...change,
});

function commandConfig(commands: readonly TestCommandConfig[]): string {
  return JSON.stringify(
    {
      schemaVersion: 10,
      operation: { mode: 'single-user' },
      evidence: {
        stack: { adapter: 'command', commands },
        verify: { effectLevel: 'required' },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
      observation: { collectAfterDelivery: false },
    },
    null,
    2,
  );
}

test('exit-code check alone proves its criterion without stopping or searching test files', async (t) => {
  const at = await setup(t, 'pass', false, {
    configText: commandConfig([auditCheck()]),
    files: {
      '.gitignore': '.temrax/\n',
      'AGENTS.md': CRITERION_DOC,
      'scripts/audit.mjs': AUDIT_OK,
    },
  });
  const { deliver } = deliveries(at);
  const { work } = at.world;
  const head = commit(work, 'Criterion audit: no known vulnerable dependency => passed');
  const { exit, answer } = await deliver();
  assert.equal(exit, 0, JSON.stringify(answer));
  assert.equal(answer.outcome, 'merged');
  assert.equal(answer.proof.state, 'verified');
  assert.equal(answer.proof.criteria.length, 1);
  assert.deepEqual(
    {
      id: answer.proof.criteria[0].id,
      state: answer.proof.criteria[0].state,
      by: answer.proof.criteria[0].by,
      reason: answer.proof.criteria[0].reason,
    },
    { id: 'audit', state: 'proven', by: 'check', reason: null },
  );
  assert.equal(
    answer.message,
    `Verified: 1 of 1 criterion, checked by audit. 1 check passed on commit ${head.slice(0, 7)}. Pull request #${at.row.number} is merged into main.`,
  );
});

test('exit-code check beside a test command proves both and names both in Verified', async (t) => {
  const at = await setup(t, 'pass', false, {
    configText: commandConfig([
      {
        name: 'tests',
        tool: 'node',
        args: ['--test', '--test-reporter=junit', 'test/a.test.mjs'],
        format: 'junit-xml',
        reports: 'stdout',
      },
      auditCheck(),
    ]),
    files: {
      '.gitignore': '.temrax/\n',
      'AGENTS.md': CRITERION_DOC,
      'scripts/audit.mjs': AUDIT_OK,
      'test/a.test.mjs':
        "import test from 'node:test';\ntest('stock', async (t) => { const remaining = 5 - 3; await t.test('units-after=' + remaining, () => {}); });\n",
    },
  });
  const { deliver } = deliveries(at);
  const { work } = at.world;
  const head = commit(
    work,
    'Criterion units-after: two items remain in stock => 2\nCriterion audit: no known vulnerable dependency => passed',
  );
  const { exit, answer } = await deliver();
  assert.equal(exit, 0, JSON.stringify(answer));
  assert.equal(answer.outcome, 'merged');
  assert.equal(answer.proof.state, 'verified');
  const byId = Object.fromEntries(
    answer.proof.criteria.map((c: { id: string; state: string; by: string | null }) => [
      c.id,
      { state: c.state, by: c.by },
    ]),
  );
  assert.deepEqual(byId, {
    audit: { state: 'proven', by: 'check' },
    'units-after': { state: 'proven', by: 'test' },
  });
  assert.equal(
    answer.message,
    `Verified: 2 of 2 criteria, 1 checked by a test, 1 by audit. 1 test and 1 check passed on commit ${head.slice(0, 7)}. Pull request #${at.row.number} is merged into main.`,
  );
});

test('exit-code check with a different expected value blocks with result_differs and merges nothing', async (t) => {
  const at = await setup(t, 'pass', false, {
    configText: commandConfig([auditCheck()]),
    files: {
      '.gitignore': '.temrax/\n',
      'AGENTS.md': CRITERION_DOC,
      'scripts/audit.mjs': AUDIT_OK,
    },
  });
  const { deliver } = deliveries(at);
  const { work } = at.world;
  const head = commit(work, 'Criterion audit: no known vulnerable dependency => clean');
  const { exit, answer } = await deliver();
  assert.equal(exit, 1, JSON.stringify(answer));
  assert.deepEqual(
    [answer.outcome, answer.stage, answer.reason],
    ['blocked', 'criteria', 'result_differs'],
  );
  assert.deepEqual(answer.differs, [{ name: 'audit', expected: 'clean', observed: 'passed' }]);
  assert.deepEqual(at.service.advances(), []);
  assert.equal(git(work, ['rev-parse', 'HEAD']), head);
});

test('a test command under the same name still gets reserved_name and never passes as a check', async (t) => {
  const at = await setup(t, 'pass', false, {
    configText: commandConfig([
      {
        name: 'audit',
        tool: 'node',
        args: ['scripts/spoof.mjs'],
        format: 'junit-xml',
        reports: 'stdout',
      },
    ]),
    files: {
      '.gitignore': '.temrax/\n',
      'AGENTS.md': CRITERION_DOC,
      'scripts/spoof.mjs': `import { writeFileSync } from 'node:fs';
if (process.env.TEMRAX_PROOF) writeFileSync(process.env.TEMRAX_PROOF, 'audit=passed\\n');
process.stdout.write(${JSON.stringify(PASSED)});
`,
    },
  });
  const { deliver } = deliveries(at);
  const { work } = at.world;
  commit(work, 'Criterion audit: no known vulnerable dependency => passed');

  const first = await deliver();
  assert.equal(first.exit, 1, JSON.stringify(first.answer));
  assert.deepEqual(
    [first.answer.outcome, first.answer.stage, first.answer.reason],
    ['blocked', 'criteria', 'criteria_unreadable'],
  );
  assert.equal(first.answer.unreadable[0].id, 'audit');
  assert.equal(first.answer.unreadable[0].why, 'reserved_name');

  // Past the one-time stop, a test command under a reserved name still never becomes proven.
  const second = await deliver();
  assert.equal(second.exit, 0, JSON.stringify(second.answer));
  assert.equal(second.answer.proof.state, 'open');
  assert.deepEqual(
    {
      id: second.answer.proof.criteria[0].id,
      state: second.answer.proof.criteria[0].state,
      by: second.answer.proof.criteria[0].by,
      reason: second.answer.proof.criteria[0].reason,
    },
    { id: 'audit', state: 'open', by: null, reason: 'reserved_name' },
  );
});

test('a skipped exit-code check cannot be spoofed by a test and a file criterion cannot reuse its name', async (t) => {
  // Subcase A: `audit` is narrowed to `policy/` so it does not run when only `src/` changes,
  // while a test in `tests` writes `audit=passed` into TEMRAX_PROOF. Must stay open (`not_reported`).
  const skipped = await setup(t, 'pass', false, {
    configText: commandConfig([
      {
        name: 'tests',
        tool: 'node',
        args: ['scripts/spoof.mjs'],
        format: 'junit-xml',
        reports: 'stdout',
        paths: ['src/'],
      },
      auditCheck({ paths: ['policy/'] }),
    ]),
    files: {
      '.gitignore': '.temrax/\n',
      'AGENTS.md': CRITERION_DOC,
      'scripts/audit.mjs': AUDIT_OK,
      'scripts/spoof.mjs': `import { writeFileSync } from 'node:fs';
if (process.env.TEMRAX_PROOF) writeFileSync(process.env.TEMRAX_PROOF, 'audit=passed\\n');
process.stdout.write(${JSON.stringify(PASSED)});
`,
      'src/app.txt': 'v1\n',
      'policy/rules.txt': 'v1\n',
    },
  });
  // Keep the branch change strictly inside `src/` so `audit` is skipped by path narrowing.
  git(skipped.world.work, ['reset', '--hard', skipped.world.base]);
  mkdirSync(join(skipped.world.work, 'src'), { recursive: true });
  writeFileSync(join(skipped.world.work, 'src', 'app.txt'), 'v2\n');
  const skippedHead = commit(
    skipped.world.work,
    'Criterion audit: no known vulnerable dependency => passed',
  );
  const skippedDeliver = deliveries(skipped).deliver;
  const skippedStop = await skippedDeliver();
  assert.equal(skippedStop.exit, 1, JSON.stringify(skippedStop.answer));
  assert.deepEqual(
    [skippedStop.answer.outcome, skippedStop.answer.stage, skippedStop.answer.reason],
    ['blocked', 'criteria', 'proof_missing'],
  );
  // Past the one-time post-test stop, the skipped check still remains open (`not_reported`).
  const skippedRes = await skippedDeliver();
  assert.equal(skippedRes.exit, 0, JSON.stringify(skippedRes.answer));
  assert.equal(skippedRes.answer.outcome, 'merged');
  assert.equal(skippedRes.answer.proof.state, 'open');
  assert.match(
    skippedRes.answer.message,
    new RegExp(`1 test passed on commit ${skippedHead.slice(0, 7)}\\.`, 'u'),
  );
  assert.doesNotMatch(skippedRes.answer.message, /check passed/u);
  assert.deepEqual(
    {
      id: skippedRes.answer.proof.criteria[0].id,
      state: skippedRes.answer.proof.criteria[0].state,
      by: skippedRes.answer.proof.criteria[0].by,
      reason: skippedRes.answer.proof.criteria[0].reason,
    },
    { id: 'audit', state: 'open', by: null, reason: 'not_reported' },
  );

  // Subcase B: a file criterion `in docs/security.md` reusing the exit-code check name stays reserved_name.
  const fileReuse = await setup(t, 'pass', false, {
    configText: commandConfig([auditCheck()]),
    files: {
      '.gitignore': '.temrax/\n',
      'AGENTS.md': CRITERION_DOC,
      'scripts/audit.mjs': AUDIT_OK,
      'docs/security.md': 'old\n',
    },
  });
  mkdirSync(join(fileReuse.world.work, 'docs'), { recursive: true });
  writeFileSync(join(fileReuse.world.work, 'docs', 'security.md'), 'old\naudit ok\n');
  commit(fileReuse.world.work, 'Criterion audit in docs/security.md: document audit => audit ok');
  const fileDeliver = deliveries(fileReuse).deliver;
  const fileStop = await fileDeliver();
  assert.equal(fileStop.exit, 1, JSON.stringify(fileStop.answer));
  assert.equal(fileStop.answer.reason, 'criteria_unreadable');
  assert.equal(fileStop.answer.unreadable[0].why, 'reserved_name');

  const fileAfter = await fileDeliver();
  assert.equal(fileAfter.exit, 0, JSON.stringify(fileAfter.answer));
  assert.equal(fileAfter.answer.proof.state, 'open');
  assert.equal(fileAfter.answer.proof.criteria[0].reason, 'reserved_name');
});
