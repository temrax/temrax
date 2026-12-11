// Counter-test of the gate launcher: every scenario of an oracle a separate author wrote from
// `docs/design/vcs-github.md` alone runs against the real launcher, with real Git repositories (a
// bare repository stands in for `origin`), recorded GitHub answers and a gate seam, and the two
// answers are compared. No network, no helper, no gate is started.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { realGitBehind } from '../../packages/supervisor/test/support/real-git.ts';
import { ENQUEUE_MUTATION } from '../checked-gh.ts';
import { launch, LAUNCHER_FILES, type GateRun, type LauncherSeams } from '../pinned-gate.ts';
import { CONFIG_PATH, KEEPER_RUNTIME_PATH, PIN_PATH } from '../pinned-review.ts';
import {
  expectedLaunch,
  launchScenarios,
  type LaunchExpectation,
  type LaunchScenario,
} from './support/launcher-oracle.ts';
import { LISTED_WORD, testSearchList } from './support/search-list.ts';

const GIT =
  process.platform === 'win32'
    ? realGitBehind('C:\\Program Files\\Git\\cmd\\git.exe')
    : '/usr/bin/git';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const OWN = new Map(LAUNCHER_FILES.map((path) => [path, readFileSync(join(ROOT, path))]));
const EXPECTED_HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);

