import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { judgePreliminary } from '@temrax/gate';
import { repositoryHead } from '@temrax/verify';
import { mergeCommit } from '@temrax/vcs-github';
import { gitGovernanceStore, storeContract } from '@temrax/verify';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { pairViews } from '../src/gate-views.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { json, message } from '../../router/test/support/openai.ts';
import { ok, platform, pullAnswer } from '../../vcs-github/test/support/world.ts';
import { makeProject } from './support/agents-world.ts';
import { gitPath, makeWorld, MODEL, RELEASE } from './support/world.ts';
import {
  NAME,
  PULL,
  CONFIG,
  API_MODEL,
  ANSWER,
  plainExecution,
  git,
  onPlatform,
  type Platform,
} from './support/review-platform.ts';
test('the gate counts the stored app verdict and a change of viewer stops its report', async (t) => {
  const config = {
    ...CONFIG,
    ...teamProject,
    review: { ...CONFIG.review, required: [{ role: 'code-review', paths: 'repository' }] },
    mergeGovernance: { ...CONFIG.mergeGovernance, ...teamProject.mergeGovernance },
  };
  const p = onPlatform(t, config);
  const { world } = p;
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ format: 'pem', type: 'pkcs1' })
    .toString();
  const keyFile = world.file('disposable-review-material', key);
  const token = 'invented-installation-value';
  const args = (extra: string[] = []) => {
    const argv = p.args('run', extra);
    argv.splice(argv.indexOf('--gh'), 2, '--github-app-id', '56', '--github-app-key', keyFile);
    return argv;
  };
  const login = 'toy-owner[bot]';
  const viewers = ['toy-owner[Bot]', login, login, 'other[bot]'];
  const providerRequests: string[] = [];
  let pulls = 0;
  const host: Host = {
    ...p.host,
    now: () => new Date(0),
    transport: async (url, init) => {
      if (!url.startsWith('https://api.github.com/')) {
        providerRequests.push(String(init.body));
        return p.host.transport(url, init);
      }
      if (url.endsWith('/installation'))
        return Response.json({ id: 41, app_id: 56, app_slug: 'toy-owner', suspended_at: null });
      if (url.endsWith('/access_tokens'))
        return Response.json({ token, expires_at: '1970-01-01T01:00:00Z' }, { status: 201 });
      const { query } = JSON.parse(String(init.body));
      if (query === 'query { viewer { login } }')
        return Response.json({ data: { viewer: { login: viewers.shift() ?? login } } });
      pulls++;
      return new Response(
        pullAnswer({ headRefOid: world.candidate, baseRef: { target: { oid: p.tip } } }),
      );
    },
  };

  // The malformed viewer stops even the pull read and provider preflight.
  assert.equal(await run(args(), host), EXIT.refused);
  assert.equal(p.last().refusal, 'vcs_refused');
  assert.equal(pulls, 0);
  assert.equal(providerRequests.length, 0);
  assert.deepEqual(p.verdicts(), []);

  // The installation opens and writes as the same bot. The report sees a different login.
  const probe = join(world.root, 'review-probe.json');
  const write = args(['--probe-record', probe]);
  assert.equal(await run(write, host), EXIT.refused);
  assert.equal(p.last().refusal, 'account_mismatch');
  assert.equal(git(world.repository, ['for-each-ref', 'refs/temrax/reports']), '');
  const records = { repository: world.repository, git: gitPath() };
  const stored = await gitGovernanceStore(records, 'verdict').list();
  assert.equal(stored.length, 1);
  const { record, digest } = stored[0]!;
  assert.equal(record.schemaVersion, 4);
  assert.deepEqual(record.team, { account: login });

  assert.equal(await run(args(), host), EXIT.passed);
  assert.equal(p.last().status, 'current');
  assert.equal(p.last().record.digest, digest);
  assert.equal(p.api.requests, 1);
  const report = git(world.repository, ['show', `refs/temrax/reports/${PULL}:${digest}.md`]);
  const result = readFileSync(write[write.indexOf('--result') + 1]!, 'utf8');
  const output = JSON.stringify([
    world.lines,
    world.output,
    stored,
    report,
    result,
    readFileSync(probe, 'utf8'),
    providerRequests,
  ]);
  for (const forbidden of [token, key.split('\n')[1]!, 'disposable-review-material'])
    assert.ok(!output.includes(forbidden));

  const judgement = await gateJudgement(p, host);
  assert.deepEqual(judgement.counted.verdicts, [digest], JSON.stringify(judgement.reasons));
});

async function gateJudgement(p: Platform, host: Host) {
  const records = { repository: p.world.repository, git: gitPath() };
  const contract = await storeContract(
    { ...records, ref: 'refs/temrax/contracts' },
    { ...repositoryHead(), package: 'demo' },
    [],
  );
  const merged = await mergeCommit(records, p.tip, p.head);
  assert.ok('commit' in merged, 'the review fixture must merge without conflicts');
  const gate = await judgePreliminary({
    git: records,
    subject: {
      repository: NAME,
      pullRequest: PULL,
      base: p.tip,
      head: p.head,
      merge: merged.commit,
    },
    contract,
    green: null,
    verification: null,
    viewOf: pairViews(host, placesOf(p.world.home), records),
  });
  assert.equal(gate.status, 'judged');
  return gate.judgement;
}

