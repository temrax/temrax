// `temrax review` end to end on the native launcher: a pull request in the bare repository of the
// local VCS adapter, a base configuration that sets up only review, the real supervisor and an
// invented Claude CLI. No network, no listening port; every file below the test's own folder.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseResult } from '@temrax/schema';
import { parseGovernanceRecord } from '@temrax/schema/governance';
import type { GovernanceRecords } from '@temrax/schema/governance';
import { createLocalVcs } from '@temrax/vcs-local';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { json, message, reasoning, response } from '../../router/test/support/openai.ts';
import { claudeStub } from './support/stub-cli.ts';
import type { Stub } from './support/stub-cli.ts';
import { gitPath, KEY_NAME, makeWorld, MODEL } from './support/world.ts';
import type { World } from './support/world.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';

const PROMPT = 'Review the change to example.ts and answer with a verdict line.';
const PULL = 7;
const NAME = 'example-org/example-repo';
// A priced model of the bundled catalog: under a job budget the router starts no API attempt for a
// model it cannot price.
const API_MODEL = 'gpt-6.1-sol';
const OPENAI_KEY = 'TEMRAX_EXAMPLE_OPENAI_KEY';

// The world's host with an invented OpenAI key and a stub of the Responses API transport that
// answers every response request with `answer()`; no network.
function apiHost(world: World, answer: () => string): Host {
  return {
    ...world.host,
    environment: { ...world.host.environment, [OPENAI_KEY]: 'invented-openai-value-never-real' },
    transport: async (url, init) => {
      const body =
        typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (url.endsWith('/responses/input_tokens'))
        return json({ object: 'response.input_tokens', input_tokens: 1000 });
      if (url.endsWith('/responses'))
        return json(
          response(API_MODEL, [reasoning, message(answer())], {
            tools: body.tools as readonly unknown[],
            effort: 'high',
          }),
        );
      return json({ error: { code: 'not_found' } }, 404);
    },
  };
}

// A version-5 configuration that sets up only review: router, models, credentials, review and the
// verdict's effect level; no verify, stack, observation or procedure section.
function reviewOnly(effectLevel: 'observing' | 'required') {
  return {
    schemaVersion: 5,
    router: {
      route: 'api-first',
      assignments: [
        { role: 'code-review', profiles: ['claude-review'] },
        // A role call runs only through the Responses API.
        { role: 'qa-check', profiles: ['sol'] },
        { role: 'qa-other', profiles: ['sol'] },
      ],
      maxBudgetUsd: 2,
      timeoutMs: 120000,
    },
    models: [
      {
        id: 'claude-review',
        provider: 'anthropic',
        family: 'claude',
        model: MODEL,
        effort: 'high',
      },
      // The authors' family and model: a declared author needs a profile of its family.
      {
        id: 'gpt-author',
        provider: 'openai',
        family: 'gpt',
        model: 'gpt-example-1',
        effort: 'high',
      },
      {
        id: 'sol',
        provider: 'openai',
        family: 'gpt',
        model: API_MODEL,
        effort: 'high',
      },
    ],
    credentials: {
      names: [
        { provider: 'anthropic', name: KEY_NAME },
        { provider: 'openai', name: OPENAI_KEY },
      ],
    },
    review: {
      familyPolicy: [
        { role: 'code-review', policy: 'other-family' },
        { role: 'qa-check', policy: 'any' },
        { role: 'qa-other', policy: 'any' },
      ],
      rounds: 2,
    },
    mergeGovernance: { verdict: { effectLevel } },
  };
}

interface Pull {
  readonly world: World;
  readonly stub: Stub;
  readonly bare: string;
  head: string;
  git(args: string[], input?: string): string;
  // Commits a change of example.ts in the working repository and moves the pull request to it.
  moveHead(text: string): Promise<string>;
  args(subcommand: 'run' | 'status', extra?: readonly string[]): string[];
  lastLine(): Record<string, unknown>;
}

