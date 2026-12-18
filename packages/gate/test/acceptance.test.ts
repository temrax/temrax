// Acceptances in the judgement (REQ-GATE-004, -005, REQ-PROD-016): only a listed approver counts,
// and only for the accepted state: the head, its tree, the contract and the image that lands. Each
// row has the reasons it must give beside its twin that opens the gate.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judgeDelivery } from '../src/index.ts';
import type { Judgement, JudgementInput, ReasonCode } from '../src/index.ts';
import {
  accepted,
  configOf,
  contractHead,
  contractInput,
  deliveryOf,
  digestOf,
  images,
  landingOf,
  reviewsFor,
} from './support/world.ts';

type Expected = readonly [ReasonCode, string | null, string | null, string | null][];

const config = configOf();
const reasonsOf = (judgement: Judgement) =>
  judgement.reasons.map((entry) => [entry.code, entry.role, entry.surface, entry.record]);

function deliveryWithReviews(input: Partial<JudgementInput>): JudgementInput {
  const changed = input.changed ?? ['src/a.ts', 'src/b.ts'];
  return deliveryOf({ ...input, verdicts: input.verdicts ?? reviewsFor(changed) });
}

function judged(input: Partial<JudgementInput>, expected: Expected): Judgement {
  const judgement = judgeDelivery(deliveryWithReviews(input), config);
  assert.deepEqual(reasonsOf(judgement), expected);
  assert.equal(judgement.open, expected.length === 0);
  return judgement;
}

// The diff touches the paths of the owner surface `screens`.
const touched = ['src/a.ts', 'ui/screen.ts'];
const good = accepted();

test('a listed approver accepting the delivered state opens the gate and counts', () => {
  const judgement = judged({ changed: touched, acceptances: [good] }, []);
  assert.deepEqual(judgement.required.acceptances, ['screens']);
  assert.deepEqual(judgement.counted.acceptances, [good.digest]);
  // The same acceptance received twice is one.
  const twice = judged({ changed: touched, acceptances: [good, good] }, []);
  assert.deepEqual(twice.counted.acceptances, [good.digest]);
});

test('an unlisted account never counts; the listed account in another case does', () => {
  const other = accepted({ account: 'Someone-Else' });
  judged({ changed: touched, acceptances: [other] }, [
    ['acceptance_unlisted', null, 'screens', other.digest],
  ]);
  judged({ changed: touched, acceptances: [accepted({ account: 'owner-one' })] }, []);
  // With no approver configured, nobody accepts.
  const none = judgeDelivery(
    deliveryWithReviews({ changed: touched, acceptances: [good] }),
    configOf({ approvers: [] }),
  );
  assert.deepEqual(reasonsOf(none), [['acceptance_unlisted', null, 'screens', good.digest]]);
});

test('an acceptance for another head, tree or contract is stale', () => {
  for (const options of [
    { head: digestOf('older head').slice(0, 40) },
    { tree: digestOf('older tree').slice(0, 40) },
    { contract: digestOf('older contract') },
  ]) {
    const stale = accepted(options);
    judged({ changed: touched, acceptances: [stale] }, [
      ['acceptance_stale', null, 'screens', stale.digest],
    ]);
  }
});

test('a changed image after the acceptance needs a fresh one', () => {
  // The approver accepted the screens image; what lands now is another image.
  const landing = landingOf({ screens: digestOf('screens image, changed') });
  judged({ changed: touched, acceptances: [good], landing }, [
    ['image_changed', null, 'screens', good.digest],
  ]);
  // A fresh acceptance of the landing image is its twin.
  const fresh = accepted({
    surfaces: [{ id: 'screens', image: digestOf('screens image, changed') }],
  });
  judged({ changed: touched, acceptances: [good, fresh], landing }, []);
  // An image the composition could not name satisfies nothing.
  judged({ changed: touched, acceptances: [good], landing: { ...landingOf(), images: [] } }, [
    ['image_changed', null, 'screens', good.digest],
  ]);
});