test('two changes to a dependency require fresh verdicts for the same head and only the latest counts', async (t) => {
  const config = {
    ...CONFIG,
    review: { ...CONFIG.review, required: [{ role: 'code-review', paths: 'repository' }] },
  };
  const p = onPlatform(t, config);
  const base = p.commitOn(p.world.base, {
    'packages/a/src/x.ts': 'export const x = 1;\n',
    'packages/b/src/y.ts': 'export const y = 2;\n',
    'packages/c/src/z.ts': 'export const z = 3;\n',
  });
  p.tip = base;
  p.head = p.commitOn(base, {
    'packages/a/src/x.ts': "import { y } from '@temrax/b';\nexport const x = y;\n",
  });
  assert.equal(await run(p.args('run'), p.host), EXIT.passed);
  assert.equal(p.last().status, 'written');
  const { digest } = p.last().record;

  p.tip = p.commitOn(base, { 'packages/c/src/z.ts': 'export const z = 4;\n' });
  assert.equal(await run(p.args('run'), p.host), EXIT.passed);
  assert.equal(p.last().status, 'current');
  assert.equal(p.last().record.digest, digest);
  assert.deepEqual((await gateJudgement(p, p.host)).counted.verdicts, [digest]);

  p.tip = p.commitOn(base, { 'packages/b/src/y.ts': 'export const y = 4;\n' });
  const validity = await p.validity(p.verdicts()[0]!);
  assert.equal(validity.status, 'stale');
  assert.deepEqual(validity.reasons, [
    { code: 'base_moved_in_view', paths: ['packages/b/src/y.ts'] },
  ]);
  const stale = await gateJudgement(p, p.host);
  assert.ok(
    stale.reasons.some((reason) => reason.code === 'record_stale' && reason.record === digest),
  );
  let prior = digest;
  for (const round of [2, 3]) {
    if (round === 3) p.tip = p.commitOn(p.tip, { 'packages/b/src/y.ts': 'export const y = 5;\n' });
    assert.deepEqual((await gateJudgement(p, p.host)).counted.verdicts, []);
    assert.equal(await run(p.args('status'), p.host), EXIT.passed);
    assert.equal(p.last().reviewBase, p.tip);
    assert.equal(p.last().plan.round, round);
    assert.deepEqual(p.last().plan.delta, ['packages/b/src/y.ts']);
    assert.deepEqual(p.last().plan.scope, [
      'base:packages/a/src/x.ts',
      'base:packages/b/src/y.ts',
      'candidate:packages/a/src/x.ts',
      'candidate:packages/b/src/y.ts',
    ]);
    assert.equal(p.api.requests, round - 1);
    assert.equal(await run(p.args('run'), p.host), EXIT.passed);
    const current = p.last().record;
    assert.equal(current.round, round);
    assert.notEqual(current.digest, prior);
    const { binding } = p.verdicts().find((v) => v.binding.assignment.round === round)!;
    assert.equal(binding.base, p.tip);
    assert.equal(binding.head, p.head);
    assert.deepEqual((await gateJudgement(p, p.host)).counted.verdicts, [current.digest]);
    assert.equal(await run(p.args('status'), p.host), EXIT.passed);
    assert.equal(p.last().reviewBase, p.tip);
    assert.equal(p.last().plan.status, 'current');
    prior = current.digest;
  }

  // The intermediate edit has no verdict. Restoring the reviewed content preserves the refresh.
  const interim = p.commitOn(p.head, { 'packages/a/src/x.ts': 'export const x = 2;\n' });
  p.head = p.commitOn(interim, {
    'packages/a/src/x.ts': "import { y } from '@temrax/b';\nexport const x = y;\n",
  });
  assert.deepEqual((await gateJudgement(p, p.host)).counted.verdicts, [prior]);
  assert.equal(await run(p.args('run'), p.host), EXIT.passed);
  assert.equal(p.last().status, 'current');
  assert.equal(p.api.requests, 3);

  // Including a moved base in a new head costs the second head, even after three records.
  for (const [value, expected] of [
    [6, EXIT.passed],
    [7, EXIT.domainBlocked],
  ] as const) {
    p.tip = p.commitOn(p.tip, { 'packages/b/src/y.ts': 'export const y = ' + value + ';\n' });
    p.head = p.commitOn(p.tip, {
      'packages/a/src/x.ts':
        "import { y } from '@temrax/b';\nexport const x = y + " + value + ';\n',
    });
    const last = p.verdicts().find((v) => v.binding.assignment.round === (value === 6 ? 3 : 4))!;
    const both = await p.validity(last);
    assert.equal(both.status, 'stale');
    assert.deepEqual(
      both.reasons.map((r) => r.code),
      ['head_changed', 'base_moved_in_view'],
    );
    assert.equal(await run(p.args('run'), p.host), expected);
    if (expected === EXIT.passed) assert.equal(p.last().record.round, 4);
    else assert.equal(p.last().reason.code, 'rounds_exhausted');
    assert.equal(p.api.requests, 4);
  }
});

test('disjoint base movement cannot start the first review or refresh a changed head', async (t) => {
  const p = onPlatform(t);
  p.tip = p.commitOn(p.tip, { 'other.ts': 'export const other = 1;\n' });
  p.head = p.commitOn(p.tip, { 'example.ts': 'export const example = 2;\n' });
  const moved = p.commitOn(p.tip, { 'other.ts': 'export const other = 3;\n' });
  const base = p.tip;
  p.tip = moved;
  for (const previous of [false, true]) {
    if (previous) {
      p.tip = base;
      assert.equal(await run(p.args('run'), p.host), EXIT.passed);
      p.head = p.commitOn(p.head, { 'example.ts': 'export const example = 6;\n' });
      p.tip = moved;
    }
    assert.equal(await run(p.args('run'), p.host), EXIT.refused);
    assert.equal(p.last().refusal, 'base_moved_in_view');
    assert.equal(p.api.requests, previous ? 1 : 0);
  }
});

