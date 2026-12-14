// Row M7.6f: the merge queue run in the shape CI gives it. P runs on the records repository, which
// holds B, H, Q, the published records and a contract package of two revisions. V runs on a fresh
// repository built as the workflow builds it: `git init`, a fetch of the group commit alone, a
// detached checkout, with no user or system Git configuration. Its checkout holds Q's objects and no
// record, so the contract chain must come from P's plan. GitHub answers the queue read with recorded
// answers through the host's seam; nothing reaches the network.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { before, type TestContext } from 'node:test';
import { writeContractChoice } from '@temrax/gate';
import { parseCiRecord } from '@temrax/schema/ci';
import { parseVerifyRecord, type ContractHeadV2 } from '@temrax/schema/verify';
import { operationSettings } from '@temrax/core/config';
import { baseConfiguration, recordDigest, storeContract } from '@temrax/verify';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { projectText } from '../../gate/test/support/world.ts';
import { entry, queueAnswer, queuePlatform } from '../../vcs-github/test/support/queue-world.ts';
import { ok } from '../../vcs-github/test/support/world.ts';
import { writeZip } from '../../ci-github-actions/test/support/zip.ts';
import { queueWorld } from './support/queue-world.ts';
import { APPROVE, PROJECT } from './support/verify.ts';
import { gitPath } from './support/world.ts';

const REPOSITORY = 'toy-owner/toy-repo';
const PULL = 7;
const CONTRACTS = 'refs/temrax/contracts';
// The toy caller names its own reviewed checker. Without this prefix, the pin and
// checker together would be mixed at confirmation, in V and in G.
const ENFORCING = ['--enforcing', 'example.ts'];

/** Git without user or system configuration, as the workflow runs it for V's checkout. */
const plainGit = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  ),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
};
const git = (directory: string, ...args: string[]) =>
  execFileSync(gitPath(), ['-C', directory, ...args], { encoding: 'utf8', env: plainGit }).trim();

/** The first revision of the toy package and its addendum, both authorized by the architect. */
function heads(): { one: ContractHeadV2; two: ContractHeadV2 } {
  const one = parseVerifyRecord(
    JSON.stringify({
      schemaVersion: 2,
      kind: 'contract-head',
      package: 'EXAMPLE.1',
      scope: 'repository',
      risks: [],
      criteria: [],
      protective: false,
      surfaces: [],
      revision: 1,
      previous: null,
      authorizer: { role: 'architect', profile: null },
    }),
    'contract-head',
  ) as ContractHeadV2;
  const two = parseVerifyRecord(
    JSON.stringify({ ...one, risks: ['toy-risk'], revision: 2, previous: recordDigest(one) }),
    'contract-head',
  ) as ContractHeadV2;
  return { one, two };
}