function git(directory: string, ...args: string[]): string {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env))
    if (!/^GIT_/iu.test(name)) env[name] = value;
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture Author',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture Author',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  });
  const result = spawnSync(
    GIT,
    ['-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', '-C', directory, ...args],
    { env, encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(root: string, path: string, content: string | Buffer): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

type Pin = LaunchScenario['pin'];
type Stage = LaunchScenario['stage'];
type Effect = LaunchScenario['effect'];

function configText(stage: Stage, effect: Effect): string {
  const stages: Record<string, string>[] = [
    { component: 'router', stage: 'required', date: '2026-01-01', evidence: 'x', decision: 'x' },
  ];
  if (stage !== 'none')
    stages.push({ component: 'gate', stage, date: '2026-01-01', evidence: 'x', decision: 'x' });
  return `${JSON.stringify({
    schemaVersion: 5,
    delivery: { stages },
    ...(effect === 'absent' ? {} : { mergeGovernance: { gate: { effectLevel: effect } } }),
  })}\n`;
}

const PINS: readonly Pin[] = ['known', 'unknown-tag', 'malformed-record'];
const STAGES: readonly Stage[] = ['observing', 'required', 'none', 'accepted'];
const EFFECTS: readonly Effect[] = ['observing', 'required', 'absent'];

test('the launcher answers every oracle scenario as the note says', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pinned-gate-gegenprobe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git');
  const source = join(root, 'source');
  mkdirSync(source);
  git(root, 'init', '-q', '--bare', remote);
  git(source, 'init', '-q');
  write(source, 'notes.txt', 'pinned state\n');
  write(source, '.gitignore', 'packages/keeper-win32-x64/runtime/\n');
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-m', 'pinned');
  const pinned = git(source, 'rev-parse', 'HEAD');
  git(source, 'tag', '-a', 'pin-1', '-m', 'first pin', pinned);
  // One base commit per pin record, stage and effect level, each on a branch of its own.
  const bases = new Map<string, string>();
  for (const pin of PINS)
    for (const stage of STAGES)
      for (const effect of EFFECTS) {
        git(source, 'checkout', '-q', '-B', `base-${bases.size}`, pinned);
        for (const [path, bytes] of OWN) write(source, path, bytes);
        const record =
          pin === 'known'
            ? { schemaVersion: 1, tag: 'pin-1', commit: pinned }
            : pin === 'unknown-tag'
              ? { schemaVersion: 1, tag: 'pin-9', commit: pinned }
              : { schemaVersion: 1, tag: 'latest' };
        write(source, PIN_PATH, `${JSON.stringify(record)}\n`);
        write(source, CONFIG_PATH, configText(stage, effect));
        git(source, 'add', '.');
        git(source, 'commit', '-q', '-m', `base ${pin} ${stage} ${effect}`);
        bases.set(`${pin} ${stage} ${effect}`, git(source, 'rev-parse', 'HEAD'));
      }
  git(source, 'checkout', '-q', '-B', 'later', pinned);
  write(source, 'notes.txt', 'another delivery\n');
  git(source, 'commit', '-q', '-am', 'later');
  const later = git(source, 'rev-parse', 'HEAD');
  git(source, 'remote', 'add', 'origin', remote);
  git(source, 'push', '-q', 'origin', '--all');
  git(source, 'push', '-q', 'origin', 'refs/tags/pin-1');
  const records = join(root, 'records');
  git(root, 'clone', '-q', '--mirror', remote, records);
  const tool = join(root, 'tool');
  git(root, 'clone', '-q', remote, tool);
  git(tool, '-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', pinned);
  write(tool, KEEPER_RUNTIME_PATH, 'invented runtime\n');
  const list = testSearchList(join(root, 'private'));
  const working = join(root, 'working');
  mkdirSync(working);

  let compared = 0;
  const differences: string[] = [];
  for (const scenario of launchScenarios()) {
    const base = bases.get(`${scenario.pin} ${scenario.stage} ${scenario.effect}`)!;
    const firstTip =
      scenario.tip === 'none' ? null : scenario.tip === 'present' ? base : 'f'.repeat(40);
    const laterTip = scenario.tipMoves ? later : firstTip;
    let reads = 0;
    const writes: (readonly string[])[] = [];
    let gateRuns = false;
    const lines: Record<string, unknown>[] = [];
    const gate: GateRun =
      scenario.gate === 'would-merge'
        ? { exit: 0, line: { outcome: 'observed', decision: { decision: 'would-merge' } } }
        : scenario.gate === 'would-block'
          ? { exit: 0, line: { outcome: 'observed', decision: { decision: 'would-block' } } }
          : scenario.gate === 'fails'
            ? { exit: 4, line: { outcome: 'error' } }
            : { exit: null, line: { error: 'the gate could not be started' } };
    const answer = (tip: string | null) =>
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              id: 'PR_kwDOExample0007',
              state: scenario.state,
              isDraft: scenario.draft,
              headRefOid: scenario.head === 'expected' ? EXPECTED_HEAD : OTHER_HEAD,
              baseRefName: scenario.baseBranch === 'main' ? 'main' : 'release',
              headRefName: 'claude/topic',
              headRepository: { nameWithOwner: 'o/r' },
              mergeQueueEntry: scenario.queued === 'none' ? null : { id: 'MQE_kwDOExample0007' },
              baseRef:
                tip === null
                  ? null
                  : {
                      target: {
                        oid: tip,
                        file: {
                          object: {
                            text: configText(scenario.stage, scenario.effect),
                            isTruncated: false,
                          },
                        },
                      },
                    },
            },
          },
        },
      });
    const seams: LauncherSeams = {
      runGh: (args) => {
        writes.push(args);
        return 0;
      },
      runGhForAnswer: (args) => {
        writes.push(args);
        const head = args.find((argument) => argument.startsWith('head='))?.slice(5) ?? '';
        return {
          status: 0,
          stdout: JSON.stringify({
            data: { enqueuePullRequest: { mergeQueueEntry: { id: `MQE_${head.slice(0, 8)}` } } },
          }),
        };
      },
      readTarget: () => ({ host: 'github.com', repository: 'o/r' }),
      renderMarkdown: () => {
        throw new Error('nothing is rendered');
      },
      readSubmitState: () => answer((reads += 1) === 1 ? firstTip : laterTip),
      readAdmissionRuns: () =>
        JSON.stringify({
          total_count: 1,
          workflow_runs: [
            {
              id: 100,
              run_number: 100,
              event: 'pull_request',
              path: '.github/workflows/ci.yml',
              status: 'completed',
              head_sha: EXPECTED_HEAD,
              head_branch: 'claude/topic',
              head_repository: { full_name: 'o/r' },
              pull_requests: [{ number: 7 }],
              html_url: 'https://github.com/o/r/actions/runs/100',
            },
          ],
        }),
      readRunJobs: () =>
        JSON.stringify({
          total_count: 1,
          jobs: [
            {
              name: 'ci-gate',
              status: 'completed',
              conclusion: scenario.admission === 'green' ? 'success' : 'failure',
            },
          ],
        }),
      // No required workflow in the active rules: the wait for it reads nothing more.
      readActiveRules: () => '[]',
      readRepository: () => {
        throw new Error('no required workflow, no repository read');
      },
      readPullRequestRuns: () => {
        throw new Error('no required workflow, no run read');
      },
      sleep: () => undefined,
      now: () => 0,
      readMergingAccount: () => ({
        name: scenario.account === 'clean' ? 'Ada Example' : `Ada ${LISTED_WORD}`,
        login: 'ada-example',
      }),
      say: () => undefined,
      workingFolder: working,
      temporaryRoot: join(working, 'launcher-tmp'),
      runGate: () => {
        gateRuns = true;
        return gate;
      },
      line: (value) => void lines.push(value),
    };
    const self = new Map(OWN);
    if (scenario.ownFiles === 'launcher-differs')
      self.set(LAUNCHER_FILES[0], Buffer.from('// another launcher\n'));
    if (scenario.ownFiles === 'shared-differs')
      self.set('scripts/checked-gh.ts', Buffer.from('// another submit\n'));
    const input = {
      number: '7',
      expectedHead: EXPECTED_HEAD,
      repository: records,
      contract: join(root, 'contract.json'),
      green: 'c'.repeat(64),
      tool,
      precedingTool: null,
      git: GIT,
      gh: join(root, 'gh-stand-in'),
    };
    let exit: number;
    try {
      exit = launch(input, list, seams, self);
    } catch (error) {
      exit = -1;
      lines.push({ thrown: error instanceof Error ? error.name : 'unknown' });
    }
    const refused = lines[0]?.launcher === 'refused';
    const enqueues = writes.filter((args) => args.includes(`query=${ENQUEUE_MUTATION}`));
    const actual: LaunchExpectation = {
      exit,
      code: refused ? String(lines[0]?.code) : null,
      gateRuns,
      readyWritten: writes.some((args) => args[0] === 'pr' && args[1] === 'ready'),
      // Enqueued means: the expected head, and no other head ever.
      enqueued: enqueues.some((args) => args.includes(`head=${EXPECTED_HEAD}`)),
    };
    if (enqueues.some((args) => !args.includes(`head=${EXPECTED_HEAD}`)))
      differences.push(`${JSON.stringify(scenario)}\n  enqueued another head`);
    const expected = expectedLaunch(scenario);
    compared += 1;
    try {
      assert.deepEqual(actual, expected);
    } catch {
      differences.push(
        `${JSON.stringify(scenario)}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)} ${JSON.stringify(lines)}`,
      );
    }
  }
  t.diagnostic(`scenarios compared: ${compared}`);
  assert.ok(compared > 0);
  assert.deepEqual(differences, []);
});
