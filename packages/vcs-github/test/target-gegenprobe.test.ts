// Counter-test of the target branch: a separate author wrote the oracle from the section "The target
// branch" of `docs/design/vcs-github.md` alone. Every scenario runs against the real adapter and a
// small GitHub that keeps real ref names, so a write to a branch that is gone fails there.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdapterRefusal } from '@temrax/core/vcs';
import { isBranchName } from '../src/answers.ts';
import {
  acceptedName,
  expectedTarget,
  targetScenarios,
  type TargetExpectation,
  type TargetScenario,
} from './support/target-oracle.ts';
import { adapter, landingAnswer, ok, platform, pullAnswer, records } from './support/world.ts';

type World = ReturnType<typeof records>;

async function answerOf(
  { local, fork: base, head }: World,
  tree: string,
  scenario: TargetScenario,
) {
  const { name, event } = scenario;
  const tips = new Map([name, scenario.pullBase].map((branch) => [branch, base]));
  if (event && event.kind !== 'renamed') tips.set(event.to, base);
  const github = { main: name, pullBase: scenario.pullBase };
  const pass = (moment: string) => {
    if (event?.at !== moment) return;
    if (event.kind === 'retargeted') github.pullBase = event.to;
    else {
      if (event.kind === 'renamed') {
        tips.delete(github.main);
        tips.set(event.to, base);
        if (github.pullBase === github.main) github.pullBase = event.to;
      }
      github.main = event.to;
    }
  };
  const writes: string[] = [];
  const service = platform({
    read: () => {
      const tip = tips.get(github.pullBase)!;
      return ok(
        pullAnswer(
          {
            headRefOid: head,
            baseRefName: github.pullBase,
            baseRefOid: base,
            baseRef: { target: { oid: tip } },
          },
          { mergeQueue: null, defaultBranchRef: { name: github.main } },
        ),
      );
    },
    landing: () => {
      const answer = landingAnswer(base, head, tips.get(github.pullBase) === head, github.pullBase);
      const branch = answer.data.repository.defaultBranchRef;
      Object.assign(branch, { name: github.main, target: { oid: tips.get(github.main) } });
      return ok(JSON.stringify(answer));
    },
    advance: ({ ref, base: before, head: after }) => {
      writes.push(ref!);
      pass('before-write');
      const branch = ref!.slice('refs/heads/'.length);
      if (!ref!.startsWith('refs/heads/') || tips.get(branch) !== before)
        return { exit: 1, stdout: '{"data":{"updateRefs":null},"errors":[{"type":"NOT_FOUND"}]}' };
      tips.set(branch, after!);
      return ok('{"data":{"updateRefs":{"clientMutationId":null}}}');
    },
  });
  const vcs = adapter(service.runner, local, undefined, scenario.given ? { target: name } : {});
  let at: TargetExpectation['at'] = 'read';
  try {
    pass('before-first');
    await vcs.readTarget(7);
    at = 'landing';
    pass('before-last');
    const { outcome } = await vcs.fastForward!({ id: 7, base, head, tree });
    return { answer: outcome, at, writes };
  } catch (error) {
    if (!(error instanceof AdapterRefusal)) throw error;
    return { answer: error.reason, at, writes };
  }
}

test('the adapter binds, checks and names the target branch as the note says', async (t) => {
  const world = records(t);
  const tree = world.git(['rev-parse', `${world.head}^{tree}`]);
  // A landing starts four Git processes. The first reads are all compared, and every fifth landing.
  let landings = 0;
  const scenarios = targetScenarios().filter(
    (scenario) => expectedTarget(scenario).at === 'read' || landings++ % 5 === 0,
  );
  const seen = new Map<string, number>();
  const differences: string[] = [];
  const next = async () => {
    for (let scenario = scenarios.pop(); scenario; scenario = scenarios.pop()) {
      const expected = expectedTarget(scenario);
      const answer = await answerOf(world, tree, scenario);
      seen.set(expected.answer, (seen.get(expected.answer) ?? 0) + 1);
      for (const name of [scenario.name, scenario.pullBase, scenario.event?.to ?? 'main'])
        if (isBranchName(name) !== acceptedName(name))
          differences.push(`name ${JSON.stringify(name)}`);
      if (JSON.stringify(answer) !== JSON.stringify({ ...expected, writes: [...expected.writes] }))
        differences.push(
          `${scenario.label}: ${JSON.stringify({ scenario, expected, answer }).slice(0, 700)}`,
        );
    }
  };
  await Promise.all(Array.from({ length: 8 }, next));
  assert.deepEqual(differences.slice(0, 10), [], `${differences.length} differences`);
  for (const answer of ['merged', 'wrong_target', 'invalid_record', 'update_unconfirmed'])
    assert.ok((seen.get(answer) ?? 0) >= 10, `${answer}: ${seen.get(answer)}`);
  t.diagnostic(`scenarios compared: ${[...seen].map((entry) => entry.join(' ')).join(', ')}`);
});