async function ciWorld(t: TestContext) {
  const configText = projectText({
    gateEffect: 'required',
    extra: { operation: teamProject.operation, delivery: teamProject.delivery },
    required: [{ role: 'review', paths: ['example.ts'] }],
  });
  const world = queueWorld(t, JSON.parse(configText), {
    ...PROJECT,
    'temrax.pin.json': '{}\n',
    'docs/example.md': 'The new pin.\n',
  });
  const records = { repository: world.repository, git: gitPath() };
  const head = world.candidate;
  const base = world.base;
  const tree = git(world.repository, 'merge-tree', '--write-tree', base, head).split('\n')[0]!;
  const group = execFileSync(
    gitPath(),
    [
      '-C',
      world.repository,
      '-c',
      'user.name=Toy Queue',
      '-c',
      'user.email=queue@example.invalid',
      'commit-tree',
      tree,
      '-p',
      base,
      '-m',
      `Delivery (#${PULL})`,
    ],
    { encoding: 'utf8', env: plainGit },
  ).trim();
  git(
    world.repository,
    'update-ref',
    `refs/heads/gh-readonly-queue/main/pr-${PULL}-${base}`,
    group,
  );
  git(world.repository, 'update-ref', `refs/pull/${PULL}/head`, head);
  const { one, two } = heads();
  // Another package in the store: P carries none of it.
  const elsewhere = parseVerifyRecord(
    JSON.stringify({ ...one, package: 'EXAMPLE.2' }),
    'contract-head',
  ) as ContractHeadV2;
  await storeContract({ ...records, ref: CONTRACTS }, elsewhere, ['Owner-One']);
  await storeContract({ ...records, ref: CONTRACTS }, one, ['Owner-One']);
  const bound = await storeContract({ ...records, ref: CONTRACTS }, two, ['Owner-One']);
  const contractFile = world.file('contract-two.json', JSON.stringify(two));
  const config = (await baseConfiguration(records, base)).config;
  assert.equal(operationSettings(config).mode, 'team');
  const chosen = await writeContractChoice(records, config, {
    repository: REPOSITORY,
    pullRequest: PULL,
    head,
    contract: bound,
  });
  assert.equal(chosen.status, 'written');
  git(world.repository, 'config', '--local', 'temrax.account', 'toy-owner');
  const confirm = [
    'verify',
    'confirm',
    '--repository',
    world.repository,
    '--base',
    base,
    '--contract',
    contractFile,
    '--git',
    gitPath(),
    '--head',
    head,
    ...ENFORCING,
    ...APPROVE,
  ];
  assert.equal(await run(confirm, world.host), EXIT.passed, JSON.stringify(world.line()));
  const queue = queuePlatform(() =>
    ok(
      queueAnswer(
        [entry({ group: { commit: group, parents: [base] }, base, pull: { number: PULL, head } })],
        base,
      ),
    ),
  );
  const host: Host = { ...world.host, github: () => queue.runner };
  const planFolder = join(world.root, 'plan');
  const plan = [
    'gate',
    'queue-plan',
    '--remote',
    world.repository,
    '--repository-name',
    REPOSITORY,
    '--base',
    base,
    '--group',
    group,
    '--run-id',
    '4711',
    '--attempt',
    '1',
    '--workflow-ref',
    `${REPOSITORY}/.github/workflows/queue-gate-shadow.yml@refs/heads/main`,
    '--workflow-sha',
    base,
    '--pin-tag',
    'pin-14',
    '--pin-commit',
    base,
    '--out',
    planFolder,
    '--git',
    gitPath(),
    '--gh',
    join(world.root, 'gh-stand-in'),
  ];
  assert.equal(await run(plan, host), EXIT.passed, JSON.stringify(world.line()));
  assert.equal(world.line().outcome, 'planned');
  const planDigest = world.line().manifest as string;
  /** V's checkout as the workflow makes it: a new repository with the group commit alone. */
  const pristine = join(world.root, 'checkout');
  mkdirSync(pristine);
  git(pristine, 'init', '--quiet');
  git(pristine, 'fetch', '--quiet', '--no-tags', world.repository, group);
  git(pristine, 'checkout', '--quiet', '--detach', 'FETCH_HEAD');
  const checkout = (name: string) => {
    const folder = join(world.root, name);
    cpSync(pristine, folder, { recursive: true });
    return folder;
  };
  const vRun = (repository: string, planAt: string, out: string) => [
    'verify',
    'queue-run',
    '--repository',
    repository,
    '--plan',
    planAt,
    ...ENFORCING,
    '--out',
    out,
    '--attempt',
    '1',
    '--git',
    gitPath(),
  ];
  // G reads the successful run's artifact unchanged. The refusal cases use
  // independent copies of the pristine checkout and run their own valid twin.
  const runGreen = async () => {
    const fresh = checkout('v');
    assert.equal(git(fresh, 'for-each-ref', 'refs/temrax/'), '');
    const out = join(world.root, 'v-out');
    const exit = await run(vRun(fresh, planFolder, out), world.host);
    return { fresh, out, exit, answer: world.line() };
  };
  let green: ReturnType<typeof runGreen> | undefined;
  return {
    greenRun: () => (green ??= runGreen()),
    world,
    base,
    head,
    group,
    one,
    two,
    elsewhere,
    bound,
    contractFile,
    planFolder,
    planDigest,
    queue,
    checkout,
    vRun,
  };
}