test('team review requires CI, the attesting login at report and reuse, and an attested first role', async (t) => {
  const file = 'temrax.config.json';
  const config = {
    ...CONFIG,
    ...teamProject,
    security: { providerData: RELEASE.map((entry) => ({ ...entry, exclude: [file] })) },
    router: {
      ...CONFIG.router,
      assignments: [...CONFIG.router.assignments, { role: 'second', profiles: ['sol'] }],
    },
    review: {
      ...CONFIG.review,
      familyPolicy: [...CONFIG.review.familyPolicy, { role: 'second', policy: 'other-model' }],
    },
    mergeGovernance: { ...CONFIG.mergeGovernance, ...teamProject.mergeGovernance },
  };
  const p = onPlatform(t, config);
  const legacy = PULL + 1;
  const other = platform({
    read: () =>
      ok(
        pullAnswer({
          number: legacy,
          headRefOid: p.world.candidate,
          baseRef: { target: { oid: p.tip } },
        }),
      ),
  });
  let login = 'Example-Developer';
  let accountReads = 0;
  const host: Host = {
    ...p.host,
    github: (gh) => ({
      async run(args, input, limit) {
        if (args.some((field) => field.includes('viewer'))) {
          assert.deepEqual(args, [
            'api',
            'graphql',
            '--hostname',
            'github.com',
            '--include',
            '-f',
            'query=query { viewer { login } }',
          ]);
          // The credential changes between attesting and reporting the new verdict.
          const acting = ++accountReads === 2 ? 'Someone-Else' : login;
          return {
            exit: 0,
            stdout: Buffer.from(JSON.stringify({ data: { viewer: { login: acting } } })),
          };
        }
        const runner = args.includes(`number=${legacy}`) ? other.runner : p.host.github!(gh);
        return runner.run(args, input, limit);
      },
    }),
  };
  assert.equal(await run(p.args('run', ['--ci', 'none']), host), EXIT.refused);
  assert.equal(p.last().refusal, 'team_ci_required');
  assert.equal(p.api.requests, 0);
  assert.equal(accountReads, 0);
  assert.equal(await run(p.args('run', ['--ci', 'github-actions']), host), EXIT.refused);
  assert.equal(p.last().refusal, 'account_mismatch');
  assert.equal(git(p.world.repository, ['for-each-ref', 'refs/temrax/reports']), '');
  const first = p.verdicts()[0]!;
  assert.equal(first.schemaVersion, 4);
  assert.deepEqual(first.team, { account: login });
  p.head = git(p.world.repository, [
    '-c',
    'user.name=Example',
    '-c',
    'user.email=example@example.invalid',
    'commit-tree',
    p.head + '^{tree}',
    '-p',
    p.head,
    '-m',
    'empty',
  ]);
  login = 'Someone-Else';
  assert.equal(await run(p.args('run'), host), EXIT.refused);
  assert.equal(p.last().refusal, 'account_mismatch');
  login = 'example-developer';
  assert.equal(await run(p.args('run', ['--ci', 'github-actions']), host), EXIT.passed);
  assert.equal(p.last().status, 'current');
  assert.deepEqual(p.last().report, { status: 'reported' });
  assert.equal(p.api.requests, 1);

  // The same effective first review on a second pull request predates team attestation.
  const { toolRevision: _revision, contentKey: _key, ...legacyRecord } = first;
  await gitGovernanceStore({ repository: p.world.repository, git: gitPath() }, 'verdict').add({
    ...legacyRecord,
    binding: { ...first.binding, pullRequest: legacy },
    schemaVersion: 1,
    team: null,
  });
  const review = (pull: number, role: string) => {
    const args = p.args('run');
    args[args.indexOf('--pull-request') + 1] = String(pull);
    args[args.indexOf('--role') + 1] = role;
    return run(args, host);
  };
  assert.equal(await review(legacy, 'code-review'), EXIT.refused, JSON.stringify(p.last()));
  assert.equal(p.last().refusal, 'account_mismatch');
  assert.equal(await review(legacy, 'second'), EXIT.refused, JSON.stringify(p.last()));
  assert.equal(p.last().refusal, 'account_missing');
  assert.equal(p.api.requests, 1);
  assert.equal(await review(PULL, 'second'), EXIT.passed, JSON.stringify(p.last()));
  assert.equal(p.last().status, 'written');

  await t.test('a single-user base still requires the attesting account to report', async () => {
    p.tip = p.commitOn(p.world.base, {
      [file]: JSON.stringify({ ...CONFIG, security: config.security }),
    });
    login = 'Someone-Else';
    assert.equal(await review(PULL, 'code-review'), EXIT.refused);
    assert.equal(p.last().refusal, 'account_mismatch');
    login = 'Example-Developer';
    assert.equal(await review(PULL, 'code-review'), EXIT.passed);
    assert.equal(p.last().status, 'current');
    assert.deepEqual(p.last().report, { status: 'repeated' });
  });

  await t.test('a single-user base refuses to plan reuse for another account', async () => {
    login = 'Someone-Else';
    assert.equal(await run(p.args('status', ['--ci', 'none']), host), EXIT.refused);
    assert.equal(p.last().refusal, 'account_mismatch');
  });

  await t.test('a single-user base plans reuse for the attesting account', async () => {
    login = 'Example-Developer';
    assert.equal(await run(p.args('status', ['--ci', 'none']), host), EXIT.passed);
    assert.equal(p.last().plan.status, 'current');
  });
});

test('review on GitHub: the record binds the merge base and the head; main moving outside the view keeps it effective', async (t) => {
  const p = onPlatform(t);
  // Another delivery lands on main after the pull request branched: the tip is no ancestor of the
  // head, and it changes no path of the review.
  p.tip = p.commitOn(p.world.base, { 'docs/other.md': 'another delivery\n' });

  assert.equal(await run(p.args('status'), p.host), EXIT.passed);
  const status = p.last();
  assert.equal(status.base, p.tip);
  assert.equal(status.head, p.world.candidate);
  assert.equal(status.reviewBase, p.world.base);

  assert.equal(await run(p.args('run', ['--ci', 'none']), p.host), EXIT.passed);
  const line = p.last();
  assert.equal(line.status, 'written', JSON.stringify(line));
  assert.equal(line.outcome, 'approve');
  assert.deepEqual(line.report, { status: 'reported' });
  assert.equal(p.api.requests, 1);
  const [verdict, ...more] = p.verdicts();
  assert.deepEqual(more, []);
  assert.equal(verdict!.binding.base, p.world.base);
  assert.equal(verdict!.binding.head, p.world.candidate);
  assert.equal(verdict!.binding.repository, NAME);
  assert.equal(verdict!.binding.pullRequest, PULL);
  // The review saw what the pull request introduces, not main's other change.
  assert.ok(verdict!.binding.view.paths.includes('example.ts'));
  assert.ok(!verdict!.binding.view.paths.includes('docs/other.md'));
  // The report is kept in the records repository; GitHub was only read.
  const digest = (line.record as { digest: string }).digest;
  assert.match(
    git(p.world.repository, ['show', `refs/temrax/reports/${PULL}:${digest}.md`]),
    /^## Temrax review: approved/u,
  );

  // The gate's validity rule: effective against the tip that moved outside the view.
  assert.deepEqual(await p.validity(verdict!), { status: 'effective' });
  // The same pair again is current: no job, no second record.
  assert.equal(await run(p.args('run'), p.host), EXIT.passed);
  assert.equal(p.last().status, 'current');
  assert.equal(p.api.requests, 1);

  // Twin: main then changes a path of the view; the record turns stale for the gate, and no round
  // of the same pair runs, since none could count.
  const inside = p.commitOn(p.tip, { 'example.ts': 'export const example = 3;\n' });
  p.tip = inside;
  const stale = await p.validity(verdict!);
  assert.equal(stale.status, 'stale');
  assert.deepEqual(stale.status === 'stale' ? stale.reasons.map((reason) => reason.code) : [], [
    'base_moved_in_view',
  ]);
  assert.equal(await run(p.args('run'), p.host), EXIT.refused);
  assert.equal(p.last().refusal, 'base_moved_in_view');
  assert.equal(p.api.requests, 1);
  assert.equal(p.verdicts().length, 1);
});

