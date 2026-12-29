// The queue gate wrapper, version 5 (scripts/queue-gate/v5),  the required workflow's form
// and trust split (P trusted, V untrusted with no token, G trusted and always run), the command lines
// of P, V and G, and the three jobs in a whole run. Git, programs and GitHub are replaced by invented
// answers, except where the tests read the wrapper's own files.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import {
  GITHUB_RUNNER as CI_GITHUB_RUNNER,
  RUNNER_LABELS as CI_RUNNER_LABELS,
} from '../ci/runner.ts';
import { auditWindow } from '../queue-gate/v5/base-audit.ts';
import { launcherGraph } from '../queue-gate/v5/imports.ts';
import { parseExactJson } from '../queue-gate/v5/json.ts';
import {
  execute,
  jobOf,
  placesOf,
  SELF,
  type Job,
  type WrapperSources,
} from '../queue-gate/v5/main.ts';
import {
  GITHUB_RUNNER,
  queueRunner,
  RUNNER_LABELS,
  RUNNER_OUTPUT,
  RunnerRefused,
} from '../queue-gate/v5/runner.ts';
import { EXIT } from '../../packages/cli/src/outcome.ts';
import { partRules } from '../../packages/cli/src/queue-parts.ts';
import { matrixOf, checkPythonAction } from '../queue-gate/v5/parts.ts';
import { readOnce as readModule } from './support/queue-gate-modules.ts';
import {
  QUEUE_COMMAND_PATH,
  queuePlanArguments,
  queueRunArguments,
  VERIFY_DOMAIN_BLOCKED,
  verifyRunArguments,
  type ProcessAnswer,
  type Tool,
} from '../queue-gate/v5/tool.ts';
import { checkWorkflow, REQUIRED_PATH } from '../queue-gate/v5/workflow.ts';
import { PIN_PATH } from '../queue-gate/v5/would-run.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const own = (file: string) => {
  try {
    return readFileSync(path.join(ROOT, file));
  } catch {
    return null;
  }
};

type Workflow = Record<string, any>;
const required = own(REQUIRED_PATH)!;
const workflowText = required.toString('utf8');
const workflow = (): Workflow =>
  parseExactJson(workflowText.slice('# prettier-ignore\n'.length)) as Workflow;
const ON_QUEUE = "${{ github.event_name == 'merge_group' }}";
const PLANNED = "${{ steps.planned.outputs.run == 'true' }}";

// ---- The required workflow ---------------------------------------------------------------------

const graph = launcherGraph(SELF, own, readModule, true);

test('the required workflow starts version 5 and its graph reads whole', () => {
  assert.deepEqual(checkWorkflow(required), { reasons: [], launcher: SELF });
  assert.deepEqual(graph.reasons, []);
  assert.ok(graph.files.every((file) => file.startsWith('scripts/queue-gate/v5/')));
});

test('the required names carry over and G runs on ready pull requests', () => {
  const { name, jobs } = workflow();
  assert.equal(name, 'queue-gate');
  assert.equal(jobs.gate.name, name);
  assert.equal(jobs.plan.name, 'queue-gate P');
  assert.equal(
    jobs.verify.name,
    'queue-gate V ${{ matrix.index }} of ${{ needs.plan.outputs.count }}',
  );
  assert.equal(
    jobs.gate.if,
    "${{ always() && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}",
  );
});

test('only merge groups plan and verify, G depends on both jobs', () => {
  const document = workflow();
  assert.deepEqual(Object.keys(document.on).sort(), ['merge_group', 'pull_request']);
  assert.deepEqual(document.permissions, {});
  const jobs = document.jobs as Record<string, Workflow>;
  assert.deepEqual(Object.keys(jobs), ['scope', 'plan', 'verify', 'gate']);
  assert.equal(Object.values(jobs).filter((job) => job.name === 'queue-gate').length, 1);
  assert.equal(jobs.plan!.if, ON_QUEUE);
  assert.equal(jobs.plan!.needs, undefined);
  assert.equal(
    jobs.verify!.if,
    "${{ github.event_name == 'merge_group' && needs.plan.outputs.planned == 'true' }}",
  );
  assert.deepEqual(jobs.verify!.strategy, {
    'fail-fast': false,
    matrix: '${{ fromJSON(needs.plan.outputs.matrix) }}',
  });
  assert.deepEqual(
    jobs.verify!.outputs,
    Object.fromEntries(
      Array.from({ length: 8 }, (_, at) => [
        'part' + (at + 1),
        '${{ matrix.index == ' + (at + 1) + " && steps.verify.outputs.digest || '' }}",
      ]),
    ),
  );
  assert.deepEqual(jobs.verify!.needs, ['plan']);
  assert.deepEqual(jobs.gate!.needs, ['plan', 'verify']);
  // scope, P and G stay on GitHub; V runs on the label P chooses from QUEUE_RUNNER.
  for (const name of ['scope', 'plan', 'gate'])
    assert.equal(jobs[name]!['runs-on'], 'ubuntu-latest');
  assert.equal(jobs.verify!['runs-on'], '${{ needs.plan.outputs.runner }}');
  assert.equal(workflowText.split('vars.QUEUE_RUNNER').length - 1, 1);
  assert.equal(workflowText.split('needs.plan.outputs.runner').length - 1, 1);
  // P hands G the digest of its manifest and V its plan, matrix and runner label.
  assert.deepEqual(jobs.plan!.outputs, {
    artifact: '${{ steps.plan.outputs.artifact }}',
    manifest: '${{ steps.plan.outputs.manifest }}',
    planned: '${{ steps.plan.outputs.planned }}',
    count: '${{ steps.plan.outputs.count }}',
    matrix: '${{ steps.plan.outputs.matrix }}',
    runner: '${{ steps.plan.outputs.runner }}',
  });
});

test('P and G read with the token, V gets no token, secret, cache or environment', () => {
  for (const forbidden of ['secrets.', 'actions/cache', '"environment"', 'cache:'])
    assert.ok(!workflowText.includes(forbidden), forbidden);
  const jobs = workflow().jobs as Record<string, Workflow>;
  assert.deepEqual(jobs.plan!.permissions, { contents: 'read', actions: 'read' });
  // V holds no permission at all: whatever candidate code reads from a later step is worth nothing.
  assert.deepEqual(jobs.verify!.permissions, {});
  assert.deepEqual(jobs.gate!.permissions, {
    contents: 'read',
    actions: 'read',
    'pull-requests': 'read',
  });
  const launch = (job: string) =>
    (jobs[job]!.steps as Workflow[]).find(
      (step) => typeof step.run === 'string' && step.run.startsWith('node scripts/queue-gate/'),
    )!;
  assert.equal(launch('plan').run, 'node scripts/queue-gate/v5/main.ts plan');
  assert.deepEqual(launch('plan').env, {
    GITHUB_TOKEN: '${{ github.token }}',
    QUEUE_RUNNER: "${{ vars.QUEUE_RUNNER || 'ubuntu-latest' }}",
  });
  assert.equal(launch('verify').run, 'node scripts/queue-gate/v5/main.ts verify');
  assert.equal(launch('verify').id, 'verify');
  assert.deepEqual(launch('verify').env, {
    QUEUE_GATE_PLAN_DIGEST: '${{ needs.plan.outputs.manifest }}',
    QUEUE_GATE_COUNT: '${{ needs.plan.outputs.count }}',
    QUEUE_GATE_INDEX: '${{ matrix.index }}',
    QUEUE_GATE_FILES: '${{ matrix.files }}',
    QUEUE_GATE_TOOLS:
      '${{ steps.gitleaks.outputs.tool }} ${{ steps.postgres.outputs.tool }} ${{ steps.pytest.outputs.tool }}',
  });
  assert.equal(launch('gate').run, 'node scripts/queue-gate/v5/main.ts');
  assert.deepEqual(launch('gate').env, {
    GITHUB_TOKEN: '${{ github.token }}',
    QUEUE_GATE_PLAN_RESULT: '${{ needs.plan.result }}',
    QUEUE_GATE_COUNT: '${{ needs.plan.outputs.count }}',
    QUEUE_GATE_RESULT: '${{ needs.verify.result }}',
    QUEUE_GATE_PARTS: '${{ toJSON(needs.verify.outputs) }}',
    QUEUE_GATE_PLAN_DIGEST: '${{ needs.plan.outputs.manifest }}',
  });
  // No step of V names the token, and every checkout keeps no credential.
  assert.ok(!JSON.stringify(jobs.verify).includes('github.token'));
  // V uses no checkout action, so no step after candidate code holds a checkout token.
  for (const step of jobs.verify!.steps as Workflow[])
    assert.ok(!String(step.uses ?? '').startsWith('actions/checkout@'), step.name);
  for (const job of Object.values(jobs))
    for (const step of job.steps as Workflow[])
      if (String(step.uses ?? '').startsWith('actions/checkout@'))
        assert.equal(step.with['persist-credentials'], false);
});

