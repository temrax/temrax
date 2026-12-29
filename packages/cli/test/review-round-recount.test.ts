import assert from 'node:assert/strict';
import test from 'node:test';
import { recordValidity, reviewContent } from '@temrax/gate';
import { contentKey, correctedUnits, planRound, roundBudget, type RoundWork } from '@temrax/review';
import { buildView, type ReviewView } from '@temrax/router';
import { governanceRecordDigest, type Verdict } from '@temrax/schema/governance';
import {
  configOf,
  contractHead,
  digestOf,
  subject,
  verdict,
} from '../../gate/test/support/world.ts';
import { memoryObjects } from '../../router/test/support/objects.ts';
import { pastRounds } from '../src/review.ts';

const role = 'review';
const contract = contractHead();
const { repository, pullRequest } = subject;
const work = { role, repository, pullRequest, operation: 'review' as const };

for (const [name, correction, upstream, pathsOnly, expected, words] of [
  ['correction+upstream', true, true, false, [2, 3, 'blocked']],
  ['paths-only', false, false, true, [1, 2, 'review']],
  ['correction alone', true, false, false, [2, 3, 'blocked']],
  ['protected upstream alone', false, true, false, [1, 2, 'review']],
  ['correction+upstream with criteria', true, true, false, [2, 3, 'blocked'], false],
  ['correction+upstream with criteria and request', true, true, false, [2, 3, 'blocked'], true],
  ['protected upstream with criteria', false, true, false, [1, 2, 'review'], false],
  ['protected upstream with criteria and request', false, true, false, [1, 2, 'review'], true],
] as const) {
  test(name + ' preserves the charge after a judged edit', async () => {
    const objects = memoryObjects();
    const paths = upstream && !correction ? ['a.ts', 'b.ts'] : ['a.ts'];
    const before = configOf({ required: [{ role, paths }] });
    const after = pathsOnly
      ? configOf({ required: [{ role, paths: [...paths, 'c.ts'] }] })
      : before;
    const view = (config: typeof before, b: string, note: string, edit = '') => {
      const base = { 'b.ts': b, 'temrax.config.json': JSON.stringify(config) };
      return buildView({
        objects,
        base: objects.commit(base),
        candidate: objects.commit({ ...base, 'a.ts': "import './b.ts';" + edit, 'note.md': note }),
        security: { exclude: [], secretPatterns: [] },
      });
    };
    const first = await view(before, 'old', 'wrong');
    const b = upstream ? 'new' : 'old';
    const note = correction ? 'fixed' : 'wrong';
    const second = await view(after, b, note);
    const third = await view(after, b, note, '\nexport const x = 1;');
    const configAt = async (base: string) => (base === first.base ? before : after);
    const inputs =
      words === undefined
        ? undefined
        : {
            criteria: digestOf('criteria'),
            request: words ? digestOf('request') : null,
          };
    const content = (v: ReviewView) =>
      reviewContent(
        v,
        v === first ? before : after,
        role,
        contract,
        null,
        inputs && { criteria: inputs.criteria, request: !!inputs.request },
      );
    const stored = (v: ReviewView, round: number) => {
      const prior = verdict({
        round,
        base: v.base,
        head: v.candidate,
        line: correction && round === 1 ? 'VERDICT: REQUEST_CHANGES' : 'VERDICT: APPROVE',
      });
      const record: Verdict = {
        ...prior,
        schemaVersion: 4,
        team: null,
        toolRevision: '1.0.0',
        contentKey: contentKey(content(v), prior.profile.used),
      };
      return { record, digest: governanceRecordDigest(record) };
    };
    const one = stored(first, 1);
    const two = stored(second, 2);
    const viewOf = async ({ head }: { head: string }) => {
      const review = head === first.candidate ? first : head === second.candidate ? second : third;
      return { review, paths: [], sha256: review.sha256 };
    };
    const validity = (record: Verdict, v: ReviewView) =>
      recordValidity(
        record,
        { base: v.base, head: v.candidate },
        {
          content: {
            config: after,
            configAt,
            contract,
            ...(inputs && { criteriaAt: async () => inputs.criteria }),
          },
          changes: async () => assert.fail(),
          viewOf,
        },
      );
    const open = await validity(one.record, second);
    assert.equal(open.status, correction ? 'effective' : 'stale');
    const corrected = open.status === 'effective' ? correctedUnits(first, second) : [];
    const charge = async (current: RoundWork, history: (typeof one)[]) =>
      roundBudget(
        { ...current, ...inputs },
        await pastRounds(
          current,
          contract,
          history,
          after,
          viewOf,
          configAt,
          inputs && (async () => inputs),
        ),
      );
    const charged = await charge({ ...work, ...content(second), corrected }, [one]);
    const budget = await charge({ ...work, ...content(third) }, [one, two]);
    const stale = await validity(two.record, third);
    assert.equal(stale.status, 'stale');
    for (const shortCheck of [false, true]) {
      const next = planRound({
        newest: { round: 2, digest: two.digest, validity: stale },
        view: third,
        rounds: 2,
        shortCheck,
        budget,
      });
      assert.deepEqual([charged.units, budget.units, next.status], expected);
    }
  });
}

test('a later link keeps a correction charge even when its old configuration is missing', async () => {
  const config = configOf({ required: [{ role, paths: ['a.ts', 'b.ts', 'c.ts'] }] });
  const order = digestOf('order');
  const unit = (path: string) => ({ path, base: null, candidate: digestOf(path) });
  const current = { ...work, order, judged: [unit('a.ts')] };
  const stored = (pullRequest: number, round: number, ...paths: string[]) => {
    const base = digestOf(`${pullRequest}/${round}`).slice(0, 40);
    const prior = verdict({ pullRequest, round, base });
    const record: Verdict = {
      ...prior,
      schemaVersion: 4,
      team: null,
      toolRevision: '1.0.0',
      contentKey: contentKey(
        { order, judged: paths.map(unit), imports: [], rules: digestOf('rules') },
        prior.profile.used,
      ),
    };
    return { record, digest: governanceRecordDigest(record) };
  };
  const first = stored(8, 1, 'b.ts');
  const second = stored(8, 2, 'b.ts');
  const other = stored(9, 2, 'c.ts');
  const bridge = stored(10, 1, 'a.ts', 'b.ts');
  const history = [first, stored(9, 1, 'c.ts'), second, other, bridge];
  const reads: string[] = [];
  const past = (rows: typeof history) =>
    pastRounds(
      current,
      contract,
      rows,
      config,
      async () => assert.fail(),
      async (base) => {
        reads.push(base);
        throw new Error('configuration unavailable');
      },
    );

  await assert.rejects(past([...history, other]), /duplicate round/u);
  assert.deepEqual(reads, []);
  const budget = roundBudget(current, await past(history));
  assert.deepEqual(reads, [second.record.binding.base]);
  assert.deepEqual(budget.history, [first.digest, second.digest, bridge.digest]);
  assert.equal(budget.units, 4);
});