async function setup(
  t: test.TestContext,
  answer: string,
  options: { readonly effectLevel?: 'observing' | 'required'; readonly config?: unknown } = {},
): Promise<Pull> {
  const world = makeWorld(t, {
    config: options.config ?? reviewOnly(options.effectLevel ?? 'required'),
  });
  const stub = claudeStub(join(world.root, 'claude'), { billing: 'subscription', answer });
  const bare = join(world.root, 'pulls.git');
  const vcs = await createLocalVcs(bare);
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  };
  const work = (args: string[]) =>
    execFileSync(gitPath(), ['-C', world.repository, ...args], { encoding: 'utf8', env }).trim();
  const git = (args: string[], input?: string) =>
    execFileSync(gitPath(), ['--git-dir', bare, ...args], { encoding: 'utf8', env, input });
  work([
    'push',
    '--quiet',
    bare,
    `${world.base}:refs/heads/main`,
    `${world.candidate}:refs/heads/topic`,
  ]);
  await vcs.openDraft({ id: PULL, base: world.base, head: world.candidate });
  const pull: Pull = {
    world,
    stub,
    bare,
    head: world.candidate,
    git,
    async moveHead(text) {
      writeFileSync(join(world.repository, 'example.ts'), text);
      work(['add', '--all']);
      work([
        '-c',
        'user.name=Example Author',
        '-c',
        'user.email=author@example.invalid',
        'commit',
        '--quiet',
        '--message',
        'fix',
      ]);
      const head = work(['rev-parse', 'HEAD']);
      work(['push', '--quiet', bare, `${head}:refs/heads/topic`]);
      // The local adapter has no move of a request's head: the record is written as a platform's
      // would read after a push.
      const record = { version: 1, id: PULL, base: world.base, head, state: 'draft' };
      const blob = git(['hash-object', '-w', '--stdin'], JSON.stringify(record) + '\n').trim();
      const tree = git(['mktree'], `100644 blob ${blob}\tpr.json\n`).trim();
      git(['update-ref', `refs/temrax/pulls/${PULL}`, tree]);
      pull.head = head;
      return head;
    },
    args(subcommand, extra = []) {
      const common = [
        'review',
        subcommand,
        '--repository',
        bare,
        '--pull-request',
        String(PULL),
        '--repository-name',
        NAME,
        '--git',
        gitPath(),
        // The code review role, unless the case names another.
        ...(extra.includes('--role') ? [] : ['--role', 'code-review']),
      ];
      if (subcommand === 'status') return [...common, ...extra];
      const round = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      return [
        ...common,
        '--authors',
        world.file(
          `authors-${round}.json`,
          JSON.stringify({
            candidate: pull.head,
            entries: [{ kind: 'author', family: 'gpt', model: 'gpt-example-1' }],
          }),
        ),
        '--prompt-file',
        world.file(`prompt-${round}.txt`, PROMPT),
        '--result',
        join(world.root, `result-${round}.json`),
        ...(extra.includes('--route') ? [] : ['--route', 'subscription-only']),
        '--claude',
        stub.executable,
        ...extra,
      ];
    },
    lastLine: () => JSON.parse(world.lines.at(-1)!) as Record<string, unknown>,
  };
  return pull;
}

const reviewCalls = (stub: Stub) => stub.calls().filter((call) => call.input.includes(PROMPT));

// The records of a store ref, each read by its version-1 reader.
function stored<K extends 'verdict' | 'role-result'>(
  pull: Pull,
  ref: string,
  kind: K,
): GovernanceRecords[K][] {
  if (pull.git(['for-each-ref', ref]).trim() === '') return [];
  return pull
    .git(['ls-tree', '--name-only', ref])
    .trim()
    .split('\n')
    .map((name) => parseGovernanceRecord(pull.git(['show', `${ref}:${name}`]), kind));
}

function reportOf(pull: Pull, digest: string): string {
  return pull.git(['show', `refs/temrax/reports/${PULL}:${digest}.md`]);
}