test('review checks a stored verdict before the global movement check for a new round', async (t) => {
  const file = 'temrax.config.json';
  const config = {
    ...CONFIG,
    security: { providerData: RELEASE.map((entry) => ({ ...entry, exclude: [file] })) },
  };
  const p = onPlatform(t, config);
  assert.equal(await run(p.args('run'), p.host), EXIT.passed);
  const record = p.verdicts()[0]!;
  assert.ok(!record.binding.view.paths.includes(file));
  // Only the excluded file changes. The global planning view would refuse this move.
  p.tip = p.commitOn(p.world.base, { [file]: JSON.stringify(config) });
  assert.deepEqual(await p.validity(record), { status: 'effective' });
  assert.equal(await run(p.args('status'), p.host), EXIT.passed);
  assert.equal(p.last().plan.status, 'current');
  assert.equal(await run(p.args('run'), p.host), EXIT.passed);
  assert.equal(p.last().status, 'current');

  p.tip = p.commitOn(p.tip, { 'example.ts': 'export const example = 3;\n' });
  assert.equal(await run(p.args('status'), p.host), EXIT.refused);
  assert.equal(p.last().refusal, 'base_moved_in_view');
  assert.equal(p.api.requests, 1);
});

test('review cannot reuse a full view after the base withdraws the provider', async (t) => {
  const p = onPlatform(t);
  assert.equal(await run(p.args('run'), p.host), EXIT.passed);
  p.tip = p.commitOn(p.world.base, {
    'temrax.config.json': JSON.stringify({ ...CONFIG, security: { providerData: [] } }),
  });
  for (const command of ['status', 'run'] as const) {
    assert.equal(await run(p.args(command), p.host), EXIT.jobBlocked);
    assert.equal(p.last().cause, 'view_refused');
  }
  assert.equal(p.api.requests, 1);
});

test('review on GitHub: main having changed a path of the view refuses before any job; a head that contains the tip reviews from the tip', async (t) => {
  const p = onPlatform(t);
  p.tip = p.commitOn(p.world.base, { 'example.ts': 'export const example = 9;\n' });
  for (const subcommand of ['status', 'run'] as const) {
    assert.equal(await run(p.args(subcommand), p.host), EXIT.refused, subcommand);
    assert.equal(p.last().refusal, 'base_moved_in_view', subcommand);
  }
  assert.equal(p.api.requests, 0);
  assert.deepEqual(p.verdicts(), []);

  // Twin: the tip is the base itself, so the pair is the request's own base and head.
  const q = onPlatform(t);
  assert.equal(await run(q.args('run'), q.host), EXIT.passed);
  assert.equal(q.last().status, 'written');
  assert.equal(q.verdicts()[0]!.binding.base, q.world.base);
  assert.deepEqual(await q.validity(q.verdicts()[0]!), { status: 'effective' });
});