type CiWorld = Awaited<ReturnType<typeof ciWorld>>;
let w: CiWorld;
before(async (t) => {
  assert.ok('after' in t);
  w = await ciWorld(t);
});

/** A copy of P's plan with `change` applied to its manifest and evidence folder. */
function planCopy(
  w: CiWorld,
  name: string,
  change: (manifest: Record<string, any>, evidence: string) => void,
): string {
  const folder = join(w.world.root, name);
  cpSync(w.planFolder, folder, { recursive: true });
  const manifestFile = join(folder, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  change(manifest, join(folder, 'evidence'));
  writeFileSync(manifestFile, JSON.stringify(manifest));
  return folder;
}

test('the CI-shaped world: P carries the chain, V on a checkout with Q alone runs green; as pin-13 did, it refuses', async () => {
  // P carries both revisions of the package, and nothing else of the contract store.
  const manifest = parseCiRecord(
    readFileSync(join(w.planFolder, 'manifest.json'), 'utf8'),
    'ci-verify-plan',
  );
  assert.ok(manifest.records.includes(recordDigest(w.one)));
  assert.ok(manifest.records.includes(recordDigest(w.two)));
  assert.equal(manifest.binding.contract, w.bound);
  assert.ok(!manifest.records.includes(recordDigest(w.elsewhere)), 'no other package travels');
  // The twin first, pin-13's path: planning in that checkout without the carried chain.
  const old = w.checkout('v-old');
  const plain = [
    'verify',
    'plan',
    '--repository',
    old,
    '--base',
    w.base,
    '--contract',
    w.contractFile,
    '--git',
    gitPath(),
  ];
  assert.equal(await run(plain, w.world.host), EXIT.domainBlocked);
  assert.equal(w.world.line().reason, 'contract_unauthorized', JSON.stringify(w.world.line()));
  // V with the carried chain: it installs the chain, counts, runs and writes a green manifest.
  const { fresh, out, exit, answer } = await w.greenRun();
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.equal(answer.outcome, 'ran');
  const ranManifest = parseCiRecord(
    readFileSync(join(out, 'manifest.json'), 'utf8'),
    'ci-verify-run',
  );
  assert.notEqual(ranManifest.green, null);
  assert.equal(ranManifest.plan.contract, w.bound);
  // The chain is in V's own checkout now, never pushed anywhere.
  assert.notEqual(git(fresh, 'for-each-ref', CONTRACTS), '');
});

test('a plan without the full chain, a superseded bound head and an altered record refuse before anything runs', async () => {
  const refused = async (planAt: string, name: string) => {
    const out = join(w.world.root, `out-${name}`);
    assert.equal(await run(w.vRun(w.checkout(name), planAt, out), w.world.host), EXIT.refused);
    assert.equal(w.world.line().refusal, 'plan_unreadable', JSON.stringify(w.world.line()));
  };
  // The chain without its first revision.
  await refused(
    planCopy(w, 'plan-partial', (manifest, evidence) => {
      rmSync(join(evidence, recordDigest(w.one)));
      manifest.records = manifest.records.filter(
        (digest: string) => digest !== recordDigest(w.one),
      );
    }),
    'partial',
  );
  // The bound head is the superseded first revision.
  await refused(
    planCopy(w, 'plan-superseded', (manifest) => {
      manifest.binding.contract = recordDigest(w.one);
    }),
    'superseded',
  );
  // A carried revision whose bytes were altered.
  await refused(
    planCopy(w, 'plan-altered', (_manifest, evidence) => {
      const file = join(evidence, recordDigest(w.one));
      writeFileSync(file, readFileSync(file, 'utf8').replace('EXAMPLE.1', 'EXAMPLE.9'));
    }),
    'altered',
  );
  // The twin: the unchanged plan in a fresh checkout runs.
  const out = join(w.world.root, 'out-twin');
  assert.equal(
    await run(w.vRun(w.checkout('twin'), w.planFolder, out), w.world.host),
    EXIT.passed,
    JSON.stringify(w.world.line()),
  );
  assert.ok(readdirSync(join(out, 'evidence')).length > 0);
});

/** An artifact folder as GitHub serves it: a zip of its manifest and evidence. */
const zipOf = (folder: string) =>
  writeZip([
    { name: 'manifest.json', bytes: new Uint8Array(readFileSync(join(folder, 'manifest.json'))) },
    ...readdirSync(join(folder, 'evidence')).map((name) => ({
      name: `evidence/${name}`,
      bytes: new Uint8Array(readFileSync(join(folder, 'evidence', name))),
    })),
  ]);

test('G admits the green artifact V wrote in the CI-shaped world; one bound to another contract is refused', async () => {
  const { out, exit, answer } = await w.greenRun();
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  const green = answer.green as string;
  const g = async (verify: string, name: string) => {
    const archives: Record<string, Uint8Array> = { '11': zipOf(w.planFolder), '12': zipOf(verify) };
    const listed = (artifact: string, id: string) => ({
      id: Number(id),
      name: artifact,
      size_in_bytes: archives[id]!.length,
      expired: false,
      workflow_run: { id: 4711, head_sha: w.group },
    });
    const listing = JSON.stringify({
      total_count: 2,
      artifacts: [listed('temrax-plan-1', '11'), listed('temrax-verify-1', '12')],
    });
    const host: Host = {
      ...w.world.host,
      github: () => ({
        run: async (args, input, limit) => {
          const path = args.at(-1)!;
          if (path.endsWith('/actions/runs/4711/artifacts?per_page=100'))
            return { exit: 0, stdout: new TextEncoder().encode(listing) };
          const zip = /\/actions\/artifacts\/([0-9]+)\/zip$/u.exec(path);
          if (zip !== null) return { exit: 0, stdout: archives[zip[1]!]! };
          return w.queue.runner.run(args, input, limit);
        },
      }),
    };
    const gOut = join(w.world.root, name);
    await run(
      [
        'gate',
        'queue-run',
        '--remote',
        w.world.repository,
        '--repository-name',
        REPOSITORY,
        '--base',
        w.base,
        '--group',
        w.group,
        '--run',
        '4711',
        '--attempt',
        '1',
        '--out',
        gOut,
        '--gh',
        join(w.world.root, 'gh-stand-in'),
        '--git',
        gitPath(),
        ...ENFORCING,
        '--plan-digest',
        w.planDigest,
        '--workflow-ref',
        `${REPOSITORY}/.github/workflows/queue-gate-shadow.yml@refs/heads/main`,
        '--workflow-sha',
        w.base,
        '--pin-tag',
        'pin-14',
        '--pin-commit',
        w.base,
        '--history-out',
        `${gOut}-history`,
      ],
      host,
    );
    return w.world.line();
  };
  const admitted = await g(out, 'g');
  assert.equal(admitted.content.kind, 'rule');
  assert.deepEqual(admitted.verify, { status: 'verified', green }, JSON.stringify(admitted));
  // The twin: V's manifest bound to another contract than P's plan.
  const other = join(w.world.root, 'v-other');
  cpSync(out, other, { recursive: true });
  const manifestFile = join(other, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  manifest.plan.contract = recordDigest(w.one);
  writeFileSync(manifestFile, JSON.stringify(manifest));
  const refused = await g(other, 'g-twin');
  assert.equal(refused.verify.status, 'refused', JSON.stringify(refused.verify));
});