test('each failing check of an acceptance gives its reason', () => {
  const wrong = accepted({
    account: 'Someone-Else',
    head: digestOf('older head').slice(0, 40),
    surfaces: [{ id: 'screens', image: digestOf('old image') }],
  });
  judged({ changed: touched, acceptances: [wrong] }, [
    ['acceptance_stale', null, 'screens', wrong.digest],
    ['acceptance_unlisted', null, 'screens', wrong.digest],
    ['image_changed', null, 'screens', wrong.digest],
  ]);
});

test('one satisfying acceptance is enough; a failing one beside it is not counted', () => {
  const other = accepted({ account: 'Someone-Else' });
  const judgement = judged({ changed: touched, acceptances: [other, good] }, []);
  assert.deepEqual(judgement.counted.acceptances, [good.digest]);
  // Two failing acceptances give the reasons of both.
  const stale = accepted({ contract: digestOf('older contract') });
  judged({ changed: touched, acceptances: [other, stale] }, [
    ['acceptance_stale', null, 'screens', stale.digest],
    ['acceptance_unlisted', null, 'screens', other.digest],
  ]);
});

test('only acceptances of the repository naming the surface are received', () => {
  const elsewhere = accepted({ repository: 'temrax/other' });
  judged({ changed: touched, acceptances: [elsewhere] }, [
    ['acceptance_missing', null, 'screens', null],
  ]);
  // An acceptance of another surface satisfies nothing here and is not counted.
  const charts = accepted({ surfaces: [{ id: 'charts', image: images.charts }] });
  const judgement = judged({ changed: touched, acceptances: [charts] }, [
    ['acceptance_missing', null, 'screens', null],
  ]);
  assert.deepEqual(judgement.counted.acceptances, []);
});

test('regression: the run is the criterion until the baseline changes', () => {
  // The surface's paths change but not its accepted image: no acceptance is needed.
  const unchanged = judged({ changed: ['charts/line.ts', 'src/chart.ts'] }, []);
  assert.deepEqual(unchanged.required.acceptances, []);
  // The baseline changes: the new image needs an acceptance.
  const changed = ['baselines/charts/line.png', 'src/chart.ts'];
  judged({ changed }, [['acceptance_missing', null, 'charts', null]]);
  const charts = accepted({ surfaces: [{ id: 'charts', image: images.charts }] });
  judged({ changed, acceptances: [charts] }, []);
});

test('owner: any touch of the surface needs an acceptance', () => {
  for (const changed of [['ui/screen.ts'], ['baselines/ui/home.png'], ['src/a.ts']]) {
    const needs = changed[0] !== 'src/a.ts';
    const judgement = judged(
      { changed },
      needs ? [['acceptance_missing', null, 'screens', null]] : [],
    );
    assert.deepEqual(judgement.required.acceptances, needs ? ['screens'] : []);
    if (needs) judged({ changed, acceptances: [good] }, []);
  }
});

test('one acceptance may cover several surfaces, each judged on its own', () => {
  const changed = ['baselines/charts/line.png', 'ui/screen.ts'];
  const both = accepted({
    surfaces: [
      { id: 'charts', image: images.charts },
      { id: 'screens', image: images.screens },
    ],
  });
  judged({ changed, acceptances: [both] }, []);
  // The charts image changed after the acceptance; screens still holds.
  const landing = landingOf({ charts: digestOf('charts image, changed') });
  judged({ changed, acceptances: [both], landing }, [
    ['image_changed', null, 'charts', both.digest],
  ]);
});

test('without an authorized contract no surface is required', () => {
  const judgement = judged(
    { changed: touched, contract: contractInput(contractHead(), false), acceptances: [good] },
    [['contract_unauthorized', null, null, contractInput().digest]],
  );
  assert.deepEqual(judgement.required.acceptances, []);
  assert.deepEqual(judgement.counted.acceptances, []);
});