test('single-user review status explains the local default and reads GitHub only when selected', async (t) => {
  const world = makeWorld(t, {
    personal: null,
    config: {
      schemaVersion: 7,
      operation: { mode: 'single-user' },
      evidence: { verify: { effectLevel: 'required' } },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    },
  });
  const { repository, root, home, lines, base, candidate } = world;
  git(repository, ['remote', 'add', 'origin', 'https://github.com/' + NAME + '.git']);
  const args = [
    'review',
    'status',
    '--repository',
    repository,
    '--repository-name',
    NAME,
    '--pull-request',
    String(PULL),
    '--role',
    'code-review',
    '--git',
    gitPath(),
  ];
  const github = platform({
    read: () =>
      ok(
        pullAnswer({ headRefOid: candidate, baseRefOid: base, baseRef: { target: { oid: base } } }),
      ),
  });
  let connections = 0;
  let requests = 0;
  const gh = join(root, 'gh-stand-in');
  const host: Host = {
    ...world.host,
    github: (program) => {
      connections++;
      assert.equal(program, gh);
      return github.runner;
    },
    transport: async () => {
      requests++;
      return assert.fail('no provider call during status');
    },
    execution: (slot) => {
      assert.equal(slot, placesOf(home).gitJobDirectory);
      return plainExecution;
    },
  };
  const snapshot = () => ({
    refs: git(repository, ['for-each-ref']),
    status: git(repository, ['status', '--porcelain']),
    files: world.listing(root).filter((name) => !join(root, name).startsWith(home)),
    requests,
  });
  const before = snapshot();
  assert.equal(before.status, '');
  assert.doesNotMatch(before.refs, /refs\/temrax\//u);

  assert.equal(await run(args, host), EXIT.refused);
  assert.equal(lines.length, 1);
  const refused = JSON.parse(lines[0]!);
  assert.equal(refused.command, 'review');
  assert.equal(refused.refusal, 'vcs_refused');
  assert.match(refused.message, /local.*bare.*--vcs github.*--gh/u);
  for (const input of [repository, NAME]) assert.ok(!refused.message.includes(input));
  assert.equal(connections, 0);
  assert.deepEqual(snapshot(), before);

  assert.equal(
    await run([...args, '--vcs', 'github', '--gh', gh], host),
    EXIT.passed,
    lines.at(-1),
  );
  assert.equal(lines.length, 2);
  const status = JSON.parse(lines[1]!);
  assert.deepEqual(
    [status.subcommand, status.role, status.pullRequest, status.base, status.head],
    ['status', 'code-review', PULL, base, candidate],
  );
  assert.deepEqual(status.records, []);
  assert.deepEqual([status.plan.status, status.plan.round], ['review', 1]);
  assert.equal(connections, 1);
  assert.equal(github.calls.length, 1);
  assert.match(github.calls[0]!.query, /^\s*query\b/u);
  assert.deepEqual(snapshot(), before);
});

test('review on GitHub: --gh goes with --vcs github only, and GitHub needs it', async (t) => {
  const p = onPlatform(t);
  const without = p.args('status').filter((_, index, all) => all[index - 1] !== '--gh');
  assert.equal(
    await run(
      without.filter((word) => word !== '--gh'),
      p.host,
    ),
    EXIT.refused,
  );
  assert.equal(p.last().refusal, 'missing_option');
  const local = p.args('status');
  local.splice(local.indexOf('--vcs'), 2, '--vcs', 'local');
  assert.equal(await run(local, p.host), EXIT.refused);
  assert.equal(p.last().refusal, 'invalid_option');
  const other = p.args('status');
  other.splice(other.indexOf('--vcs'), 2, '--vcs', 'gitlab');
  assert.equal(await run(other, p.host), EXIT.refused);
  assert.equal(p.last().refusal, 'invalid_option');
});

// Profile selection oracle. The expected profiles, calls and verdicts below are a
// decision table written independently of assignment, routing and record validity.
function selection(
  t: TestContext,
  order = ['sol', 'low', 'high', 'claude-author'],
  writtenBy?: readonly object[],
) {
  const names = ['low', 'high'].map((effort) => ({
    id: effort,
    effort,
    model: 'gemini-4-neon',
    provider: 'google',
    family: 'gemini',
  }));
  const config = {
    ...CONFIG,
    ...(writtenBy ? { schemaVersion: 10, review: { ...CONFIG.review, writtenBy } } : {}),
    models: [
      ...[...CONFIG.models, ...names],
      { ...names[0]!, id: 'outside', effort: 'medium' },
      { ...names[0]!, id: 'elsewhere', effort: 'minimal' },
    ],
    router: {
      ...CONFIG.router,
      assignments: [
        { role: 'code-review', profiles: order },
        { role: 'other', profiles: ['elsewhere'] },
      ],
    },
    credentials: {
      names: [...CONFIG.credentials.names, { provider: 'google', name: 'TEMRAX_TEST_GOOGLE' }],
    },
    security: {
      providerData: [...RELEASE, { ...RELEASE[0]!, provider: 'google', exclude: ['unused/**'] }],
    },
  };
  const p = onPlatform(t, config);
  const prompts: string[] = [];
  const calls: string[] = [];
  const unavailable = new Set<string>();
  const host: Host = {
    ...p.host,
    environment: { ...p.host.environment, TEMRAX_TEST_GOOGLE: 'invented-for-a-stub' },
    transport: async (url, init) => {
      if (!url.startsWith('https://generativelanguage.googleapis.com/')) {
        calls.push('other');
        return p.host.transport(url, init);
      }
      const body = JSON.parse(String(init.body));
      const count = url.endsWith(':countTokens');
      const request = count ? body.generateContentRequest : body;
      const level = request.generationConfig.thinkingConfig.thinkingLevel;
      calls.push((count ? 'count ' : 'review ') + level);
      if (count) return Response.json({ totalTokens: 80 });
      prompts.push(request.contents[0].parts[0].text);
      if (unavailable.has(level))
        return Response.json({ error: { status: 'UNAVAILABLE' } }, { status: 503 });
      return Response.json({
        modelVersion: 'gemini-4-neon',
        usageMetadata: {
          promptTokenCount: 80,
          cachedContentTokenCount: 10,
          candidatesTokenCount: 5,
          totalTokenCount: 85,
        },
        candidates: [
          { finishReason: 'STOP', content: { role: 'model', parts: [{ text: ANSWER }] } },
        ],
      });
    },
  };
  let n = 0;
  const check = (
    sub: 'run' | 'status',
    profile?: string,
    entries?: readonly unknown[],
    candidate = p.head,
  ) => {
    const args = p.args(sub, profile === undefined ? [] : ['--profile', profile]);
    if (entries) {
      const file = p.world.file(
        'selection-' + ++n + '.json',
        JSON.stringify({ candidate, entries }),
      );
      if (sub === 'status') args.push('--authors', file);
      else args[args.indexOf('--authors') + 1] = file;
    }
    return run(args, host);
  };
  return { p, config, calls, unavailable, check, prompts };
}

const author = { kind: 'author', family: 'claude', model: MODEL };
const writer = { kind: 'writer', family: 'gpt', model: API_MODEL };

test('selection oracle: the base supplies the role list and the chosen provider supplies the release', async (t) => {
  const { p, config, calls, check } = selection(t);
  const candidate = {
    ...config,
    router: { ...config.router, assignments: [{ role: 'code-review', profiles: ['outside'] }] },
  };
  p.head = p.commitOn(p.head, { 'temrax.config.json': JSON.stringify(candidate) });
  assert.equal(await check('run', 'outside'), EXIT.refused);
  assert.equal(p.last().refusal, 'profile_not_eligible');
  assert.deepEqual(calls, []);
  // The first eligible provider has a different release from the selected one.
  assert.equal(await check('run', 'high'), EXIT.passed, JSON.stringify(p.last()));
  assert.deepEqual(calls, ['count HIGH', 'review HIGH']);
  assert.equal((await p.validity(p.verdicts()[0]!)).status, 'effective');
});

test('selection oracle: only a listed, independent profile at the base can run', async (t) => {
  const { p, calls, check } = selection(t);
  for (const id of ['missing', 'outside', 'claude-author', 'sol']) {
    for (const sub of ['status', 'run'] as const) {
      assert.equal(await check(sub, id, [author, writer]), EXIT.refused, JSON.stringify(p.last()));
      assert.equal(p.last().refusal, 'profile_not_eligible');
    }
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(p.verdicts(), []);
  assert.equal(await check('status', 'high', [author, writer]), EXIT.passed);
  assert.equal(p.last().plan.status, 'review');
  assert.deepEqual(calls, []);
  assert.equal(await check('run', 'high', [author, writer]), EXIT.passed, JSON.stringify(p.last()));
  assert.deepEqual(calls, ['count HIGH', 'review HIGH']);
  const [record] = p.verdicts();
  assert.equal(record?.profile.requested, 'high');
  assert.equal(record?.profile.used.id, 'high');
  assert.deepEqual(record?.profile.switches, []);
  assert.equal((await p.validity(record!)).status, 'effective');
});

test('selection oracle: the list of the author decides, by itself, on request and after a failure', async (t) => {
  const listOf = (family: string, ...profiles: string[]) => ({
    role: 'code-review',
    family,
    profiles,
  });
  const others = listOf('gpt', 'claude-author');
  const { p, config, calls, unavailable, check } = selection(
    t,
    ['sol'],
    [listOf('claude', 'high', 'low'), others],
  );
  // Without a declaration any list of the role may hold the named profile.
  for (const listed of ['high', 'sol'])
    assert.equal(await check('status', listed), EXIT.passed, JSON.stringify(p.last()));
  for (const unlisted of ['outside', 'elsewhere']) {
    assert.equal(await check('status', unlisted), EXIT.refused, unlisted);
    assert.equal(p.last().refusal, 'profile_not_eligible');
  }
  // With one only the list of this author counts.
  assert.equal(await check('run', 'sol', [author]), EXIT.refused);
  assert.equal(p.last().refusal, 'profile_not_eligible');
  assert.deepEqual(calls, []);
  unavailable.add('HIGH');
  assert.equal(await check('run', undefined, [author]), EXIT.passed, JSON.stringify(p.last()));
  assert.deepEqual(
    new Set(calls),
    new Set(['count HIGH', 'review HIGH', 'count LOW', 'review LOW']),
  );
  assert.equal(p.verdicts()[0]?.profile.used.id, 'low');
  // Afterwards only a change of its own list ends the review.
  const setLists = (...writtenBy: object[]) => {
    const base = { ...config, review: { ...config.review, writtenBy } };
    p.tip = p.commitOn(p.tip, { 'temrax.config.json': JSON.stringify(base) });
  };
  calls.length = 0;
  setLists(listOf('claude', 'low', 'high'), listOf('gpt', 'high'));
  assert.equal(await check('status'), EXIT.passed, JSON.stringify(p.last()));
  assert.equal(p.last().plan.status, 'current');
  setLists(listOf('claude', 'high'), listOf('gpt', 'low'));
  assert.equal(await check('status'), EXIT.refused, JSON.stringify(p.last()));
  assert.equal(p.last().refusal, 'profile_not_eligible');
  assert.deepEqual(calls, []);
});

test('after the ring command review run asks the reviewer that temrax agents names for each vendor', async (t) => {
  const start = selection(t, ['sol', 'high', 'claude-author']);
  const required = [{ role: 'code-review', paths: 'repository' }];
  const project = makeProject(t, {
    ...{ ...start.config, schemaVersion: 10 },
    review: { ...start.config.review, required },
  });
  const ring = [
    ...['--written-by', 'anthropic', '--by', 'openai'],
    ...['--written-by', 'openai', '--by', 'google'],
    ...['--written-by', 'google', '--by', 'anthropic'],
  ];
  const { exit, text } = await project.run(
    'agents',
    'review',
    '--repository',
    project.folder,
    ...ring,
  );
  assert.equal(exit, EXIT.passed, text);
  const { workingFolder } = JSON.parse((await project.show({}, '--json')).text);
  const file = readFileSync(join(project.folder, 'temrax.config.json'), 'utf8');
  for (const entry of [
    author,
    { kind: 'author', family: 'gpt', model: API_MODEL },
    { kind: 'author', family: 'gemini', model: 'gemini-4-neon' },
  ]) {
    const { p, check } = selection(t);
    p.tip = p.commitOn(p.tip, { 'temrax.config.json': file });
    p.head = p.commitOn(p.tip, { 'example.ts': 'export const changed = 1;\n' });
    await check('run', undefined, [entry]);
    const { attempts } = JSON.parse(readFileSync(p.last().result, 'utf8'));
    const { reviewer } = workingFolder.matrix.pairings.find(
      ({ author: written }: { author: { family: string } }) => written.family === entry.family,
    );
    if (entry.family === 'gemini') {
      // Anthropic reviews through its client, and none is given here. No other vendor is asked instead.
      assert.equal(reviewer.provider, 'anthropic');
      assert.deepEqual([p.last().cause, attempts], ['route_unsupported', []]);
      assert.match(p.last().message, /provider anthropic /u);
      continue;
    }
    assert.equal(reviewer.id, { claude: 'sol', gpt: 'high' }[entry.family]);
    assert.deepEqual(
      attempts.map(({ model, effort }: { model: string; effort: string }) => [model, effort]),
      [[reviewer.model, reviewer.effort]],
    );
  }
});

test('selection oracle: a review from before the lists stays valid when lists for others come', async (t) => {
  const { p, config, calls, check } = selection(t);
  // Only the author lists change after approval. Introducing a requirement would itself invalidate it.
  const required = [{ role: 'code-review', paths: 'repository' }];
  const initial = { ...config, review: { ...config.review, required } };
  p.tip = p.commitOn(p.tip, { 'temrax.config.json': JSON.stringify(initial) });
  p.head = p.commitOn(p.tip, { 'example.ts': 'export const changed = 1;\n' });
  assert.equal(await check('run', 'high', [author]), EXIT.passed, JSON.stringify(p.last()));
  const { digest } = p.last().record;
  const before = p.verdicts();
  const setLists = (...lists: (readonly [family: string, profile: string])[]) => {
    const writtenBy = lists.map(([family, id]) => ({
      role: 'code-review',
      family,
      profiles: [id],
    }));
    const review = { ...config.review, required, writtenBy };
    const base = { ...config, schemaVersion: 10, review };
    p.tip = p.commitOn(p.tip, { 'temrax.config.json': JSON.stringify(base) });
  };
  calls.length = 0;
  // Then one for its own author that names the same reviewer.
  for (const lists of [
    [['gpt', 'low']],
    [
      ['gpt', 'low'],
      ['claude', 'high'],
    ],
  ] as const) {
    setLists(...lists);
    for (const sub of ['status', 'run'] as const) {
      assert.equal(await check(sub), EXIT.passed, JSON.stringify(p.last()));
      assert.equal(sub === 'status' ? p.last().plan.status : p.last().status, 'current');
    }
    assert.deepEqual((await gateJudgement(p, p.host)).counted.verdicts, [digest]);
  }
  assert.deepEqual([calls, p.verdicts()], [[], before]);
  setLists(['claude', 'low']);
  assert.equal(await check('status'), EXIT.refused, JSON.stringify(p.last()));
  assert.equal(p.last().refusal, 'profile_not_eligible');
  assert.deepEqual((await gateJudgement(p, p.host)).counted.verdicts, []);
});

test('selection oracle: a current record requires the same profile and an eligible union of authors', async (t) => {
  const { p, calls, check } = selection(t);
  assert.equal(await check('run', 'high', [author, writer]), EXIT.passed, JSON.stringify(p.last()));
  const before = p.verdicts();
  for (const [id, entries, expected] of [
    ['high', [writer, author, writer], 'current'],
    [undefined, [writer, author], 'current'],
    ['low', [author, writer], 'record_mismatch'],
    ['high', [author], 'current'],
    [undefined, [author], 'current'],
    ['high', [author, { ...writer, kind: 'co-author' }], 'current'],
    ['high', [author, { ...writer, model: 'a-different-model' }], 'current'],
    ['high', [author, { ...writer, family: 'gemini' }], 'author_unknown'],
    [
      'high',
      [author, { ...writer, family: 'gemini', model: 'gemini-4-neon' }],
      'profile_not_eligible',
    ],
  ] as const) {
    for (const sub of ['status', 'run'] as const) {
      const exit = await check(sub, id, entries);
      const line = p.last();
      if (expected === 'current') {
        assert.equal(exit, EXIT.passed, JSON.stringify(line));
        assert.equal(sub === 'status' ? line.plan.status : line.status, 'current');
      } else {
        assert.equal(exit, EXIT.refused, JSON.stringify(line));
        assert.equal(line.refusal, expected);
        assert.equal(line.plan, undefined);
      }
    }
  }
  assert.equal(await check('status', 'low'), EXIT.refused);
  assert.equal(p.last().refusal, 'record_mismatch');
  assert.equal(await check('status'), EXIT.passed);
  assert.equal(p.last().plan.status, 'current');
  for (const sub of ['status', 'run'] as const) {
    assert.equal(await check(sub, 'high', [author, writer], p.tip), EXIT.refused);
    assert.equal(p.last().refusal, 'record_mismatch');
  }
  assert.deepEqual(calls, ['count HIGH', 'review HIGH']);
  assert.deepEqual(p.verdicts(), before);
});

test('selection oracle: explicit selection has no fallback, default selection retains it', async (t) => {
  const { p, calls, check, unavailable } = selection(t, ['low', 'high']);
  unavailable.add('LOW');
  assert.equal(await check('run', 'low'), EXIT.jobBlocked, JSON.stringify(p.last()));
  assert.equal(p.last().cause, 'unavailable');
  assert.deepEqual(calls, ['count LOW', 'review LOW']);
  assert.deepEqual(p.verdicts(), []);
  calls.length = 0;
  assert.equal(await check('run'), EXIT.passed, JSON.stringify(p.last()));
  assert.deepEqual(calls, ['count LOW', 'review LOW', 'count HIGH', 'review HIGH']);
  const [v] = p.verdicts();
  assert.equal(v?.profile.requested, 'low');
  assert.equal(v?.profile.used.id, 'high');
  calls.length = 0;
  for (const sub of ['status', 'run'] as const) {
    assert.equal(await check(sub, 'low'), EXIT.refused);
    assert.equal(p.last().refusal, 'record_mismatch');
    assert.equal(await check(sub, 'high'), EXIT.passed);
  }
  assert.deepEqual(calls, []);
});

test('selection oracle: no eligible profile and a later head are distinct decisions', async (t) => {
  const { p, calls, check } = selection(t, ['low', 'high']);
  const own = [{ kind: 'author', family: 'gemini', model: 'gemini-4-neon' }];
  assert.equal(await check('run', 'high', own), EXIT.refused);
  assert.equal(p.last().refusal, 'profile_not_eligible');
  assert.deepEqual(calls, []);
  assert.equal(await check('run', 'high'), EXIT.passed);
  p.head = p.commitOn(p.head, { 'example.ts': 'export const changed = true;\n' });
  assert.equal(
    await check('status', 'low', [author, writer]),
    EXIT.passed,
    JSON.stringify(p.last()),
  );
  assert.equal(p.last().plan.round, 2);
  assert.equal(await check('run', 'low', [author, writer]), EXIT.passed, JSON.stringify(p.last()));
  assert.deepEqual(calls, ['count HIGH', 'review HIGH', 'count LOW', 'review LOW']);
  assert.equal(p.verdicts().length, 2);
});

for (const protectedHelper of [false, true])
  test(
    protectedHelper
      ? 'a refresh sends only visible PR paths and assigns QA only to authored changes'
      : 'a QA path alone does not force a review refresh for an upstream helper',
    async (t) => {
      // The first reviewer can read both authored files. The refresh uses the same role
      // with a narrower release. Only the imported base file belongs in the short delta.
      const { p, config, check, prompts } = selection(t);
      const base = {
        ...config,
        schemaVersion: 8,
        review: {
          ...config.review,
          rounds: 1,
          shortCheck: true,
          ...(protectedHelper ? { required: [{ role: 'code-review', paths: 'repository' }] } : {}),
        },
        qa: {
          required: [
            { role: 'qa-authored', paths: ['example.ts'] },
            { role: 'qa-base', paths: ['other.ts'] },
          ],
        },
      };
      p.tip = p.commitOn(p.tip, {
        'temrax.config.json': JSON.stringify(base),
        'other.ts': 'export const other = 1;\n',
      });
      p.head = p.commitOn(p.tip, {
        'example.ts': "import { other } from './other.ts';\nexport const example = other;\n",
        'unused/private.ts': 'export const hidden = 2;\n',
      });
      assert.equal(await check('run', 'sol'), EXIT.passed, JSON.stringify(p.last()));
      const original = p.verdicts();
      p.tip = p.commitOn(p.tip, { 'other.ts': 'export const other = 2;\n' });
      if (!protectedHelper) {
        assert.equal(await check('status', 'sol'), EXIT.passed, JSON.stringify(p.last()));
        assert.equal(p.last().plan.status, 'current');
        assert.equal(await check('run', 'high'), EXIT.refused);
        assert.equal(p.last().refusal, 'record_mismatch');
        assert.deepEqual(prompts, []);
        assert.deepEqual(p.verdicts(), original);
        return;
      }
      assert.equal(await check('run', 'high'), EXIT.passed, JSON.stringify(p.last()));
      assert.equal(prompts.length, 1);
      const [brief] = prompts;
      assert.ok(brief);
      assert.match(brief, /The head is unchanged\./u);
      assert.match(brief, /Other differences are changes on the base branch\./u);
      assert.deepEqual(
        brief.split('PR paths in this view (JSON)\n')[1]?.split('\n')[0],
        '["example.ts"]',
      );
      assert.ok(!brief.includes('unused/private.ts'));
      assert.ok(brief.includes('Delta paths:\n- other.ts\n'));
      assert.ok(brief.includes('QA plan for qa-authored (evidence only)'));
      assert.equal(brief.split('No current QA plan.').length - 1, 1);
      assert.ok(!brief.includes('qa-base'));
    },
  );

for (const team of [false, true])
  test(
    'role result stores charged entries and retains the acting account, team: ' + team,
    async (t) => {
      const p = onPlatform(
        t,
        team
          ? {
              ...CONFIG,
              ...teamProject,
              mergeGovernance: { ...CONFIG.mergeGovernance, ...teamProject.mergeGovernance },
            }
          : CONFIG,
      );
      p.api.answer = 'finished\nChecks completed.';
      const login = 'Example-Developer';
      const host: Host = {
        ...p.host,
        github: (gh) => ({
          run: async (args, input, limit) =>
            args.some((field) => field.includes('viewer'))
              ? { exit: 0, stdout: Buffer.from(JSON.stringify({ data: { viewer: { login } } })) }
              : p.host.github!(gh).run(args, input, limit),
        }),
      };
      const args = p.args('run', [
        '--operation',
        'role',
        ...(team ? ['--ci', 'github-actions'] : []),
      ]);
      assert.equal(await run(args, host), EXIT.passed, JSON.stringify(p.last()));
      const stored = await gitGovernanceStore(
        { repository: p.world.repository, git: gitPath() },
        'role-result',
      ).list();
      assert.equal(stored.length, 1);
      const result = stored[0]!.record;
      assert.equal(result.operation, 'role');
      assert.equal(result.schemaVersion, 4);
      assert.ok(result.contentKey.judged.length > 0);
      assert.deepEqual(result.team, team ? { account: login } : null);
    },
  );
test('after an empty commit a third family is eligible and the reviewer family is not', async (t) => {
  const { p, check, calls } = selection(t);
  assert.equal(await check('run', 'high', [author]), EXIT.passed);
  const before = p.verdicts();
  p.head = git(p.world.repository, [
    '-c',
    'user.name=Example',
    '-c',
    'user.email=example@example.invalid',
    'commit-tree',
    p.head + '^{tree}',
    '-p',
    p.head,
    '-m',
    'empty',
  ]);
  for (const sub of ['status', 'run'] as const) {
    assert.equal(await check(sub, 'high', [author, writer]), EXIT.passed, JSON.stringify(p.last()));
    assert.equal(sub === 'status' ? p.last().plan.status : p.last().status, 'current');
    assert.equal(
      await check(sub, 'high', [author, { ...writer, family: 'gemini', model: 'gemini-4-neon' }]),
      EXIT.refused,
    );
    assert.equal(p.last().refusal, 'profile_not_eligible');
  }
  assert.deepEqual(p.verdicts(), before);
  assert.deepEqual(calls, ['count HIGH', 'review HIGH']);
});

test('T13: review run stores a verdict for merge base and head on non-main default branch develop and non-default target branches', async (t) => {
  for (const baseRefName of ['develop', 'main', 'feature/parent']) {
    const p = onPlatform(t, CONFIG);
    const host: Host = {
      ...p.host,
      github: () => ({
        run: async () => ({
          exit: 0,
          stdout: Buffer.from(
            pullAnswer(
              {
                headRefOid: p.head,
                baseRefName,
                baseRef: { target: { oid: p.tip } },
              },
              { mergeQueue: null, defaultBranchRef: { name: 'develop' } },
            ),
          ),
        }),
      }),
    };
    assert.equal(await run(p.args('run'), host), EXIT.passed, JSON.stringify(p.last()));
    assert.equal(p.last().status, 'written', baseRefName);
    assert.equal(p.verdicts().length, 1, baseRefName);
    assert.equal(p.verdicts()[0]!.binding.head, p.head, baseRefName);
    assert.equal(p.verdicts()[0]!.binding.base, p.tip, baseRefName);
  }
});
