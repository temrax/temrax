// `temrax gate queue-plan --remote` end to end (row M7.6e): job P knows only Q and B. It reads Q's
// queue entry with G's reader, fetches Q, H and the published records from the remote into a
// repository of its own with G's seams, resolves the pull request, H and the chosen contract with
// G's steps, takes the contract head from the published contract store, and plans as before.
// Explicit subject options must agree. The remote is a toy repository given by its full path; GitHub
// answers the queue read with recorded answers through the host's seam. Nothing reaches the network.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { before } from 'node:test';
import { writeContractChoice } from '@temrax/gate';
import { governanceRefs } from '@temrax/schema/governance';
import { parseCiRecord } from '@temrax/schema/ci';
import { parseVerifyRecord, type ContractHeadV2 } from '@temrax/schema/verify';
import { baseConfiguration, gitGovernanceStore, recordDigest, storeContract } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { GATE_QUEUE_PLAN_OPTIONS } from '../src/gate-queue-plan.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { projectText } from '../../gate/test/support/world.ts';
import { entry, queueAnswer, queuePlatform } from '../../vcs-github/test/support/queue-world.ts';
import { ok, type Answer } from '../../vcs-github/test/support/world.ts';
import { queueWorld } from './support/queue-world.ts';
import { APPROVE, type VerifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';

const REPOSITORY = 'toy-owner/toy-repo';
const PULL = 7;
const CONTRACTS = 'refs/temrax/contracts';

/** An authorized version-2 contract head; `package` tells two heads apart. */
function contractHead(name = 'EXAMPLE.1'): ContractHeadV2 {
  return parseVerifyRecord(
    JSON.stringify({
      schemaVersion: 2,
      kind: 'contract-head',
      package: name,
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
}

const git = (world: VerifyWorld, ...args: string[]) =>
  execFileSync(gitPath(), ['-C', world.repository, ...args], { encoding: 'utf8' }).trim();

interface Options {
  /** Write the operator's contract choice for H (default true). */
  readonly choose?: boolean;
  /** Confirm the predicted merge (default true). */
  readonly confirm?: boolean;
}

/**
 * A toy repository on a version-5 configuration as the remote: B, H, the group commit Q under the
 * queue's branch, the contract head in the published contract store, the choice for H and the
 * architect's confirmation; a GitHub whose queue holds Q as pull request 7 at H.
 */
async function remote(t: test.TestContext, single = false) {
  const world = queueWorld(
    t,
    JSON.parse(
      projectText(
        single
          ? { gateEffect: 'required' }
          : {
              gateEffect: 'required',
              extra: { operation: teamProject.operation, delivery: teamProject.delivery },
            },
      ),
    ),
  );
  const head = world.candidate;
  const base = world.base;
  const tree = git(world, 'merge-tree', '--write-tree', base, head).split('\n')[0]!;
  const group = git(
    world,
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
  );
  git(world, 'update-ref', `refs/heads/gh-readonly-queue/main/pr-${PULL}-${base}`, group);
  git(world, 'update-ref', `refs/pull/${PULL}/head`, head);
  if (single) return { world, head, base, group, tree, contract: '', contractFile: '' };
  const records = { repository: world.repository, git: gitPath() };
  const head2 = contractHead();
  const contract = await storeContract({ ...records, ref: CONTRACTS }, head2, ['Owner-One']);
  assert.equal(contract, recordDigest(head2));
  const contractFile = world.file('contract-v2.json', JSON.stringify(head2));
  const config = (await baseConfiguration(records, base)).config;
  const chosen = await writeContractChoice(records, config, {
    repository: REPOSITORY,
    pullRequest: PULL,
    head,
    contract,
  });
  assert.equal(chosen.status, 'written');
  git(world, 'config', '--local', 'temrax.account', 'toy-owner');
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
    ...APPROVE,
  ];
  assert.equal(await run(confirm, world.host), EXIT.passed, JSON.stringify(world.line()));
  return { world, head, base, group, tree, contract, contractFile };
}

let published: Awaited<ReturnType<typeof remote>>;
before(async (t) => {
  assert.ok('after' in t);
  published = await remote(t);
});

function subjectWorld(options: Options = {}, remoteWorld = published) {
  const { world: source, head, base, group, tree, contract, contractFile } = remoteWorld;
  const root = mkdtempSync(join(source.root, 'subject-'));
  const lines: string[] = [];
  const world = {
    ...source,
    root,
    host: { ...source.host, write: (line: string) => lines.push(line) },
    line: () => JSON.parse(lines.at(-1)!),
  };
  // Only the negative cases change the remote. Drop the corresponding published
  // refs in private copies so the other cases can keep reading the original.
  if (options.confirm === false || options.choose === false) {
    world.repository = join(root, 'remote');
    cpSync(source.repository, world.repository, { recursive: true });
    if (options.confirm === false) git(world, 'update-ref', '-d', 'refs/temrax/approvals');
    if (options.choose === false) git(world, 'update-ref', '-d', governanceRefs['contract-choice']);
  }
  const current = () =>
    ok(
      queueAnswer(
        [entry({ group: { commit: group, parents: [base] }, base, pull: { number: PULL, head } })],
        base,
      ),
    );
  let folders = 0;
  return {
    world,
    base,
    head,
    group,
    tree,
    contract,
    contractFile,
    current,
    hostWith(read: (count: number) => Answer = current): { host: Host; reads: () => number } {
      const github = queuePlatform(read);
      return {
        host: { ...world.host, github: () => github.runner },
        reads: () => github.calls.length,
      };
    },
    out: () => join(world.root, `plan-${(folders += 1)}`),
    args(out: string, extra: readonly string[] = []): string[] {
      return [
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
        `${REPOSITORY}/.github/workflows/queue-gate.yml@refs/heads/main`,
        '--workflow-sha',
        base,
        '--pin-tag',
        'pin-12',
        '--pin-commit',
        base,
        '--out',
        out,
        '--git',
        gitPath(),
        '--gh',
        join(world.root, 'gh-stand-in'),
        ...extra,
      ];
    },
  };
}

test('queue-plan takes --remote: the options name no check to skip', () => {
  assert.deepEqual(Object.keys(GATE_QUEUE_PLAN_OPTIONS).sort(), [
    '--attempt',
    '--base',
    '--contract',
    '--gh',
    '--git',
    '--group',
    '--head',
    '--node',
    '--out',
    '--parts',
    '--pin-commit',
    '--pin-tag',
    '--pull-request',
    '--remote',
    '--repository',
    '--repository-name',
    '--run-id',
    '--workflow-ref',
    '--workflow-sha',
  ]);
});

test('P needs no contract, choice or approval ref on a single-user base', async (t) => {
  const clean = await remote(t, true);
  const s = subjectWorld({}, clean);
  const { host } = s.hostWith();
  const out = s.out();
  assert.equal(git(s.world, 'for-each-ref', 'refs/temrax/'), '');
  assert.equal(await run(s.args(out), host), EXIT.passed, JSON.stringify(s.world.line()));
  const manifest = parseCiRecord(
    readFileSync(join(out, 'manifest.json'), 'utf8'),
    'ci-verify-plan',
  );
  assert.deepEqual(manifest.subject, {
    base: s.base,
    head: s.head,
    group: s.group,
    tree: s.tree,
    pullRequest: PULL,
  });
  assert.equal(git(s.world, 'for-each-ref', 'refs/temrax/'), '');
});

test('P resolves the pull request, H and the chosen contract from Q and B and plans the group commit', async () => {
  const s = subjectWorld();
  const { host, reads } = s.hostWith();
  const out = s.out();
  assert.equal(await run(s.args(out), host), EXIT.passed, JSON.stringify(s.world.line()));
  const answer = s.world.line();
  assert.equal(answer.outcome, 'planned', JSON.stringify(answer));
  assert.equal(answer.pullRequest, PULL);
  assert.equal(answer.head, s.head);
  assert.equal(answer.group, s.group);
  assert.equal(reads(), 1);
  const manifest = parseCiRecord(
    readFileSync(join(out, 'manifest.json'), 'utf8'),
    'ci-verify-plan',
  );
  assert.deepEqual(manifest.subject, {
    base: s.base,
    head: s.head,
    group: s.group,
    tree: s.tree,
    pullRequest: PULL,
  });
  assert.equal(manifest.binding.contract, s.contract);
  // The twin: the same world planned from explicit options gives the same manifest.
  const explicit = join(s.world.root, 'plan-explicit');
  const line = [
    ...s
      .args(explicit)
      .filter((_, index, all) => all[index] !== '--remote' && all[index - 1] !== '--remote'),
    '--repository',
    s.world.repository,
    '--pull-request',
    String(PULL),
    '--head',
    s.head,
    '--contract',
    s.contractFile,
  ];
  assert.equal(await run(line, host), EXIT.passed, JSON.stringify(s.world.line()));
  // Only the planning time tells them apart.
  const withoutTime = (folder: string) => {
    const { plannedAt, ...rest } = JSON.parse(readFileSync(join(folder, 'manifest.json'), 'utf8'));
    assert.equal(typeof plannedAt, 'string');
    return rest;
  };
  assert.deepEqual(withoutTime(explicit), withoutTime(out));
});

test('without the confirmation P names it; the subject it resolved stands in its line', async () => {
  const s = subjectWorld({ confirm: false });
  const out = s.out();
  assert.equal(await run(s.args(out), s.hostWith().host), EXIT.domainBlocked);
  const answer = s.world.line();
  assert.equal(answer.outcome, 'unplanned');
  assert.equal(answer.reason, 'confirmation_missing');
  assert.equal(answer.pullRequest, PULL);
  assert.equal(answer.head, s.head);
  assert.equal(existsSync(out), false);
});

test('explicit options that agree plan; any that differs refuses subject_mismatch and plans nothing', async () => {
  const s = subjectWorld();
  const { host } = s.hostWith();
  const other = join(s.world.root, 'contract-other.json');
  writeFileSync(other, JSON.stringify(contractHead('EXAMPLE.2')));
  const given = (pull: string, head: string, contract: string) => [
    '--pull-request',
    pull,
    '--head',
    head,
    '--contract',
    contract,
  ];
  const agreeing = s.out();
  assert.equal(
    await run(s.args(agreeing, given(String(PULL), s.head, s.contractFile)), host),
    EXIT.passed,
    JSON.stringify(s.world.line()),
  );
  assert.equal(s.world.line().outcome, 'planned');
  for (const [pull, head, contract, field] of [
    ['8', s.head, s.contractFile, 'pullRequest'],
    [String(PULL), s.base, s.contractFile, 'head'],
    [String(PULL), s.head, other, 'contract'],
  ] as const) {
    const out = s.out();
    assert.equal(await run(s.args(out, given(pull, head, contract)), host), EXIT.domainBlocked);
    const answer = s.world.line();
    assert.equal(answer.outcome, 'unplanned', JSON.stringify(answer));
    assert.equal(answer.reason, 'subject_mismatch');
    assert.notDeepEqual(answer.detail.given[field], answer.detail.resolved[field]);
    assert.deepEqual(answer.detail.resolved, {
      pullRequest: PULL,
      head: s.head,
      contract: s.contract,
    });
    assert.equal(existsSync(out), false);
  }
});

test('an entry the queue does not hold, an unreadable queue and no choice for H refuse with G reasons', async () => {
  const s = subjectWorld();
  const refuses = async (host: Host, reason: string) => {
    const out = s.out();
    assert.equal(await run(s.args(out), host), EXIT.domainBlocked);
    const answer = s.world.line();
    assert.equal(answer.outcome, 'unplanned', JSON.stringify(answer));
    assert.equal(answer.reason, reason);
    assert.equal(answer.pullRequest, null);
    assert.equal(existsSync(out), false);
    return answer;
  };
  // The queue no longer holds Q: main still at B, no entry.
  const missing = await refuses(s.hostWith(() => ok(queueAnswer([], s.base))).host, 'entry_stale');
  assert.deepEqual(missing.detail, { read: 'first', reason: 'entry_missing' });
  // Two entries for one group.
  const twice = entry({
    group: { commit: s.group, parents: [s.base] },
    base: s.base,
    pull: { number: PULL, head: s.head },
  });
  await refuses(
    s.hostWith(() =>
      ok(queueAnswer([twice, { ...twice, id: 'MQE_lQDOExample0000000002' }], s.base)),
    ).host,
    'entry_refused',
  );
  // GitHub does not answer.
  await refuses(s.hostWith(() => ({ exit: 1, stdout: '' })).host, 'entry_unreadable');
  // The twin: the current entry plans.
  assert.equal(await run(s.args(s.out()), s.hostWith().host), EXIT.passed);
});

test('no choice for H refuses contract_unchosen; a choice whose contract the store lacks refuses contract_unstored', async () => {
  const s = subjectWorld({ choose: false });
  const out = s.out();
  assert.equal(await run(s.args(out), s.hostWith().host), EXIT.domainBlocked);
  const unchosen = s.world.line();
  assert.equal(unchosen.reason, 'contract_unchosen', JSON.stringify(unchosen));
  // A choice written past the store's check names a contract the store does not hold.
  const absent = 'c'.repeat(64);
  await gitGovernanceStore(
    { repository: s.world.repository, git: gitPath() },
    'contract-choice',
  ).add({
    schemaVersion: 1,
    kind: 'contract-choice',
    repository: REPOSITORY,
    pullRequest: PULL,
    head: s.head,
    contract: absent,
  });
  assert.equal(await run(s.args(s.out()), s.hostWith().host), EXIT.domainBlocked);
  const unstored = s.world.line();
  assert.equal(unstored.reason, 'contract_unstored', JSON.stringify(unstored));
  assert.deepEqual(unstored.detail, { contract: absent });
  // Both refusals came after the entry: the line names its pull request and head.
  for (const answer of [unchosen, unstored]) {
    assert.equal(answer.pullRequest, PULL);
    assert.equal(answer.head, s.head);
  }
});

test('the option forms: exactly one of --repository and --remote; --remote needs --gh; all three subject options or none', async () => {
  const s = subjectWorld({ confirm: false, choose: false });
  const { host } = s.hostWith();
  const refused = async (line: string[]) => {
    assert.equal(await run(line, host), EXIT.refused);
    return s.world.line().refusal as string;
  };
  assert.equal(
    await refused(s.args(s.out(), ['--repository', s.world.repository])),
    'invalid_option',
  );
  const withoutRemote = s
    .args(s.out())
    .filter((_, index, all) => all[index] !== '--remote' && all[index - 1] !== '--remote');
  assert.equal(await refused(withoutRemote), 'invalid_option');
  const withoutGh = s
    .args(s.out())
    .filter((_, index, all) => all[index] !== '--gh' && all[index - 1] !== '--gh');
  assert.equal(await refused(withoutGh), 'invalid_option');
  // The option forms come before any read: without --gh an unreadable contract file is not read.
  const missingFile = join(s.world.root, 'no-such-contract.json');
  const subjectOptions = [
    '--pull-request',
    String(PULL),
    '--head',
    s.head,
    '--contract',
    missingFile,
  ];
  assert.equal(
    await refused(
      s
        .args(s.out(), subjectOptions)
        .filter((_, index, all) => all[index] !== '--gh' && all[index - 1] !== '--gh'),
    ),
    'invalid_option',
  );
  // The twin: with --gh the same file is read and refused.
  assert.equal(await refused(s.args(s.out(), subjectOptions)), 'contract_unreadable');
  // With --remote the subject options come all three or not at all.
  assert.equal(await refused(s.args(s.out(), ['--head', s.head])), 'missing_option');
  // The twin: the full --remote form is no refusal of an option; here no choice is published.
  assert.equal(await run(s.args(s.out()), host), EXIT.domainBlocked);
  assert.equal(s.world.line().reason, 'contract_unchosen');
});
