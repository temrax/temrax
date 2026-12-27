import assert from 'node:assert/strict';
import test from 'node:test';
import { recordValidity, reviewContent } from '@temrax/gate';
import { contentKey, correctedUnits, planRound, roundBudget } from '@temrax/review';
import { buildView, type ReviewView } from '@temrax/router';
import { governanceRecordDigest, type Verdict } from '@temrax/schema/governance';
import { configOf, contractHead, subject, verdict } from '../../gate/test/support/world.ts';
import { memoryObjects } from '../../router/test/support/objects.ts';
import { pastRounds } from '../src/review.ts';

const role = 'review';
const contract = contractHead();
const { repository, pullRequest } = subject;
const work = { role, repository, pullRequest, operation: 'review' as const };
const target = { ...work, name: repository, number: pullRequest, contract };

for (const [name, correction, upstream, pathsOnly, expected] of [
  ['correction+upstream', true, true, false, [2, 3, 'blocked']],
  ['paths-only', false, false, true, [1, 2, 'review']],
  ['correction alone', true, false, false, [2, 3, 'blocked']],
  ['protected upstream alone', false, true, false, [1, 2, 'review']],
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
    const content = (v: ReviewView) =>
      reviewContent(v, v === first ? before : after, role, contract);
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
          content: { config: after, configAt, contract },
          changes: async () => assert.fail(),
          viewOf,
        },
      );
    const open = await validity(one.record, second);
    assert.equal(open.status, correction ? 'effective' : 'stale');
    const corrected = open.status === 'effective' ? correctedUnits(first, second) : [];
    const past = (history: (typeof one)[]) => pastRounds(target, history, after, viewOf, configAt);
    const charged = roundBudget({ ...work, ...content(second), corrected }, await past([one]));
    const budget = roundBudget({ ...work, ...content(third) }, await past([one, two]));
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
