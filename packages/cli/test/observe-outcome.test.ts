// What `temrax deliver` merged, read back by `temrax observe` (REQ-OBS-004): the main line moved to
// the pull request's own commit, and only the stored gate decision names the pull request. Every
// name, time and value is invented.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ObservationReport } from '@temrax/observer';
import { canonicalGovernanceText, parseGovernanceRecord } from '@temrax/schema/governance';
import { fixtureObject } from '../../telemetry/test/support.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { git, SESSION_CANARY } from './support/observed.ts';
import { store } from './support/timing-pull.ts';
import { makeWorld, MODEL } from './support/world.ts';

const PULL = 3;
const digest = (digit: string) => digit.repeat(64);
type Gate = 'tests' | 'tests + review' | 'red';

function put(file: string, text: string): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

function commit(folder: string, at: string, file: string, message: string): string {
  put(join(folder, file), `${message}\n`);
  git(folder, at, 'add', '--', file);
  git(folder, at, 'commit', '--quiet', '--no-gpg-sign', '-m', message);
  return git(folder, null, 'rev-parse', 'HEAD');
}

function decisionText(gate: Gate, subject: object): string {
  const record = fixtureObject('decision-212.json');
  const open = gate !== 'red';
  Object.assign(record, {
    decision: open ? 'merge' : 'block',
    effectLevel: 'required',
    disclosures: [],
    subject,
    reasons: open ? [] : [{ code: 'verify_missing', role: null, surface: null, record: null }],
  });
  if (gate !== 'tests + review') record.required.assignments = [];
  record.inputs.verify = open ? digest('d') : null;
  record.inputs.verdicts = gate === 'tests + review' ? [digest('e')] : [];
  return canonicalGovernanceText(parseGovernanceRecord(JSON.stringify(record), 'gate-decision'));
}

/** One change of one session in its own worktree, on the main line as a fast-forward. */
function delivered(t: TestContext, gate: Gate) {
  const world = makeWorld(t);
  const repository = join(world.root, 'project');
  mkdirSync(repository);
  git(repository, null, 'init', '--quiet', '--initial-branch=main');
  put(join(repository, 'temrax.config.json'), '{"schemaVersion":2}\n');
  git(repository, null, 'add', '--', 'temrax.config.json');
  const base = commit(repository, '2030-01-01T00:00:00Z', 'README.md', 'Start');
  const worktree = join(world.root, 'change');
  git(
    repository,
    '2030-01-02T02:59:00Z',
    ...['worktree', 'add', '--quiet', '-b', 'fix/total', worktree],
  );
  commit(worktree, '2030-01-02T03:00:05Z', 'test.txt', 'Show the wrong total (#8)');
  const head = commit(worktree, '2030-01-02T03:00:10Z', 'total.txt', 'Fix the total');
  const tree = git(worktree, null, 'rev-parse', 'HEAD^{tree}');
  const subject = { repository: 'toy-org/toy-repo', pullRequest: PULL, base, head, tree };
  store(repository, 'decisions', [decisionText(gate, subject)], '2030-01-02T03:00:15Z');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);

  const folder = realpathSync.native(worktree);
  const transcript = readFileSync(
    new URL('../../telemetry/test/fixtures/claude-transcript-2.1.334.jsonl', import.meta.url),
    'utf8',
  );
  put(
    join(
      world.home,
      ...['.claude', 'projects', folder.replace(/[^A-Za-z0-9]/gu, '-'), `${SESSION_CANARY}.jsonl`],
    ),
    transcript
      .replaceAll('example-session-1', SESSION_CANARY)
      .replaceAll('example-model-a', MODEL)
      .replaceAll('"/work/example-project"', JSON.stringify(folder)),
  );
  const result = Object.assign(fixtureObject('verify-result-v1.json'), { candidate: head });
  const results = dirname(
    put(join(world.root, 'results', 'verify-result.json'), JSON.stringify(result)),
  );
  const root = join(world.root, 'observations');
  mkdirSync(root);
  return async () => {
    const args = ['--repository', repository, '--root', root, '--verify-results', results];
    assert.equal(await run(['observe', ...args], world.host), EXIT.passed);
    const line = JSON.parse(world.lines.at(-1)!);
    const report: ObservationReport = JSON.parse(readFileSync(join(root, line.reportJson), 'utf8'));
    return { line, report, markdown: readFileSync(join(root, line.report), 'utf8') };
  };
}

for (const level of ['tests', 'tests + review'] as const)
  test(`a fast-forward delivery is one verified outcome with its cost: ${level}`, async (t) => {
    const observe = delivered(t, level);
    const { line, report, markdown } = await observe();
    const [outcome, ...others] = report.deliveries;
    assert.ok(outcome);
    // The commit below the head names an issue in its subject and is no delivery of its own.
    assert.deepEqual(others, []);
    assert.deepEqual([outcome.delivery, outcome.state, outcome.reasons], ['3', 'checked', []]);
    assert.ok(markdown.includes(`| 3 | \`checked\` (\`${level}\`) |`));
    // The session's responses before the first commit and after the merge count too.
    const { costPerCheckedDelivery, unattributed } = report.figures;
    assert.deepEqual([costPerCheckedDelivery.deliveries, unattributed.valued], [1, 0]);
    assert.ok(Number(costPerCheckedDelivery.perDelivery?.minUsd) > 0);
    assert.equal(line.verifyResultsAwaitingBinding, 0);
    assert.equal((await observe()).line.appended, 0);
  });

test('a commit the gate blocked is no outcome, even on the main line', async (t) => {
  const { report } = await delivered(t, 'red')();
  assert.deepEqual(
    report.deliveries.map((item) => [item.delivery, item.state]),
    [['8', 'not_checked']],
  );
  assert.equal(report.figures.costPerCheckedDelivery.perDelivery, null);
  assert.ok(report.figures.unattributed.valued > 0);
});
