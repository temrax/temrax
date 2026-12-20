import assert from 'node:assert/strict';
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { before, test, type TestContext } from 'node:test';
import { createLocalVcs, openLocalVcs } from '@temrax/vcs-local';
import {
  checkGreenRecord,
  loadJournal,
  readGreenPointer,
  runVerification,
  indexJournals,
} from '@temrax/verify';
import { clientAnswers, type ReplayClient } from '../src/recordings.ts';
import { playAnswers } from '../src/replay.ts';
import { shelfGit } from '../src/shelf.ts';
import { clients, resume } from './support/interruption-oracle.ts';
import {
  inventoryAnswer,
  passing,
  verificationWorld,
} from '../../verify/test/support/verification.ts';
import { temporaryFolder } from '../../verify/test/support/world.ts';
import type { Script } from '../../verify/test/support/execution.ts';

// One approved candidate, separate pull, journal and local main per recording.
async function seed(t: TestContext) {
  const fixture = await verificationWorld(t, { verify: { effectLevel: 'required' } });
  const inventory = inventoryAnswer(fixture.world.plan);
  const { digest, scaffold } = await fixture.approveCounted(inventory);
  return { fixture, inventory, approval: digest, binding: scaffold.binding };
}
let seedData: Awaited<ReturnType<typeof seed>>;
before(async (t) => {
  assert.ok('test' in t);
  seedData = await seed(t);
});

async function shelf(t: TestContext, client: ReplayClient) {
  const root = temporaryFolder(t, client);
  const directory = join(root, 'shelf.git');
  const vcs = await createLocalVcs(directory);
  const { base, head, toy } = seedData.fixture.world;
  cpSync(join(toy.repository, '.git', 'objects'), join(directory, 'objects'), { recursive: true });
  const git = shelfGit(root, directory);
  git(['update-ref', 'refs/heads/main', base]);
  const readMain = () => git(['rev-parse', 'refs/heads/main']);
  return { root, directory, vcs, base, head, readMain, beforeMerge: readMain };
}

function interruptedCommands() {
  const scripts = passing();
  // Whichever test follows the build is interrupted after writing its report.
  const interrupt: Script = async (call, checkout) => {
    await scripts[call.member]!(call, checkout);
    return { outcome: 'ended', exitCode: 0, output: 'complete', cancel: 'requested' };
  };
  return { ...scripts, alpha: interrupt, beta: interrupt };
}

function verification(journal: string) {
  const { fixture, inventory, approval } = seedData;
  const { world } = fixture;
  return (run: string, contract: typeof world.contract, previous: string | null) => {
    // Discard reports in the checkout. The evidence store keeps the old bytes.
    rmSync(join(world.toy.repository, '.toy-reports'), { recursive: true, force: true });
    return runVerification({
      admission: world.admission({ approval, contract }),
      inventory,
      execution: fixture.input(previous ? passing() : interruptedCommands(), {
        run,
        journal,
        records: { contract, basePlan: world.plan, approvals: world.store },
        ...(previous ? { reuse: { grant: null, resume: previous } } : {}),
      }),
    });
  };
}

for (const client of clients) {
  test(client + ' resumes the same contract and lands only a freshly verified head', async (t) => {
    const request = clientAnswers(client);
    const { fixture, binding, approval } = seedData;
    const { contract, store } = fixture.world;
    const local = await shelf(t, client);
    const { head, base, readMain } = local;
    const draft = await local.vcs.openDraft({ id: request.pull, base, head });
    const journal = join(local.root, 'runs');
    const verify = verification(journal);
    const runId = (attempt: number) => (request.pull * 10 + attempt).toString(16).padStart(32, '0');
    const initial = runId(1);
    const first = await verify(initial, contract, null);
    const original = loadJournal(journal, initial);
    assert.deepEqual(
      {
        verdict: first.result.verdict,
        reason: first.result.reason,
        journal: original.dispatches.map((d) => d.terminal?.entry),
        green: first.green,
      },
      resume.first,
    );
    assert.equal(first.blocks, true);
    assert.equal(readGreenPointer(journal, initial), null);
    assert.equal(first.result.plan.approval, approval);
    assert.equal(readMain(), base);

    const saved = join(local.root, 'continuation');
    if (request.continuation === 'handoff') writeFileSync(saved, initial);
    const vcs =
      request.continuation === 'session' ? local.vcs : await openLocalVcs(local.directory);
    const previous =
      request.continuation === 'handoff'
        ? readFileSync(saved, 'utf8')
        : request.continuation === 'reopen'
          ? loadJournal(journal, initial).run
          : initial;
    assert.equal(previous, initial);
    assert.deepEqual(await vcs.read(request.pull), draft);
    const commands = fixture.witnessed.length;
    const changed = await verify(runId(2), { ...contract, risks: [] }, previous);
    assert.equal(changed.green, null);
    assert.equal(changed.admission?.outcome, 'refused');
    assert.equal(changed.admission.reason, 'stale_plan');
    assert.equal(changed.result.schemaVersion, 1);
    assert.ok(changed.admission.fields.includes('contract'));
    assert.deepEqual(
      {
        reason: changed.result.reason,
        commands: fixture.witnessed.length - commands,
        main: readMain() === base ? 'base' : 'moved',
      },
      resume.changed,
    );

    const last = runId(3);
    const fresh = await verify(last, contract, previous);
    assert.ok(fresh.green);
    assert.equal(readGreenPointer(journal, last), fresh.green);
    const checked = await checkGreenRecord(
      { journal, store, evidence: fixture.store },
      fresh.green,
    );
    assert.equal(checked.outcome, 'valid');
    assert.deepEqual(checked.green.binding, binding);
    assert.equal(checked.green.approval, approval);
    assert.equal(checked.green.run, last);
    assert.equal(checked.green.binding.head, head);
    assert.equal(checked.green.binding.base, base);
    assert.deepEqual(loadJournal(journal, initial), original);
    const index = await indexJournals(journal, '', fixture.store, store);
    assert.ok(index);
    assert.deepEqual(
      index.filter((d) => d.run === initial).map((d) => d.dispatch.binding),
      [binding, binding],
    );
    const { observed } = await playAnswers(request.finish, {
      ...local,
      vcs,
      tree: checked.green.binding.tree,
    });
    assert.deepEqual(
      {
        verdict: fresh.result.verdict,
        commands: fixture.witnessed
          .slice(commands)
          .map((c) => c.member)
          .sort(),
        journal: loadJournal(journal, last).dispatches.map((d) => d.terminal?.entry),
        reused: fresh.result.counts.reused,
        pull: observed.outcome,
        main: readMain() === checked.green.binding.head ? 'verified-head' : 'other',
      },
      resume.same,
    );
  });
}