test('V ends at its first step unless P planned, Q is checked out without user or system Git configuration', () => {
  const steps = (workflow().jobs as Record<string, Workflow>).verify!.steps as Workflow[];
  const [first, ...rest] = steps;
  assert.equal(first!.id, 'planned');
  assert.deepEqual(first!.env, { PLANNED: '${{ needs.plan.outputs.planned }}' });
  assert.equal(first!.if, undefined);
  for (const step of rest) assert.ok(String(step.if).includes(PLANNED.slice(4, -3)), step.name);
  const checkout = rest.find((step) => String(step.name).startsWith('Check out the group commit'))!;
  assert.deepEqual(checkout.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' });
  assert.match(checkout.run, /git init --quiet "\$RUNNER_TEMP\/queue-gate-q"/u);
  // Q's own .gitattributes change no byte: the repository's info/attributes unset every attribute
  // that converts, re-encodes or filters, before the checkout.
  const attributes = checkout.run.indexOf(
    'printf \'* -text !eol -working-tree-encoding -filter -ident\\n\' > "$RUNNER_TEMP/queue-gate-q/.git/info/attributes"',
  );
  assert.ok(attributes > 0, checkout.run);
  assert.ok(attributes < checkout.run.indexOf('checkout --quiet --detach FETCH_HEAD'));
  // S comes without a token as well.
  const fetchS = rest.find(
    (step) => step.name === "Fetch the workflow's own commit without a token",
  )!;
  assert.match(
    fetchS.run,
    /git -C "\$GITHUB_WORKSPACE" fetch --quiet --no-tags origin "\$GITHUB_WORKFLOW_SHA"/u,
  );
  assert.equal(fetchS.env, undefined);
  assert.match(
    checkout.run,
    /test "\$\(git -C "\$RUNNER_TEMP\/queue-gate-q" rev-parse HEAD\)" = "\$GITHUB_SHA"/u,
  );
  const take = rest.find((step) => step.name === "Take P's plan")!;
  // The plan by the name P's attempt gave it: a rerun of V alone still finds P's plan.
  assert.equal(take.with.name, '${{ needs.plan.outputs.artifact }}');
  // The checkout of Q, the plan and the outputs lie where the wrapper's places name them.
  const places = placesOf('/runner/temp');
  assert.equal(places.checkout, '/runner/temp/queue-gate-q');
  assert.equal(take.with.path, '${{ runner.temp }}/queue-gate-plan');
  assert.equal(places.plan, '/runner/temp/queue-gate-plan');
});

test('the artifacts carry the names G collects, under the places the wrapper writes', () => {
  const jobs = workflow().jobs as Record<string, Workflow>;
  const uploads = (job: string) =>
    (jobs[job]!.steps as Workflow[])
      .filter((step) => String(step.uses ?? '').startsWith('actions/upload-artifact@'))
      .map((step) => [step.with.name, step.with.path]);
  assert.deepEqual(uploads('plan'), [
    ['temrax-plan-${{ github.run_attempt }}', '${{ runner.temp }}/queue-gate-plan'],
  ]);
  assert.deepEqual(uploads('verify'), [
    [
      'temrax-verify-${{ github.run_attempt }}-${{ matrix.index }}-of-${{ needs.plan.outputs.count }}',
      '${{ runner.temp }}/queue-gate-verify',
    ],
  ]);
  assert.deepEqual(uploads('gate'), [
    ['queue-gate-attempt-${{ github.run_attempt }}', '${{ runner.temp }}/queue-gate'],
    ['temrax-history-${{ github.run_attempt }}', '${{ runner.temp }}/queue-gate-history'],
  ]);
  for (const step of jobs.gate!.steps as Workflow[])
    if (String(step.uses).startsWith('actions/upload-artifact@'))
      assert.equal(step.if, "${{ !cancelled() && github.event_name == 'merge_group' }}");
  const places = placesOf('/runner/temp');
  assert.deepEqual(
    [places.plan, places.verify, places.artifact, places.history],
    [
      '/runner/temp/queue-gate-plan',
      '/runner/temp/queue-gate-verify',
      '/runner/temp/queue-gate',
      '/runner/temp/queue-gate-history',
    ],
  );
});

// ---- The command lines ----------------------------------------------------------------------------

const TOOL: Extract<Tool, { kind: 'ready' }> = {
  kind: 'ready',
  folder: '/t/tool',
  executables: { node: '/n', git: '/g', gh: '/h', pnpm: '/p' },
};
const TARGET = {
  remote: 'https://github.com/o/r',
  repository: 'o/r',
  base: 'b'.repeat(40),
  group: 'c'.repeat(40),
  runId: '77',
  attempt: '2',
};
const STAGE = {
  workflowRef: 'o/r/.github/workflows/queue-gate.yml@refs/heads/main',
  workflowSha: TARGET.base,
  pin: { tag: 'pin-13', commit: 'e'.repeat(40) },
};

test('command lines: P resolves its subject from Q and B, V runs in its checkout and G always carries history', () => {
  assert.equal(VERIFY_DOMAIN_BLOCKED, EXIT.domainBlocked);
  assert.deepEqual(queuePlanArguments(TOOL, TARGET, STAGE, '/o/plan'), [
    '/t/tool/packages/cli/src/main.ts',
    'gate',
    'queue-plan',
    '--parts',
    '--remote',
    'https://github.com/o/r',
    '--repository-name',
    'o/r',
    '--base',
    TARGET.base,
    '--group',
    TARGET.group,
    '--run-id',
    '77',
    '--attempt',
    '2',
    '--workflow-ref',
    STAGE.workflowRef,
    '--workflow-sha',
    STAGE.workflowSha,
    '--pin-tag',
    'pin-13',
    '--pin-commit',
    STAGE.pin.commit,
    '--out',
    '/o/plan',
    '--gh',
    '/h',
    '--git',
    '/g',
  ]);
  assert.deepEqual(
    verifyRunArguments(
      TOOL,
      { checkout: '/q', plan: '/o/plan', attempt: '2' },
      { digest: DIGEST, index: 1, count: 1, tools: [] },
      '/o/verify',
    ),
    [
      '/t/tool/packages/cli/src/main.ts',
      'verify',
      'queue-run',
      '--repository',
      '/q',
      '--plan',
      '/o/plan',
      '--out',
      '/o/verify',
      '--attempt',
      '2',
      '--plan-digest',
      DIGEST,
      '--part',
      '1',
      '--parts',
      '1',
      '--git',
      '/g',
    ],
  );
  const stage = { ...STAGE, historyOut: '/o/history' };
  const without = queueRunArguments(TOOL, TARGET, ['scripts/ci/'], '/o/run', {
    ...stage,
    plan: null,
  });
  assert.ok(!without.includes('--plan-digest'));
  assert.ok(!without.includes('--part-digest'));
  assert.equal(without[without.indexOf('--history-out') + 1], stage.historyOut);
  const digest = 'f'.repeat(64);
  const withStage = queueRunArguments(TOOL, TARGET, ['scripts/ci/'], '/o/run', {
    ...stage,
    plan: { digest, partDigests: ['1:' + DIGEST] },
  });
  const after = (name: string) => withStage[withStage.indexOf(name) + 1];
  assert.equal(after('--plan-digest'), digest);
  assert.equal(after('--history-out'), '/o/history');
  assert.equal(after('--pin-tag'), 'pin-13');
  assert.equal(after('--workflow-sha'), STAGE.workflowSha);
});

test('the launch: no argument is G, plan is P, verify is V; anything else fails the wrapper', async () => {
  assert.equal(jobOf([]), 'gate');
  assert.equal(jobOf(['plan']), 'plan');
  assert.equal(jobOf(['verify']), 'verify');
  for (const args of [['gate'], ['plan', 'verify'], ['Plan'], ['']])
    assert.equal(jobOf(args), null);
  const ran = await execute(runWorld().sources, null);
  assert.equal(ran.exitCode, 1);
  assert.match(ran.lines.join('\n'), /wrapper_failed: the launch names no job/u);
});

// ---- The three jobs in a run ------------------------------------------------------------------------

const answer = (stdout: Buffer | string = '', status: number | null = 0): ProcessAnswer => ({
  status,
  stdout: typeof stdout === 'string' ? Buffer.from(stdout) : stdout,
});
const COMMITS = { B: '3'.repeat(40), Q: '4'.repeat(40) };
const PIN = 'a'.repeat(40);
const ENTRY = { path: REQUIRED_PATH, repository_id: 4242, ref: 'refs/heads/main' };
const RULES = JSON.stringify([{ type: 'workflows', parameters: { workflows: [ENTRY] } }]);
const WRAPPER = Object.fromEntries(graph.files.map((file) => [file, own(file)!]));
const FILES = 'b'.repeat(64);
const PART = { index: 1, files: FILES, tools: [] };
const MANIFEST = Buffer.from(
  JSON.stringify({ schemaVersion: 2, kind: 'ci-verify-plan', parts: [PART] }),
);
const DIGEST = createHash('sha256').update(MANIFEST).digest('hex');
const RUN = Buffer.from('a successful run');

interface Options {
  readonly gateExit?: 0 | 1;
  /** The exit of the pinned tool's P, V or G. */
  readonly exit?: number;
  readonly ancestor?: boolean;
  readonly paths?: readonly string[];
  readonly mode?: 'team' | 'single-user';
  readonly legacy?: boolean;
  readonly broken?: boolean;
  readonly candidate?: Buffer;
  readonly absent?: boolean;
  readonly failure?:
    | 'missing'
    | 'checkout'
    | 'install'
    | 'throw'
    | 'no-status'
    | 'no-record'
    | 'lookup'
    | 'git'
    | 'link'
    | 'ancestry';
  readonly sourceConfig?: Buffer;
  readonly nextConfig?: Buffer;
  readonly malformed?: boolean;
  /** QUEUE_GATE_PLAN_DIGEST of G's step. */
  readonly digest?: string;
  readonly plan?: Buffer;
  /** The exit of V's install of Q. */
  readonly install?: number;
}

/** The required workflow runs from B. Q changes one file. */
function runWorld(options: Options = {}) {
  const base = {
    ...WRAPPER,
    [REQUIRED_PATH]: required,
    [PIN_PATH]: Buffer.from(
      JSON.stringify(
        options.legacy
          ? { schemaVersion: 1, tag: 'pin-13', commit: PIN }
          : { schemaVersion: 2, commit: PIN },
      ),
    ),
    'temrax.config.json':
      options.sourceConfig ??
      Buffer.from(
        JSON.stringify({
          schemaVersion: 9,
          operation: { mode: options.mode ?? 'single-user' },
          delivery: { stages: [{ component: 'queue-gate', stage: 'required' }] },
        }),
      ),
    'notes.txt': Buffer.from('b'),
  };
  const trees: Record<string, Record<string, Buffer>> = {
    [COMMITS.B]: base,
    [COMMITS.Q]: {
      ...base,
      'temrax.config.json': options.nextConfig ?? base['temrax.config.json'],
      [REQUIRED_PATH]: options.malformed
        ? Buffer.from('unreadable')
        : (options.candidate ?? required),
      'notes.txt': Buffer.from('q'),
    },
    [PIN]: options.absent ? {} : { [QUEUE_COMMAND_PATH]: Buffer.from('x') },
  };
  const parents: Record<string, string> = { [COMMITS.Q]: COMMITS.B };
  const objects = new Map<string, Buffer>();
  const runs: {
    file: string;
    args: readonly string[];
    cwd: string;
    env: Record<string, string>;
  }[] = [];
  const files = new Map<string, Buffer>();
  const outputs: [string, string][] = [];
  const places = placesOf('/runner/temp');
  files.set(places.plan + '/manifest.json', options.plan ?? MANIFEST);
  const token = ['job', 'token', 'value'].join('-');
  const environment: Record<string, string> = {
    GITHUB_EVENT_NAME: 'merge_group',
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_REPOSITORY_ID: String(ENTRY.repository_id),
    GITHUB_WORKFLOW_REF: `o/r/${ENTRY.path}@${ENTRY.ref}`,
    GITHUB_WORKFLOW_SHA: COMMITS.B,
    GITHUB_SHA: COMMITS.Q,
    GITHUB_RUN_ID: '77',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_TOKEN: token,
    RUNNER_TEMP: '/runner/temp',
    PATH: '/usr/bin',
    HOME: '/home/runner',
    QUEUE_GATE_INDEX: '1',
    QUEUE_GATE_COUNT: '1',
    QUEUE_GATE_FILES: FILES,
    QUEUE_GATE_PLAN_RESULT: 'success',
    QUEUE_GATE_PLAN_DIGEST: options.digest ?? DIGEST,
    QUEUE_RUNNER: GITHUB_RUNNER,
  };
  const sources: WrapperSources = {
    env: (name) => environment[name],
    eventText: () =>
      JSON.stringify({
        merge_group: { base_ref: 'refs/heads/main', base_sha: COMMITS.B, head_sha: COMMITS.Q },
      }),
    git: (args) => {
      const [verb, ...rest] = args;
      if (verb === 'rev-parse' && rest[0] === 'HEAD') return answer(`${COMMITS.B}\n`);
      if (verb === 'rev-list' && rest[0] === '--first-parent')
        return answer(options.ancestor === false ? COMMITS.B : COMMITS.B + '\n' + PIN + '\n');
      if (verb === 'diff') {
        assert.deepEqual(rest, ['--no-renames', '--name-only', '-z', COMMITS.B, COMMITS.Q, '--']);
        return answer((options.paths ?? ['notes.txt']).map((path) => path + '\0').join(''));
      }
      if (verb === 'rev-parse') return answer(`${COMMITS.B}\n`);
      if (verb === 'cat-file' && rest[0] === '-e') return answer('');
      if (verb === 'rev-list') {
        const commit = rest.at(-1)!;
        return answer(`${[commit, parents[commit]].filter(Boolean).join(' ')}\n`);
      }
      if (verb === 'ls-tree') {
        if (rest[1] === PIN) {
          if (options.failure === 'git') throw Error('cannot start Git');
          if (options.failure === 'lookup') return answer('', 1);
          if (options.failure === 'link')
            return answer('120000 blob ' + PIN + '\t' + QUEUE_COMMAND_PATH + '\0');
        }
        const content = trees[rest[1]!]?.[rest[3]!];
        if (content === undefined) return answer('');
        const oid = String(objects.size + 1).padStart(40, '0');
        objects.set(oid, content);
        return answer(`100644 blob ${oid}\t${rest[3]!}\0`);
      }
      if (verb === 'cat-file' && rest[0] === 'blob') return answer(objects.get(rest[1]!)!);
      if (verb === 'merge-base') return answer('');
      if (verb === 'worktree') return answer('', options.failure === 'checkout' ? 1 : 0);
      if (verb === '-C' && rest[1] === 'rev-parse') return answer(`${PIN}\n`);
      if (verb === '-C' && rest[1] === 'status') return answer('');
      return answer('', 1);
    },
    run: (file, args, runOptions) => {
      if (options.failure === 'install' && args[0] === 'install') return answer('', 1);
      if (options.broken || (options.failure === 'throw' && args[2] === 'queue-run'))
        throw new Error('pinned tool threw');
      if (args[2] === 'queue-run' && options.failure === 'no-record') return answer('');
      if (args[2] === 'queue-run' && options.failure === 'no-status')
        return { ...answer(''), status: null };
      runs.push({ file, args, cwd: runOptions.cwd, env: { ...runOptions.env } });
      if (args[0] === 'install')
        return answer('', runOptions.cwd === places.checkout ? (options.install ?? 0) : 0);
      const exit = options.exit ?? 0;
      if (args[1] === 'gate' && args[2] === 'queue-plan' && exit === 0)
        files.set(`${places.plan}/manifest.json`, options.plan ?? MANIFEST);
      if (args[1] === 'verify' && exit === 0) files.set(places.verify + '/manifest.json', RUN);
      if (args[1] === 'gate' && args[2] === 'queue-run') {
        const gateExit = options.gateExit ?? 1;
        const outcome = gateExit === 0 ? 'passed' : 'blocked';
        const line = JSON.stringify({ outcome, exit: gateExit });
        files.set(`${places.out}/queue-run.json`, Buffer.from(line + '\n'));
        files.set(`${places.out}/report.md`, Buffer.from(`# Queue run of the gate: ${outcome}\n`));
        files.set(`${places.out}/decision.json`, Buffer.from('{}'));
        return answer('', gateExit);
      }
      return answer('', exit);
    },
    which: (name) => (options.failure === 'missing' ? null : `/usr/bin/${name}`),
    readFile: (file) => files.get(file) ?? null,
    makeNewFolder: () => true,
    writeFile: () => undefined,
    output: (name, value) => {
      outputs.push([name, value]);
    },
    readModule,
    node: '/usr/bin/node',
    api: async (apiPath) =>
      apiPath.startsWith('/rules/')
        ? { status: 200, text: RULES }
        : { status: 404, text: '{"message":"Not Found"}' },
  };
  const toolRuns = (verb: string) =>
    runs.filter(
      (entry) => entry.args[1] === verb.split(' ')[0] && entry.args[2] === verb.split(' ')[1],
    );
  return { sources, runs, outputs, places, token, toolRuns, files, environment };
}

const run = (world: ReturnType<typeof runWorld>, job: Job) => execute(world.sources, job);

test('G on a pull request checks the pin without starting the tool or writing queue output', async () => {
  for (const ancestor of [true, false]) {
    const world = runWorld({ ancestor });
    world.environment.GITHUB_EVENT_NAME = 'pull_request';
    world.environment.QUEUE_GATE_PLAN_RESULT = 'skipped';
    const result = await execute(
      {
        ...world.sources,
        eventText: () => JSON.stringify({ pull_request: { base: { ref: 'main' } } }),
        writeFile: () => assert.fail('no queue output on a pull request'),
      },
      'gate',
    );
    assert.equal(result.outcome?.mode, 'pull_request');
    assert.deepEqual(result.outcome.subjectReasons, []);
    assert.deepEqual(result.outcome.wouldRunReasons, ancestor ? [] : ['pin_not_on_main']);
    assert.equal(result.exitCode, ancestor ? 0 : 1);
    assert.deepEqual(world.runs, []);
  }
});

test('P: the pinned tool plans Q from Q and B with the token; the outputs name the manifest digest', async () => {
  const world = runWorld();
  const ran = await run(world, 'plan');
  assert.equal(ran.exitCode, 0, ran.lines.join('\n'));
  const [plan] = world.toolRuns('gate queue-plan');
  assert.ok(plan);
  assert.deepEqual(plan.args.slice(3, 10), [
    '--parts',
    '--remote',
    'https://github.com/o/r',
    '--repository-name',
    'o/r',
    '--base',
    COMMITS.B,
  ]);
  assert.equal(plan.args[plan.args.indexOf('--group') + 1], COMMITS.Q);
  assert.equal(plan.args[plan.args.indexOf('--out') + 1], world.places.plan);
  assert.equal(plan.env.GH_TOKEN, world.token);
  assert.deepEqual(Object.keys(plan.env).sort(), ['GH_TOKEN', 'HOME', 'PATH']);
  assert.deepEqual(world.outputs, [
    ['artifact', 'temrax-plan-1'],
    ['planned', 'true'],
    ['manifest', DIGEST],
    ['count', '1'],
    ['matrix', JSON.stringify({ include: [{ ...PART, tools: {} }] })],
    ['runner', GITHUB_RUNNER],
  ]);
});

test('P: a tool that plans nothing, or no pin, outputs no plan; P itself stays green', async () => {
  for (const options of [{ exit: 1 }, { exit: 3 }, { ancestor: false }]) {
    const world = runWorld(options);
    const ran = await run(world, 'plan');
    assert.equal(ran.exitCode, 0, JSON.stringify(options));
    assert.deepEqual(world.outputs, [
      ['artifact', 'temrax-plan-1'],
      ['planned', 'false'],
      ['manifest', ''],
      ['count', '0'],
      ['matrix', '{"include":[]}'],
      ['runner', GITHUB_RUNNER],
    ]);
  }
});

test('queue-gate runner allowlist matches scripts/ci/runner.ts', () => {
  assert.equal(GITHUB_RUNNER, CI_GITHUB_RUNNER);
  assert.deepEqual([...RUNNER_LABELS], [...CI_RUNNER_LABELS]);
  assert.equal(RUNNER_OUTPUT, 'runner');
});

test('P refuses an unknown or empty QUEUE_RUNNER before running the tool or writing outputs; the valid twin passes every allowed label', async () => {
  const refused = [
    undefined,
    '',
    ' ',
    'ubuntu-22.04',
    'ubuntu-latest ',
    ' ubuntu-latest',
    'Ubuntu-Latest',
    'ubicloud',
    'ubicloud-standard-16',
    'ubicloud-standard-4-arm',
    'ubicloud-standard-2,ubicloud-standard-4',
    'windows-latest',
    'self-hosted',
  ];
  for (const value of refused) {
    assert.throws(
      () => queueRunner(value),
      (error: unknown) =>
        error instanceof RunnerRefused &&
        RUNNER_LABELS.every((label) => error.message.includes(label)),
      `unit refusal: ${JSON.stringify(value)}`,
    );
    const world = runWorld();
    if (value === undefined) delete world.environment.QUEUE_RUNNER;
    else world.environment.QUEUE_RUNNER = value;
    const ran = await run(world, 'plan');
    assert.equal(ran.exitCode, 1, `plan refusal: ${JSON.stringify(value)}`);
    assert.deepEqual(world.runs, [], `no tool run: ${JSON.stringify(value)}`);
    assert.deepEqual(world.outputs, [], `no output: ${JSON.stringify(value)}`);
    assert.match(ran.lines.join('\n'), /wrapper_failed: QUEUE_RUNNER is /u);
  }

  for (const label of RUNNER_LABELS) {
    assert.equal(queueRunner(label), label);
    const world = runWorld();
    world.environment.QUEUE_RUNNER = label;
    const ran = await run(world, 'plan');
    assert.equal(ran.exitCode, 0, `${label}\n${ran.lines.join('\n')}`);
    assert.equal(world.toolRuns('gate queue-plan').length, 1, label);
    assert.deepEqual(world.outputs.at(-1), [RUNNER_OUTPUT, label]);
    assert.deepEqual(Object.keys(world.toolRuns('gate queue-plan')[0]!.env).sort(), [
      'GH_TOKEN',
      'HOME',
      'PATH',
    ]);
  }
});

test('V: Q is installed and run in its checkout with no token, after the tool is ready', async () => {
  const world = runWorld();
  const ran = await run(world, 'verify');
  assert.equal(ran.exitCode, 0, ran.lines.join('\n'));
  const installs = world.runs.filter((entry) => entry.args[0] === 'install');
  assert.deepEqual(
    installs.map((entry) => entry.cwd),
    ['/runner/temp/queue-gate-tool', world.places.checkout],
  );
  const qInstall = installs[1]!;
  assert.deepEqual(qInstall.args, [
    'install',
    '--frozen-lockfile',
    '--ignore-scripts',
    '--ignore-pnpmfile',
  ]);
  assert.deepEqual(qInstall.env, {
    PATH: '/usr/bin',
    HOME: '/home/runner',
    CI: 'true',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  });
  assert.deepEqual(world.outputs, [
    ['digest', '1:' + createHash('sha256').update(RUN).digest('hex')],
  ]);
  const [verify] = world.toolRuns('verify queue-run');
  assert.ok(verify);
  assert.equal(verify.args[verify.args.indexOf('--repository') + 1], world.places.checkout);
  assert.equal(verify.args[verify.args.indexOf('--plan') + 1], world.places.plan);
  assert.equal(verify.args[verify.args.indexOf('--out') + 1], world.places.verify);
  assert.deepEqual(Object.keys(verify.env).sort(), ['HOME', 'PATH']);
  // The twin: an install of Q that fails runs nothing of V.
  const failed = runWorld({ install: 1 });
  await run(failed, 'verify');
  assert.deepEqual(failed.toolRuns('verify queue-run'), []);
});

test('G keeps the history folder even when P supplies no valid digest', async () => {
  const digest = '9'.repeat(64);
  const world = runWorld({ digest });
  await run(world, 'gate');
  const [gate] = world.toolRuns('gate queue-run');
  assert.ok(gate);
  assert.equal(gate.args[gate.args.indexOf('--plan-digest') + 1], digest);
  assert.equal(gate.args[gate.args.indexOf('--history-out') + 1], world.places.history);
  assert.equal(gate.args.includes('--pin-tag'), false);
  assert.equal(gate.args[gate.args.indexOf('--pin-commit') + 1], PIN);
  assert.equal(gate.args[gate.args.indexOf('--workflow-sha') + 1], COMMITS.B);
  for (const missing of [undefined, '', 'not-a-digest', '9'.repeat(63)]) {
    const twin = runWorld({ digest: missing ?? '' });
    await run(twin, 'gate');
    const [plain] = twin.toolRuns('gate queue-run');
    assert.ok(plain);
    assert.ok(!plain.args.includes('--plan-digest'), String(missing));
    assert.equal(plain.args[plain.args.indexOf('--history-out') + 1], twin.places.history);
  }
});

const suite = partRules.tools([
  'scripts/test/checked-gh.test.ts',
  'packages/bench/test/resources-docker.test.ts',
  'packages/cli/test/stack-adapter.test.ts',
]);
const second = { index: 2, files: 'c'.repeat(64), tools: suite.tools };
const planBytes = (parts: unknown[]) =>
  Buffer.from(JSON.stringify({ kind: 'ci-verify-plan', schemaVersion: 2, parts }));
const plan = planBytes([PART, second]);

test('P hands out the ordered parts, with pinned tools only where they are needed', async () => {
  const world = runWorld({ plan });
  assert.equal((await run(world, 'plan')).exitCode, 0);
  const outputs = Object.fromEntries(world.outputs);
  assert.equal(outputs.count, '2');
  const matrix = JSON.parse(outputs.matrix!);
  assert.deepEqual(matrix, {
    include: [
      { ...PART, tools: {} },
      {
        ...second,
        tools: Object.fromEntries(suite.tools.map(({ name, ...identity }) => [name, identity])),
      },
    ],
  });
  for (const parts of [
    [],
    [second, PART],
    Array.from({ length: 9 }, (_, at) => ({ ...PART, index: at + 1 })),
    [{ ...PART, tools: [{ ...suite.tools[0], digest: '' }] }],
    [{ ...PART, tools: [{ ...suite.tools[0], name: 'other' }] }],
  ])
    assert.throws(() => matrixOf(planBytes(parts)));
  const changed = workflow();
  changed.jobs.verify.steps.find((step: Workflow) => step.id === 'python').uses =
    'actions/setup-python@' + 'f'.repeat(40);
  assert.throws(
    () =>
      checkPythonAction(
        matrix.include,
        Buffer.from('# prettier-ignore\n' + JSON.stringify(changed)),
      ),
    /Python setup/u,
  );
});

test('V installs by the CI identities and leaves the original search path intact', () => {
  const steps = workflow().jobs.verify.steps as Workflow[];
  const pnpm = steps.find((step) => String(step.uses).startsWith('pnpm/action-setup@'))!;
  assert.equal(
    'pnpm@' + pnpm.with.version,
    JSON.parse(own('package.json')!.toString('utf8')).packageManager,
  );
  const setup = (name: string) => steps.find((step) => step.id === name)!;
  for (const { name, digest } of suite.tools) {
    const step = setup(name);
    assert.equal(
      step.if,
      "${{ steps.planned.outputs.run == 'true' && matrix.tools." + name + ".version != '' }}",
    );
    if (name === 'python') {
      assert.equal(step.uses, 'actions/setup-python@' + digest);
      assert.equal(step.with['update-environment'], false);
      assert.equal(step.with['python-version'], '${{ matrix.tools.python.version }}');
      continue;
    }
    assert.equal(step.env.DIGEST, '${{ matrix.tools.' + name + '.digest }}');
    assert.equal(step.env.VERSION, '${{ matrix.tools.' + name + '.version }}');
    assert.ok(!step.run.includes('GITHUB_PATH'));
    if (name === 'postgres')
      assert.ok(step.run.includes('docker pull "postgres:$VERSION@sha256:$DIGEST"'));
    else {
      const check = step.run.indexOf('sha256sum --check --strict');
      assert.ok(
        check >= 0 && check < step.run.indexOf(name === 'pytest' ? 'pip install' : 'tar --extract'),
      );
    }
  }
  const wheels = setup('pytest').run as string;
  assert.deepEqual(wheels.split('\n').slice(0, 3), [
    'lock="$RUNNER_TEMP/queue-gate-requirements.txt"',
    'git -C "$GITHUB_WORKSPACE" cat-file blob "$GITHUB_WORKFLOW_SHA:.github/python/requirements.txt" > "$lock"',
    'echo "$DIGEST  $lock" | sha256sum --check --strict',
  ]);
  assert.ok(wheels.includes('--no-deps --only-binary=:all: --require-hashes -r "$lock"'));
  assert.ok(wheels.includes("-I -c 'import pytest; print(pytest.__version__)'"));
});

test('V passes the verified assignment, refusing any different input before installing Q', async () => {
  const digest = createHash('sha256').update(plan).digest('hex');
  const tools = suite.tools.map(({ name, version, digest }) => name + '@' + version + ':' + digest);
  const input = {
    QUEUE_GATE_COUNT: '2',
    QUEUE_GATE_INDEX: '2',
    QUEUE_GATE_FILES: second.files,
    QUEUE_GATE_TOOLS: tools.join(' '),
  };
  const assigned = async (change: Readonly<Record<string, string | undefined>>) => {
    const world = runWorld({ plan, digest });
    Object.assign(world.environment, input, change);
    const result = await run(world, 'verify');
    return { world, result };
  };
  const { world, result } = await assigned({});
  assert.equal(result.exitCode, 0, result.lines.join('\n'));
  const args = world.toolRuns('verify queue-run')[0]!.args;
  assert.deepEqual(args.slice(args.indexOf('--plan-digest'), -2), [
    '--plan-digest',
    digest,
    '--part',
    '2',
    '--parts',
    '2',
    ...tools.flatMap((tool) => ['--part-tool', tool]),
  ]);
  for (const change of [
    { QUEUE_GATE_PLAN_DIGEST: DIGEST },
    { QUEUE_GATE_COUNT: '3' },
    { QUEUE_GATE_INDEX: '3' },
    { QUEUE_GATE_INDEX: '0' },
    { QUEUE_GATE_FILES: FILES },
    { QUEUE_GATE_TOOLS: tools.slice(1).join(' ') },
    { QUEUE_GATE_TOOLS: tools.join(' ') + ' --other' },
  ]) {
    const refused = await assigned(change);
    assert.equal(refused.result.exitCode, 1);
    assert.ok(!refused.world.runs.some((entry) => entry.cwd === world.places.checkout));
    assert.deepEqual(refused.world.toolRuns('verify queue-run'), []);
  }
  const failed = runWorld({ exit: 1 });
  assert.equal((await run(failed, 'verify')).exitCode, 1);
  assert.deepEqual(failed.outputs, []);
});

test('only the legacy wire sends a label and the commit still has to be on main', async () => {
  const legacy = runWorld({ legacy: true });
  assert.equal((await run(legacy, 'plan')).exitCode, 0);
  const args = legacy.toolRuns('gate queue-plan')[0]!.args;
  assert.equal(args[args.indexOf('--pin-tag') + 1], 'pin-13');
  const stale = runWorld({ legacy: true, ancestor: false });
  assert.equal((await run(stale, 'gate')).exitCode, 1);
  assert.deepEqual(stale.runs, []);
});

test('the launcher and all four jobs must propagate failure', async () => {
  const rejected = (change: (jobs: Workflow) => void) => {
    const doc = workflow();
    change(doc.jobs);
    const bytes = Buffer.from('# prettier-ignore\n' + JSON.stringify(doc));
    assert.ok(checkWorkflow(bytes).reasons.length);
    return bytes;
  };
  for (const job of ['scope', 'plan', 'verify', 'gate'])
    rejected((jobs) => {
      jobs[job]['continue-on-error'] = true;
    });
  const launcher = (jobs: Workflow) =>
    jobs.gate.steps.find((s: Workflow) => s.run === 'node ' + SELF);
  rejected((jobs) => {
    launcher(jobs).run += ' || true';
  });
  rejected((jobs) => {
    launcher(jobs)['continue-on-error'] = true;
  });
  const candidate = rejected((jobs) => {
    launcher(jobs).if = 'false';
  });
  const result = await run(runWorld({ candidate, paths: [REQUIRED_PATH] }), 'gate');
  assert.equal(result.exitCode, 1);
  assert.ok(result.outcome?.wouldRunReasons.includes('workflow_launcher'));
});

test('a missing queue command at the protected pin is the only repair evidence', async () => {
  for (const paths of [['temrax.pin.json'], ['scripts/queue-gate/v5/main.ts']]) {
    const normal = runWorld({ paths });
    await run(normal, 'plan');
    assert.equal(new Map(normal.outputs).get('planned'), 'true');
    const gated = await run(normal, 'gate');
    assert.equal(gated.outcome?.repair, false);
    assert.equal(normal.toolRuns('gate queue-run').length, 1);
    assert.equal(gated.exitCode, 1);
  }
  for (const failure of [
    'missing',
    'checkout',
    'install',
    'throw',
    'no-status',
    'no-record',
    'lookup',
    'git',
    'link',
    'ancestry',
  ] as const) {
    const w = runWorld({
      paths: ['temrax.pin.json'],
      failure,
      ancestor: failure !== 'ancestry',
      absent: failure === 'ancestry',
    });
    const result = await run(w, 'gate');
    assert.equal(result.exitCode, 1, failure);
    assert.notEqual(result.outcome?.repair, true, failure);
  }
});

test('version 10 at either end keeps the required queue plan', async () => {
  const document = Buffer.from(
    JSON.stringify({
      schemaVersion: 10,
      operation: { mode: 'single-user' },
      delivery: { stages: [{ component: 'queue-gate', stage: 'required' }] },
    }),
  );
  const previous = Buffer.from(
    JSON.stringify({ ...JSON.parse(document.toString()), schemaVersion: 9 }),
  );
  const reference = await run(runWorld({ sourceConfig: previous, nextConfig: previous }), 'gate');
  assert.ok(reference.outcome);
  for (const options of [
    { sourceConfig: document, nextConfig: previous },
    { sourceConfig: previous, nextConfig: document },
  ]) {
    const gate = await run(runWorld(options), 'gate');
    assert.equal(gate.exitCode, reference.exitCode);
    assert.deepEqual(gate.outcome, reference.outcome);
    assert.ok(!gate.outcome.wouldRunReasons.includes('config_unreadable'));
    const world = runWorld(options);
    const answer = await run(world, 'plan');
    assert.equal(answer.exitCode, 0, answer.lines.join('\n'));
    assert.equal(world.toolRuns('gate queue-plan').length, 1);
  }
});

test('a bad project version at the source or candidate cannot fall back to observing', async () => {
  for (const version of [undefined, 0, 11, 5.5, '6', null]) {
    const document = Buffer.from(JSON.stringify({ schemaVersion: version }));
    const own = await run(runWorld({ sourceConfig: document }), 'gate');
    assert.equal(own.exitCode, 1);
    const next = await run(runWorld({ nextConfig: document }), 'gate');
    assert.equal(next.exitCode, 1);
    assert.ok(next.outcome?.wouldRunReasons.includes('config_unreadable'));
  }
});

test('P and G avoid a broken tool for a pin-only repair and still reject a bad workflow', async () => {
  const paths = ['temrax.pin.json'];
  const repair = runWorld({ paths, absent: true, broken: true });
  assert.equal((await run(repair, 'plan')).exitCode, 0);
  assert.equal(new Map(repair.outputs).get('planned'), 'false');
  const result = await run(repair, 'gate');
  assert.equal(result.exitCode, 0, result.lines.join('\n'));
  assert.equal(result.outcome?.repair, true);
  assert.deepEqual(repair.runs, []);
  for (const options of [{ paths: [...paths, 'notes.txt'] }, { paths, mode: 'team' as const }]) {
    const ordinary = runWorld({ ...options, absent: true, broken: true });
    assert.equal((await run(ordinary, 'gate')).exitCode, 1);
  }
  const bad = await run(
    runWorld({ paths: ['.github/workflows/queue-gate.yml'], malformed: true }),
    'gate',
  );
  assert.equal(bad.exitCode, 1);
  assert.ok(bad.outcome?.wouldRunReasons.length);
  const mixed = await run(
    runWorld({ paths: ['scripts/queue-gate/v5/main.ts', 'src/a.ts'] }),
    'gate',
  );
  assert.equal(mixed.outcome?.repair, false);
  assert.equal(mixed.exitCode, 1);
  assert.deepEqual(mixed.outcome?.gateReasons, ['queue_run_blocked']);
});

test('a failed P blocks G even on a single-user pin-only repair, and drops any plan digest', async () => {
  const paths = ['temrax.pin.json'];
  // P refuses an invalid runner even on a pin-only repair, leaving no outputs.
  const badPlan = runWorld({ paths, absent: true, broken: true });
  badPlan.environment.QUEUE_RUNNER = 'self-hosted';
  const planned = await run(badPlan, 'plan');
  assert.equal(planned.exitCode, 1);
  assert.deepEqual(badPlan.runs, []);
  assert.deepEqual(badPlan.outputs, []);

  // G receives P's non-success result and blocks instead of taking the repair shortcut.
  for (const planResult of ['failure', 'cancelled', 'skipped', '', undefined]) {
    const blockedRepair = runWorld({ paths, absent: true, broken: true });
    if (planResult === undefined) delete blockedRepair.environment.QUEUE_GATE_PLAN_RESULT;
    else blockedRepair.environment.QUEUE_GATE_PLAN_RESULT = planResult;
    const result = await run(blockedRepair, 'gate');
    assert.equal(result.exitCode, 1, String(planResult));
    assert.equal(result.outcome?.repair, false, String(planResult));
    assert.equal(result.outcome?.decision, 'would-block', String(planResult));
    assert.equal(result.outcome?.red, true, String(planResult));
    assert.ok(result.outcome?.gateReasons.includes('plan_failed'), String(planResult));
    assert.deepEqual(blockedRepair.runs, [], String(planResult));
  }

  // On a non-repair group with a failed P, G also drops any plan digest and blocks.
  const failedPlanGate = runWorld({ digest: '9'.repeat(64) });
  failedPlanGate.environment.QUEUE_GATE_PLAN_RESULT = 'failure';
  const gated = await run(failedPlanGate, 'gate');
  assert.equal(gated.exitCode, 1);
  assert.ok(gated.outcome?.gateReasons.includes('plan_failed'));
  const [gateCall] = failedPlanGate.toolRuns('gate queue-run');
  assert.ok(gateCall);
  assert.ok(!gateCall.args.includes('--plan-digest'));
  assert.ok(!gateCall.args.includes('--part-digest'));

  // Matching valid twin: P succeeds with an allowed runner and G completes the pin-only repair.
  const validRepair = runWorld({ paths, absent: true, broken: true });
  validRepair.environment.QUEUE_RUNNER = 'ubicloud-standard-8';
  assert.equal((await run(validRepair, 'plan')).exitCode, 0);
  assert.deepEqual(validRepair.outputs.at(-1), [RUNNER_OUTPUT, 'ubicloud-standard-8']);
  const repaired = await run(validRepair, 'gate');
  assert.equal(repaired.exitCode, 0, repaired.lines.join('\n'));
  assert.equal(repaired.outcome?.repair, true);
  assert.deepEqual(validRepair.runs, []);
});

test('G records the audit of its base and decides the same whether it is green, red, missing or unread', async () => {
  const names = [
    'Scan the whole history for secrets',
    'Scan the whole history with the general search list',
    'Prove the merge queue is the only path into main',
  ];
  const audit = (conclusion: string) => (apiPath: string) => {
    const state = { head_sha: COMMITS.B, run_attempt: 1, status: 'completed', conclusion };
    const repository = { id: ENTRY.repository_id };
    const body = apiPath.startsWith('/actions/runs?')
      ? {
          workflow_runs: [
            {
              ...state,
              id: 900,
              path: '.github/workflows/main-audit.yml',
              event: 'push',
              head_branch: 'main',
              repository,
              head_repository: repository,
            },
          ],
        }
      : {
          jobs: [
            {
              ...state,
              name: 'main-audit',
              run_id: 900,
              steps: names.map((name) => ({ name, status: 'completed', conclusion })),
            },
          ],
        };
    return { status: 200, text: JSON.stringify({ total_count: 1, ...body }) };
  };
  const audits = [
    [audit('success'), 'green; run 900 attempt 1'],
    [audit('failure'), 'base_audit_failed; run 900 attempt 1'],
    [() => ({ status: 200, text: '{"total_count":0,"workflow_runs":[]}' }), 'base_audit_missing'],
    [
      () => {
        throw new Error('GitHub does not answer');
      },
      'base_audit_unreadable',
    ],
  ] as const;
  const groups = [
    { exit: 0, decision: 'would-pass', gateReasons: [], exitCode: 0 },
    { exit: 1, decision: 'would-block', gateReasons: ['queue_run_blocked'], exitCode: 1 },
  ] as const;
  for (const group of groups)
    for (const [answers, recorded] of audits) {
      const world = runWorld();
      const written: string[] = [];
      const result = await execute({
        ...world.sources,
        run: (file, args, options) => {
          const ended = world.sources.run(file, args, options);
          return args[2] === 'queue-run' ? { ...ended, status: group.exit } : ended;
        },
        api: async (apiPath) =>
          apiPath.startsWith('/actions/') ? answers(apiPath) : world.sources.api(apiPath),
        writeFile: (_file, text) => void written.push(text),
      });
      const outcome = {
        mode: 'queue',
        stage: 'required',
        subjectReasons: [],
        pinReasons: [],
        wouldRunReasons: [],
        gateReasons: group.gateReasons,
        decided: true,
        decision: group.decision,
        red: group.exitCode === 1,
        repair: false,
      };
      assert.ok(
        result.lines.includes(`- base audit (observing, blocks nothing): ${recorded}`),
        result.lines.join('\n'),
      );
      assert.equal(result.exitCode, group.exitCode, recorded);
      assert.deepEqual(result.outcome, outcome, recorded);
      assert.deepEqual(written, [`${JSON.stringify({ wrapper: 'v5', outcome })}\n`], recorded);
    }
});

test('G asks for no audit on a pull request', async () => {
  const world = runWorld();
  world.environment.GITHUB_EVENT_NAME = 'pull_request';
  world.environment.QUEUE_GATE_PLAN_RESULT = 'skipped';
  const asked: string[] = [];
  const result = await execute({
    ...world.sources,
    eventText: () => JSON.stringify({ pull_request: { base: { ref: 'main' } } }),
    api: async (apiPath) => {
      asked.push(apiPath);
      return world.sources.api(apiPath);
    },
  });
  assert.equal(result.exitCode, 0, result.lines.join('\n'));
  assert.ok(asked.length > 0 && asked.every((apiPath) => apiPath.startsWith('/rules/')));
  assert.ok(!result.lines.some((line) => line.includes('base audit')));
});

function auditStages(stage: string) {
  return Buffer.from(
    JSON.stringify({
      schemaVersion: 10,
      operation: { mode: 'single-user' },
      delivery: {
        stages: [
          { component: 'queue-gate', stage: 'required' },
          { component: 'base-audit', stage: 'observing' },
          { component: 'base-audit', stage },
        ],
      },
    }),
  );
}

type AuditAnswer =
  'missing' | 'pending' | 'failure' | 'success' | 'unavailable' | 'jobs-unavailable';

async function judgeAudit(
  answers: readonly AuditAnswer[],
  options: Options = {},
  attempts: readonly number[] = [],
) {
  const world = runWorld({ sourceConfig: auditStages('required'), gateExit: 0, ...options });
  let elapsed = 0;
  const reads: number[] = [];
  const repository = { id: ENTRY.repository_id };
  const sources: WrapperSources = {
    ...world.sources,
    auditClock: {
      now: () => elapsed,
      sleep: async (ms) => {
        elapsed += ms;
      },
    },
    api: async (question) => {
      if (!question.startsWith('/actions/')) return world.sources.api(question);
      if (question.startsWith('/actions/runs?')) reads.push(elapsed);
      const answer = answers[Math.min(reads.length, answers.length) - 1]!;
      if (
        answer === 'unavailable' ||
        (answer === 'jobs-unavailable' && question.includes('/jobs?'))
      )
        throw new Error('no response');
      const result = {
        status: answer === 'pending' ? 'in_progress' : 'completed',
        conclusion:
          answer === 'pending' ? null : answer === 'jobs-unavailable' ? 'success' : answer,
        head_sha: COMMITS.B,
        run_attempt:
          attempts[Math.min(attempts.length, reads.length) - 1] ??
          Math.min(answers.length, reads.length),
      };
      const run = {
        ...result,
        id: 901,
        event: 'push',
        path: '.github/workflows/main-audit.yml',
        head_branch: 'main',
        repository,
        head_repository: repository,
      };
      const job = {
        ...result,
        name: 'main-audit',
        run_id: 901,
        steps: [
          'Determine audit scope',
          'Scan history for secrets',
          'Scan history with the general search list',
          'Prove the merge queue is the only path into main',
        ].map((name) => ({ name, status: 'completed', conclusion: 'success' })),
      };
      const body = question.startsWith('/actions/runs?')
        ? { workflow_runs: answer === 'missing' ? [] : [run] }
        : { jobs: [job] };
      return {
        status: 200,
        text: JSON.stringify({ total_count: answer === 'missing' ? 0 : 1, ...body }),
      };
    },
  };
  const result = await execute(sources);
  return { ...result, reads, elapsed };
}

test('G requires the exact base audit even when the proposal asks to observe', async () => {
  const nextConfig = auditStages('observing');
  const failed = await judgeAudit(['failure'], { nextConfig });
  assert.equal(failed.exitCode, 1);
  assert.deepEqual(failed.outcome?.gateReasons, ['base_audit_failed']);
  assert.equal(failed.outcome?.decision, 'would-block');
  const both = await judgeAudit(['failure'], { gateExit: 1 });
  assert.deepEqual(both.outcome?.gateReasons, ['queue_run_blocked', 'base_audit_failed']);
  const passed = await judgeAudit(['success'], { nextConfig });
  assert.equal(passed.exitCode, 0, passed.lines.join('\n'));
  assert.deepEqual(passed.reads, [0, 0]);
  assert.deepEqual(passed.outcome?.gateReasons, []);
  assert.ok(passed.lines.includes('- base audit (required): green; run 901 attempt 1'));
  const observing = await judgeAudit(['failure'], {
    sourceConfig: auditStages('observing'),
    nextConfig: auditStages('required'),
  });
  assert.equal(observing.exitCode, 0);
  assert.deepEqual(observing.reads, [0]);
});

test('G refuses a missing, pending or unreadable audit after five minutes and accepts recovery', async () => {
  for (const [value, reason] of [
    ['missing', 'base_audit_missing'],
    ['pending', 'base_audit_pending'],
    ['unavailable', 'base_audit_unreadable'],
  ] as const) {
    const blocked = await judgeAudit([value]);
    assert.equal(blocked.exitCode, 1);
    assert.deepEqual(blocked.outcome?.gateReasons, [reason]);
    assert.equal(blocked.elapsed, 300_000);
    assert.deepEqual(
      blocked.reads,
      Array.from({ length: 30 }, (_, index) => index * 10_000),
    );
    const recovered = await judgeAudit([value, 'success']);
    assert.equal(recovered.exitCode, 0, recovered.lines.join('\n'));
    assert.deepEqual(recovered.reads, [0, 10_000, 10_000]);
  }
});

test('G refuses a changed audit on its final read, including for a pin-only repair', async () => {
  const repair = { paths: ['temrax.pin.json'], absent: true, broken: true };
  for (const options of [{}, repair]) {
    const result = await judgeAudit(['success', 'failure'], options);
    assert.equal(result.exitCode, 1);
    assert.equal(result.outcome?.repair, options === repair);
    assert.deepEqual(result.outcome?.gateReasons, ['base_audit_failed']);
    assert.deepEqual(result.reads, [0, 0]);
    assert.equal((await judgeAudit(['success'], options)).exitCode, 0);
  }
});

test('G never accepts an older attempt after seeing the next one on the same base', async () => {
  const repair = { paths: ['temrax.pin.json'], absent: true, broken: true };
  for (const options of [{}, repair]) {
    const answers = ['pending', 'success', 'success'] as const;
    for (const attempts of [
      [2, 1, 1],
      [2, 2, 1],
    ]) {
      const stale = await judgeAudit(answers, options, attempts);
      assert.equal(stale.exitCode, 1);
      assert.equal(stale.outcome?.repair, options === repair);
      assert.deepEqual(stale.outcome?.gateReasons, ['base_audit_unreadable']);
    }
    const current = await judgeAudit(answers, options, [2, 2, 2]);
    assert.equal(current.exitCode, 0, current.lines.join('\n'));
    assert.deepEqual(current.reads, [0, 10_000, 10_000]);
  }
});

test('a failed job lookup cannot erase a newer run attempt', async () => {
  const answers = ['jobs-unavailable', 'success'] as const;
  const stale = await judgeAudit(answers, {}, [2, 1]);
  assert.equal(stale.exitCode, 1);
  assert.deepEqual(stale.outcome?.gateReasons, ['base_audit_unreadable']);
  assert.equal((await judgeAudit(answers, {}, [2, 2])).exitCode, 0);
});

test('G cannot combine two different audit runs during confirmation', async () => {
  for (const [next, expected] of [
    [901, null],
    [902, 'base_audit_unreadable'],
  ] as const) {
    let id = 901;
    const audit = auditWindow(async () => ({ reason: null, run: { id, attempt: 1 } }));
    assert.equal((await audit.wait()).reason, null);
    id = next;
    assert.equal((await audit.confirm()).reason, expected);
  }
});

test('the final green answer must arrive within the original five minutes', async () => {
  for (const [end, expected] of [
    [299_999, null],
    [300_000, 'base_audit_unreadable'],
  ] as const) {
    let now = 0;
    const audit = auditWindow(
      async () => {
        now = now === 0 ? 290_000 : end;
        return { reason: null, run: { id: 901, attempt: 1 } };
      },
      { now: () => now, sleep: async () => assert.fail('a green audit needs no retry') },
    );
    assert.equal((await audit.wait()).reason, null);
    assert.equal((await audit.confirm()).reason, expected);
  }
});

test('G refuses an invalid audit stage on the trusted base and in the successor', async () => {
  const invalid = auditStages('unknown');
  const base = await judgeAudit(['success'], { sourceConfig: invalid });
  assert.equal(base.exitCode, 1);
  assert.deepEqual(base.reads, []);
  const next = await judgeAudit(['success'], { nextConfig: invalid });
  assert.equal(next.exitCode, 1);
  assert.deepEqual(next.outcome?.wouldRunReasons, ['config_stage_unreadable']);
});

// The trusted plan and the pinned verdict supply the subject independently of the approval.
const repairHead = '8'.repeat(40);
const repairText = `Repair 4242 B ${COMMITS.B} PR 12 H ${repairHead} Q ${COMMITS.Q} run 77/1`;

test('P shows the exact repair request only for a required base audit', async () => {
  const subject = { base: COMMITS.B, group: COMMITS.Q, pullRequest: 12, head: repairHead };
  const plan = Buffer.from(JSON.stringify({ ...JSON.parse(MANIFEST.toString()), subject }));
  for (const stage of ['required', 'observing'] as const) {
    const result = await run(runWorld({ sourceConfig: auditStages(stage), plan }), 'plan');
    assert.equal(result.exitCode, 0);
    assert.equal(
      result.lines.some((line) => line.includes('`' + repairText + '`')),
      stage === 'required',
    );
  }
});

test('the separate approval is manual on main and runs no request as code', () => {
  const raw = own('.github/workflows/queue-repair.yml')!.toString('utf8');
  const request = parseExactJson(raw.slice('# prettier-ignore\n'.length)) as Workflow;
  assert.deepEqual(Object.keys(request.on), ['workflow_dispatch']);
  assert.equal(request['run-name'], '${{ inputs.repair }}');
  assert.deepEqual(request.permissions, {});
  assert.deepEqual(Object.keys(request.jobs), ['check', 'approve']);
  const { check, approve } = request.jobs;
  assert.equal(
    check.if,
    "github.ref == 'refs/heads/main' && github.run_attempt == '1' && vars.QUEUE_REPAIR_OWNER != ''",
  );
  assert.deepEqual(check.permissions, { actions: 'read' });
  assert.equal(check.steps.length, 1);
  assert.match(check.steps[0].run, /gh api .*\/environments\/base-audit-repair/);
  assert.equal(approve.needs, 'check');
  assert.equal(approve.if, "needs.check.outputs.existing == 'base-audit-repair'");
  assert.equal(approve.environment, '${{ needs.check.outputs.existing }}');
  assert.equal(approve.name, request['run-name']);
  assert.equal(approve.permissions, undefined);
  assert.deepEqual(approve.steps, [{ run: "echo 'Approval recorded by GitHub'" }]);
  assert.doesNotMatch(raw, /\buses\b|secrets\./u);
  assert.equal(raw.match(/inputs\.repair/gu)?.length, 2);
  assert.equal(workflow().jobs.gate.env.QUEUE_REPAIR_OWNER, '${{ vars.QUEUE_REPAIR_OWNER }}');
});

function repairAnswers() {
  const repository = { id: 4242 };
  const environment = { id: 19, name: 'base-audit-repair' };
  const user = { id: 59 };
  return {
    dispatch: {
      id: 83,
      event: 'workflow_dispatch',
      path: '.github/workflows/queue-repair.yml',
      head_branch: 'main',
      head_sha: COMMITS.B,
      repository,
      head_repository: repository,
      run_attempt: 1,
      display_title: repairText,
      status: 'completed',
      conclusion: 'success',
    },
    policy: {
      ...environment,
      protection_rules: [
        { type: 'required_reviewers', reviewers: [{ type: 'User', reviewer: user }] },
      ],
    },
    reviews: [{ state: 'approved', environments: [environment], user }],
    pr: {
      state: 'open',
      number: 12,
      base: { ref: 'main', repo: repository },
      head: { sha: repairHead, repo: repository },
    },
  };
}

async function judgeRepair(
  proof = repairAnswers(),
  reason: 'failure' | 'missing' | 'pending' | 'unknown' | 'lost' = 'failure',
  gateExit: 0 | 1 = 0,
) {
  const world = runWorld({ sourceConfig: auditStages('required'), gateExit });
  world.environment.QUEUE_REPAIR_OWNER = '59';
  let time = 0;
  const job = {
    repository: 'o/r',
    run: { id: 77, attempt: 1 },
    pullRequest: 12,
    base: COMMITS.B,
    group: COMMITS.Q,
    head: repairHead,
    outcome: 'passed',
    exit: gateExit,
  };
  const response = (value: unknown) => ({ status: 200, text: JSON.stringify(value) });
  const result = await execute(
    {
      ...world.sources,
      auditClock: {
        now: () => time,
        sleep: async (ms) => {
          time += ms;
        },
      },
      run: (file, args, options) => {
        const ended = world.sources.run(file, args, options);
        if (args[2] === 'queue-run')
          world.files.set(world.places.out + '/queue-run.json', Buffer.from(JSON.stringify(job)));
        return ended;
      },
      api: async (path) => {
        if (path.startsWith('/actions/runs?')) {
          const repository = { id: 4242 };
          const runs =
            reason === 'missing' || (reason === 'lost' && time > 0)
              ? []
              : [
                  {
                    id: 901,
                    repository,
                    head_repository: repository,
                    head_branch: 'main',
                    head_sha: COMMITS.B,
                    path: '.github/workflows/main-audit.yml',
                    event: 'push',
                    run_attempt: 1,
                    status: reason === 'pending' || reason === 'lost' ? 'in_progress' : 'completed',
                    conclusion: reason === 'failure' ? reason : null,
                  },
                ];
          return response({ total_count: runs.length, workflow_runs: runs });
        }
        if (path === '/environments/base-audit-repair') return response(proof.policy);
        if (path === '/pulls/12') return response(proof.pr);
        if (path === '/actions/runs/83/approvals') return response(proof.reviews);
        if (
          path ===
          '/actions/workflows/queue-repair.yml/runs?event=workflow_dispatch&branch=main&head_sha=' +
            COMMITS.B +
            '&per_page=100'
        )
          return response({ total_count: 1, workflow_runs: [proof.dispatch] });
        return world.sources.api(path);
      },
    },
    'gate',
  );
  assert.equal(result.outcome?.repair, false);
  return result;
}

test('only an exact protected approval can admit a repair on a failed or missing audit', async () => {
  for (const reason of ['failure', 'missing'] as const) {
    const valid = await judgeRepair(repairAnswers(), reason);
    assert.equal(valid.exitCode, 0, valid.lines.join('\n'));
    assert.ok(valid.lines.some((line) => line.includes(repairText)));
    const denied = repairAnswers();
    denied.reviews = [];
    assert.equal((await judgeRepair(denied, reason)).exitCode, 1);
  }
  for (const state of ['pending', 'unknown', 'lost'] as const)
    assert.equal((await judgeRepair(repairAnswers(), state)).exitCode, 1, state);
  assert.equal((await judgeRepair(repairAnswers(), 'failure', 1)).exitCode, 1);
});

test('the approval cannot move to a different repository, base, PR, head, group, run or attempt', async () => {
  for (const [from, to] of [
    ['4242', '4243'],
    [COMMITS.B, '1'.repeat(40)],
    ['PR 12', 'PR 13'],
    [repairHead, 'a'.repeat(40)],
    [COMMITS.Q, '6'.repeat(40)],
    ['77/1', '78/1'],
    ['77/1', '77/2'],
  ] as const) {
    const proof = repairAnswers();
    proof.dispatch.display_title = repairText.replace(from, to);
    assert.equal((await judgeRepair(proof)).exitCode, 1, from);
  }
  const pushed = repairAnswers();
  pushed.pr.head.sha = '9'.repeat(40);
  assert.equal((await judgeRepair(pushed)).exitCode, 1);
});

test('a different approver, environment, workflow or replay cannot authorize a repair', async () => {
  const changes: ((proof: ReturnType<typeof repairAnswers>) => void)[] = [
    (p) => {
      p.reviews[0]!.user = { id: 60 };
    },
    (p) => {
      p.reviews[0]!.state = 'rejected';
    },
    (p) => {
      p.reviews[0]!.environments[0]!.id++;
    },
    (p) => {
      p.policy.protection_rules = [];
    },
    (p) => {
      p.policy.protection_rules[0]!.reviewers.push({ type: 'User', reviewer: { id: 60 } });
    },
    (p) => {
      p.dispatch.run_attempt = 2;
    },
    (p) => {
      p.dispatch.path = '.github/workflows/other.yml';
    },
    (p) => {
      p.dispatch.head_repository = { id: 999 };
    },
    (p) => {
      p.dispatch.head_sha = COMMITS.Q;
    },
    (p) => {
      p.dispatch.conclusion = 'failure';
    },
  ];
  for (const change of changes) {
    const proof = repairAnswers();
    change(proof);
    assert.equal((await judgeRepair(proof)).exitCode, 1, String(change));
  }
});