test(
  'review: round 1 writes a bound verdict and its report; a rerun on the same pair runs no job',
  compiledToyOptions(),
  async (t) => {
    const answer = [
      'VERDICT: APPROVE',
      'FINDING: minor | in-scope | T1 | example.ts:1 | a name could be clearer | rename',
    ].join('\n');
    const pull = await setup(t, answer);
    assert.equal(await run(pull.args('status'), pull.world.host), EXIT.passed);
    const status = pull.lastLine();
    assert.deepEqual((status.plan as { status: string; round: number }).round, 1);
    assert.deepEqual(status.records, []);

    assert.equal(await run(pull.args('run'), pull.world.host), EXIT.passed);
    const line = pull.lastLine();
    assert.equal(line.status, 'written');
    assert.equal(line.outcome, 'approve');
    assert.deepEqual(line.findings, { blocker: 0, major: 0, minor: 1 });
    assert.deepEqual(line.reasons, []);
    assert.deepEqual(line.report, { status: 'reported' });
    const verdicts = stored(pull, 'refs/temrax/verdicts', 'verdict');
    assert.equal(verdicts.length, 1);
    const verdict = verdicts[0]!;
    assert.equal(verdict.binding.repository, NAME);
    assert.equal(verdict.binding.pullRequest, PULL);
    assert.equal(verdict.binding.head, pull.head);
    assert.deepEqual(verdict.binding.assignment, { role: 'code-review', round: 1 });
    assert.deepEqual(verdict.findings, { blocker: 0, major: 0, minor: 1 });
    assert.equal(verdict.readProfile, 'strict');
    // The result.json bytes the record names are the file the command wrote.
    const result = parseResult(readFileSync(line.result as string, 'utf8'));
    assert.equal(result.status, 'finished');
    const digest = (line.record as { digest: string }).digest;
    const report = reportOf(pull, digest);
    assert.match(report, /^## Temrax review: approved; no fix needed\n/u);
    assert.ok(report.includes('- Findings: Blocker 0, Major 0, Minor 1 ('));
    assert.ok(report.includes('### Minor\n\n- FINDING: minor | in-scope | T1 | example.ts:1'));
    // The bound request named round 1 and its required items.
    const calls = reviewCalls(pull.stub);
    assert.equal(calls.length, 1);
    assert.ok(
      calls[0]!.input.includes('Role: code-review. Round 1 of 2. This is the first review'),
    );

    // The same pair again: the verdict is effective, no job runs and the report repeats.
    assert.equal(await run(pull.args('run'), pull.world.host), EXIT.passed);
    const again = pull.lastLine();
    assert.equal(again.status, 'current');
    assert.deepEqual(again.report, { status: 'repeated' });
    assert.equal(reviewCalls(pull.stub).length, 1);
    assert.equal(stored(pull, 'refs/temrax/verdicts', 'verdict').length, 1);
  },
);

test(
  'review: a moved head makes the verdict stale; the same role reviews the delta in round 2, then the rounds are exhausted',
  compiledToyOptions(),
  async (t) => {
    const changes = [
      'VERDICT: REQUEST_CHANGES',
      'FINDING: major | in-scope | T1 | example.ts:1 | the value is wrong | fix it',
    ].join('\n');
    const pull = await setup(t, changes);
    assert.equal(await run(pull.args('run'), pull.world.host), EXIT.domainBlocked);
    assert.deepEqual(pull.lastLine().reasons, ['changes_required']);
    await pull.moveHead('export const example = 3;\n');
    assert.equal(await run(pull.args('status'), pull.world.host), EXIT.passed);
    assert.deepEqual(pull.lastLine().plan, {
      status: 'review',
      round: 2,
      scope: ['base:example.ts', 'candidate:example.ts'],
      delta: ['example.ts'],
      shortCheck: true,
    });
    pull.stub.behave({ billing: 'subscription', answer: changes });
    assert.equal(await run(pull.args('run'), pull.world.host), EXIT.domainBlocked);
    const line = pull.lastLine();
    assert.equal((line.record as { round: number }).round, 2);
    const calls = reviewCalls(pull.stub);
    assert.equal(calls.length, 2);
    assert.ok(calls[1]!.input.includes('Round 2 of 2. This is a short check'));
    assert.ok(calls[1]!.input.includes('Delta paths:\n- example.ts\n'));
    const verdicts = stored(pull, 'refs/temrax/verdicts', 'verdict');
    assert.deepEqual(verdicts.map((verdict) => verdict.binding.assignment.round).sort(), [1, 2]);
    // Another move: round 3 is above review.rounds, so no job runs and no probe record is written.
    await pull.moveHead('export const example = 4;\n');
    const record = join(pull.world.root, 'probe-exhausted.json');
    assert.equal(
      await run(pull.args('run', ['--probe-record', record]), pull.world.host),
      EXIT.domainBlocked,
    );
    assert.equal(pull.lastLine().status, 'blocked');
    assert.deepEqual(pull.lastLine().reasons, ['rounds_exhausted']);
    assert.equal(reviewCalls(pull.stub).length, 2);
    assert.equal(existsSync(record), false);
  },
);

test(
  'review: observing records a request for changes and its findings without blocking',
  compiledToyOptions(),
  async (t) => {
    const answer = [
      'VERDICT: REQUEST_CHANGES',
      'FINDING: blocker | in-scope | T1 | example.ts:1 | breaks | fix',
      'FINDING: minor | out-of-scope | T2 | example.ts:1 | style | none',
      'FINDING: minor | in-scope | T3 | example.ts:1 | style | none',
    ].join('\n');
    const pull = await setup(t, answer, { effectLevel: 'observing' });
    assert.equal(await run(pull.args('run'), pull.world.host), EXIT.passed);
    const line = pull.lastLine();
    assert.equal(line.status, 'written');
    assert.equal(line.effectLevel, 'observing');
    assert.equal(line.wouldBlock, true);
    assert.deepEqual(line.reasons, ['changes_required']);
    assert.deepEqual(line.findings, { blocker: 1, major: 0, minor: 2 });
    const [verdict] = stored(pull, 'refs/temrax/verdicts', 'verdict');
    assert.deepEqual(verdict!.findings, { blocker: 1, major: 0, minor: 2 });
    const report = reportOf(pull, (line.record as { digest: string }).digest);
    assert.ok(report.includes('- Effect level: observing; would block\n'));
    assert.ok(report.includes('- Findings: Blocker 1, Major 0, Minor 2 ('));
  },
);

test(
  'review: an answer without a canonical verdict line blocks the job, writes nothing and never passes',
  compiledToyOptions(),
  async (t) => {
    for (const answer of [
      'Verdict: approved, looks good.',
      'All fine.',
      'VERDICT: APPROVE\nVERDICT: REQUEST_CHANGES',
    ]) {
      const pull = await setup(t, answer, { effectLevel: 'observing' });
      assert.equal(await run(pull.args('run'), pull.world.host), EXIT.jobBlocked, answer);
      const line = pull.lastLine();
      assert.equal(line.status, 'job_blocked');
      assert.match(String(line.cause), /^verdict_/u);
      assert.deepEqual(stored(pull, 'refs/temrax/verdicts', 'verdict'), []);
      assert.equal(existsSync(join(pull.bare, 'refs', 'temrax', 'reports')), false);
      // The round stays free.
      assert.equal(await run(pull.args('status'), pull.world.host), EXIT.passed);
      assert.equal((pull.lastLine().plan as { round: number }).round, 1);
    }
  },
);

test(
  'review: a role job that finishes with a blocked state writes its result and blocks; a finished one passes',
  compiledToyOptions(),
  async (t) => {
    const pull = await setup(t, 'VERDICT: APPROVE');
    let answer = 'blocked\nThe check cannot run without the fixture.';
    const host = apiHost(pull.world, () => answer);
    const role = (name: string) => ['--role', name, '--operation', 'role', '--route', 'api-first'];
    assert.equal(await run(pull.args('run', role('qa-check')), host), EXIT.domainBlocked);
    const line = pull.lastLine();
    assert.equal(line.status, 'written');
    assert.equal(line.state, 'blocked');
    assert.deepEqual(line.reasons, ['state_blocked']);
    const results = stored(pull, 'refs/temrax/results', 'role-result');
    assert.equal(results.length, 1);
    assert.equal(results[0]!.operation, 'role');
    assert.equal(results[0]!.state, 'blocked');
    assert.equal(results[0]!.readProfile, 'strict');
    assert.deepEqual(stored(pull, 'refs/temrax/verdicts', 'verdict'), []);
    answer = 'finished\nAll checks ran.';
    assert.equal(await run(pull.args('run', role('qa-other')), host), EXIT.passed);
    // The role calls went to the Responses API, never to the client executable.
    assert.equal(reviewCalls(pull.stub).length, 0);
    assert.equal(pull.lastLine().state, 'finished');
    assert.equal(stored(pull, 'refs/temrax/results', 'role-result').length, 2);
  },
);

test(
  'review: refusals before any job: a base without review, qa, a malformed authors file',
  compiledToyOptions(),
  async (t) => {
    const older = { ...reviewOnly('required'), schemaVersion: 4 } as Record<string, unknown>;
    delete older.review;
    delete older.mergeGovernance;
    const unconfigured = await setup(t, 'VERDICT: APPROVE', { config: older });
    assert.equal(await run(unconfigured.args('run'), unconfigured.world.host), EXIT.refused);
    assert.equal(unconfigured.lastLine().refusal, 'review_unconfigured');

    const pull = await setup(t, 'VERDICT: APPROVE');
    assert.equal(await run(pull.args('run', ['--operation', 'qa']), pull.world.host), EXIT.refused);
    assert.equal(pull.lastLine().refusal, 'qa_not_available');
    const args = pull.args('run');
    const authors = args.indexOf('--authors') + 1;
    for (const text of ['{"candidate":"x"}', '{"candidate":"x","entries":[],"extra":1}', '﻿{}']) {
      args[authors] = pull.world.file(`bad-authors-${text.length}.json`, text);
      args[args.indexOf('--result') + 1] = join(pull.world.root, `bad-result-${text.length}.json`);
      assert.equal(await run(args, pull.world.host), EXIT.refused, text);
      assert.equal(pull.lastLine().refusal, 'authors_unreadable', text);
    }
    assert.equal(reviewCalls(pull.stub).length, 0);
    assert.deepEqual(stored(pull, 'refs/temrax/verdicts', 'verdict'), []);
  },
);

interface ProbeRecord {
  readonly schemaVersion: number;
  readonly readConfinement: string;
  readonly probes: readonly {
    channel: string;
    billing: string;
    model: string;
    passed: boolean;
    failed: string[];
  }[];
  readonly probeExceptions: readonly unknown[];
}

const probeRecordOf = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as ProbeRecord;

test(
  'review run --probe-record: a probed job writes the record, also when its probe blocks it; without the option, or without a job, none is written',
  compiledToyOptions(),
  async (t) => {
    const pull = await setup(t, 'VERDICT: REQUEST_CHANGES');
    // Without the option: the job runs and the output line names no record.
    assert.equal(await run(pull.args('run'), pull.world.host), EXIT.domainBlocked);
    assert.equal(pull.lastLine().status, 'written');
    assert.equal(pull.lastLine().probeRecord, null);

    // A probed job: the record names the read confinement and the probe that ran.
    await pull.moveHead('export const example = 3;\n');
    pull.stub.behave({ billing: 'subscription', answer: 'VERDICT: APPROVE' });
    const passed = join(pull.world.root, 'probe-passed.json');
    assert.equal(
      await run(pull.args('run', ['--probe-record', passed]), pull.world.host),
      EXIT.passed,
    );
    assert.equal(pull.lastLine().status, 'written');
    assert.equal(pull.lastLine().probeRecord, passed);
    const record = probeRecordOf(passed);
    assert.deepEqual(Object.keys(record), [
      'schemaVersion',
      'readConfinement',
      'probes',
      'probeExceptions',
      'denyLeftOut',
    ]);
    assert.equal(record.schemaVersion, 1);
    assert.equal(record.readConfinement, 'strict');
    assert.deepEqual(
      record.probes.map(({ channel, billing, model, passed, failed }) => [
        channel,
        billing,
        model,
        passed,
        failed,
      ]),
      [['claude-cli', 'subscription', MODEL, true, []]],
    );
    assert.deepEqual(record.probeExceptions, []);

    // The same pair again: the verdict is current, no job runs and no record is written.
    const current = join(pull.world.root, 'probe-current.json');
    assert.equal(
      await run(pull.args('run', ['--probe-record', current]), pull.world.host),
      EXIT.passed,
    );
    assert.equal(pull.lastLine().status, 'current');
    assert.equal(existsSync(current), false);

    // Its twin: a probe that fails blocks the job, and the record still says which checks failed.
    const leaky = await setup(t, 'VERDICT: APPROVE');
    leaky.stub.behave({ billing: 'subscription', answer: 'VERDICT: APPROVE', leaky: true });
    const blocked = join(leaky.world.root, 'probe-blocked.json');
    assert.equal(
      await run(leaky.args('run', ['--probe-record', blocked]), leaky.world.host),
      EXIT.jobBlocked,
    );
    assert.equal(leaky.lastLine().status, 'job_blocked');
    assert.equal(leaky.lastLine().probeRecord, blocked);
    const failed = probeRecordOf(blocked);
    assert.equal(failed.probes.length, 1);
    assert.equal(failed.probes[0]!.passed, false);
    assert.ok(failed.probes[0]!.failed.includes('answer'));
  },
);

test(
  'review run --probe-record refuses an existing file and a relative path before any job; a new file in an existing folder is taken',
  compiledToyOptions(),
  async (t) => {
    const pull = await setup(t, 'VERDICT: APPROVE');
    const existing = pull.world.file('probe-existing.json', '{}\n');
    for (const [file, refusal] of [
      [existing, 'output_exists'],
      ['probe-relative.json', 'invalid_option'],
      [join(pull.world.root, 'missing', 'probe.json'), 'output_folder_missing'],
    ] as const) {
      assert.equal(
        await run(pull.args('run', ['--probe-record', file]), pull.world.host),
        EXIT.refused,
        refusal,
      );
      assert.equal(pull.lastLine().refusal, refusal);
    }
    // The record's path names the result file, or the answer file, each a new file otherwise.
    const args = pull.args('run');
    const result = args[args.indexOf('--result') + 1]!;
    const answer = join(pull.world.root, 'answer-shared.md');
    for (const [extra, what] of [
      [['--probe-record', result], 'the result file'],
      [['--answer', answer, '--probe-record', answer], 'the answer file'],
    ] as const) {
      assert.equal(await run([...args, ...extra], pull.world.host), EXIT.refused, what);
      assert.equal(pull.lastLine().refusal, 'invalid_option', what);
    }
    assert.equal(existsSync(result), false);
    assert.equal(existsSync(answer), false);
    // A blocked assignment runs no job and writes no record: the declared author is of the only
    // reviewer's family.
    const sameFamily = pull.args('run', [
      '--probe-record',
      join(pull.world.root, 'probe-assignment.json'),
    ]);
    sameFamily[sameFamily.indexOf('--authors') + 1] = pull.world.file(
      'authors-same-family.json',
      JSON.stringify({
        candidate: pull.head,
        entries: [{ kind: 'author', family: 'claude', model: MODEL }],
      }),
    );
    assert.equal(await run(sameFamily, pull.world.host), EXIT.refused);
    assert.equal(pull.lastLine().status, 'blocked');
    assert.equal(existsSync(join(pull.world.root, 'probe-assignment.json')), false);
    // The existing file is untouched, and nothing ran.
    assert.equal(readFileSync(existing, 'utf8'), '{}\n');
    assert.equal(pull.stub.calls().length, 0);
    assert.deepEqual(stored(pull, 'refs/temrax/verdicts', 'verdict'), []);
    // Its twin: a new file in an existing folder runs the job.
    const fresh = join(pull.world.root, 'probe-fresh.json');
    assert.equal(
      await run(pull.args('run', ['--probe-record', fresh]), pull.world.host),
      EXIT.passed,
    );
    assert.equal(probeRecordOf(fresh).schemaVersion, 1);
  },
);

test(
  'the probe record of review run equals the one route writes for the same pair and profile, under either read confinement',
  compiledToyOptions(),
  async (t) => {
    // Each confinement in a world of its own, so that each review run is a round-1 job.
    for (const confinement of ['strict', 'non-strict'] as const) {
      const pull = await setup(t, 'VERDICT: APPROVE');
      const option = ['--read-confinement', confinement];
      const fromReview = join(pull.world.root, 'probe-review.json');
      assert.equal(
        await run(pull.args('run', [...option, '--probe-record', fromReview]), pull.world.host),
        EXIT.passed,
        confinement,
      );
      const fromRoute = join(pull.world.root, 'probe-route.json');
      const { world } = pull;
      assert.equal(
        await run(
          [
            'route',
            '--repository',
            world.repository,
            '--base',
            world.base,
            '--candidate',
            world.candidate,
            '--role',
            'code-review',
            '--prompt-file',
            world.file('prompt-route.txt', PROMPT),
            '--result',
            join(world.root, 'result-route.json'),
            '--probe-record',
            fromRoute,
            '--route',
            'subscription-only',
            ...option,
            '--git',
            gitPath(),
            '--claude',
            pull.stub.executable,
          ],
          world.host,
        ),
        EXIT.passed,
        confinement,
      );
      const route = probeRecordOf(fromRoute);
      const review = probeRecordOf(fromReview);
      assert.deepEqual(Object.keys(review), Object.keys(route));
      assert.deepEqual(review, route);
      // The record names the confinement of the run, not the read profile of the verdict, which
      // stays strict for the Claude CLI under both.
      assert.equal(review.readConfinement, confinement);
      assert.equal(pull.lastLine().command, 'route');
      assert.equal(route.probes.length, 1);
    }
  },
);

test(
  'review run --probe-record: a job refused before its probes (an occupied native slot) still writes its record, with no probe',
  compiledToyOptions(),
  async (t) => {
    for (const occupied of [true, false]) {
      const pull = await setup(t, 'VERDICT: APPROVE');
      let clock = 0;
      // An occupied slot whose clock reads far past the bound at once, so it is not waited for;
      // the twin keeps the host's own slot, which no other job holds.
      const host: Host = occupied
        ? {
            ...pull.world.host,
            nativeSlot: {
              occupied: () => true,
              now: () => (clock += 10 ** 9),
              sleep: async () => {},
            },
          }
        : pull.world.host;
      const file = join(pull.world.root, 'probe-slot.json');
      const exit = await run(pull.args('run', ['--probe-record', file]), host);
      const line = pull.lastLine();
      assert.equal(line.probeRecord, file, String(occupied));
      const record = probeRecordOf(file);
      if (occupied) {
        assert.equal(exit, EXIT.jobBlocked);
        assert.equal(line.status, 'job_blocked');
        assert.equal(line.cause, 'native_slot_occupied');
        assert.deepEqual(record.probes, []);
        assert.deepEqual(record.probeExceptions, []);
        assert.equal(reviewCalls(pull.stub).length, 0);
      } else {
        // Its twin: a free slot runs the probe, which the record names.
        assert.equal(exit, EXIT.passed);
        assert.equal(line.status, 'written');
        assert.equal(record.probes.length, 1);
      }
    }
  },
);

test(
  'review run --probe-record never replaces a file that appears at its path during the job: the result stays, the record store is unchanged',
  compiledToyOptions(),
  async (t) => {
    for (const contested of [true, false]) {
      const pull = await setup(t, 'VERDICT: APPROVE');
      const file = join(pull.world.root, 'probe-contested.json');
      const other = join(pull.world.root, 'other-writer.txt');
      // Another writer creates a file during each model call: at the record's path, or, for the
      // twin, beside it.
      const writer = pull.world.file(
        'other-writer.cjs',
        [
          "const fs = require('node:fs');",
          "try { fs.writeFileSync(process.argv[2], 'another writer\\n', { flag: 'wx' }); } catch {}",
        ].join('\n'),
      );
      pull.stub.behave({
        billing: 'subscription',
        answer: 'VERDICT: APPROVE',
        during: { script: writer, args: [contested ? file : other] },
      });
      const args = pull.args('run', ['--probe-record', file]);
      const result = args[args.indexOf('--result') + 1]!;
      const exit = await run(args, pull.world.host);
      // The result of the job is written in either case, before the record.
      assert.equal(parseResult(readFileSync(result, 'utf8')).status, 'finished');
      if (contested) {
        assert.equal(exit, EXIT.failed);
        assert.equal(pull.lastLine().exit, EXIT.failed);
        assert.equal(readFileSync(file, 'utf8'), 'another writer\n');
        assert.deepEqual(stored(pull, 'refs/temrax/verdicts', 'verdict'), []);
        assert.equal(existsSync(join(pull.bare, 'refs', 'temrax', 'reports')), false);
      } else {
        assert.equal(exit, EXIT.passed);
        assert.equal(readFileSync(other, 'utf8'), 'another writer\n');
        assert.equal(probeRecordOf(file).probes.length, 1);
        assert.equal(stored(pull, 'refs/temrax/verdicts', 'verdict').length, 1);
      }
    }
  },
);
