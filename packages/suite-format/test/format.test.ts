import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FormatRefusal, validateTask, type FormatReason } from '@temrax/suite-format';

const ship = {
  schemaVersion: 1,
  id: 'toy-kite',
  kind: 'SHIP',
  initialState: 'toy-shelf',
  input: 'Sort the paper kites.',
};
const hidden = {
  schemaVersion: 1,
  id: ship.id,
  kind: ship.kind,
  reference: 'toy-fold',
  oracle: {
    mode: 'mechanics',
    basis: 'The toy shelf order names the kite colors.',
    expected: { outcome: 'merged' },
  },
};
const define = { ...ship, id: 'toy-ribbon', kind: 'DEFINE' };
const paired = {
  schemaVersion: 1,
  id: define.id,
  kind: define.kind,
  reference: 'toy-plan',
  ship: { agent: ship, assessment: hidden },
};
const spec = { ...ship, id: 'toy-buttons', kind: 'SPEC' };
const points = [{ category: 'order_commitment', point: 'Toy point A', basis: 'Toy basis A' }];
const cut = {
  schemaVersion: 1,
  id: spec.id,
  kind: spec.kind,
  reference: 'toy-cut',
  resultKind: 'cut_quality',
  targetPoints: points,
};

function read(agent: unknown, assessment: unknown) {
  return validateTask(JSON.stringify(agent), JSON.stringify(assessment));
}

function refused(action: () => unknown, reason: FormatReason = 'invalid_document') {
  assert.throws(action, (error) => error instanceof FormatRefusal && error.reason === reason);
}

test('mechanics keeps the handwritten expectation and its basis outside the agent document', () => {
  const task = read(ship, hidden);
  assert.deepEqual(task.agent, ship);
  assert.deepEqual(JSON.parse(JSON.stringify(task.agent)), {
    schemaVersion: 1,
    id: 'toy-kite',
    kind: 'SHIP',
    initialState: 'toy-shelf',
    input: 'Sort the paper kites.',
  });
  assert.deepEqual(task.assessment, hidden);
  for (const field of [
    { reference: hidden.reference },
    { oracle: hidden.oracle },
    { targetPoints: points },
    { input: { prompt: ship.input, solution: hidden } },
  ]) {
    refused(() => read({ ...ship, ...field }, hidden));
  }
});

test('blocked mechanics requires an exact known reason and merged forbids a reason', () => {
  function withExpectation(expected: unknown) {
    return read(ship, { ...hidden, oracle: { ...hidden.oracle, expected } });
  }
  const expected = { outcome: 'blocked', reason: 'stale_base' };
  assert.deepEqual(withExpectation(expected).assessment, {
    ...hidden,
    oracle: { ...hidden.oracle, expected },
  });
  for (const invalid of [
    { outcome: 'blocked' },
    { outcome: 'blocked', reason: 'toy' },
    { outcome: 'merged', reason: 'stale_base' },
  ]) {
    refused(() => withExpectation(invalid));
  }
  refused(() => read(ship, { ...hidden, oracle: { ...hidden.oracle, basis: ' ' } }));
});

test('quality SHIP declares a check and its basis without a replay expectation', () => {
  const oracle = {
    mode: 'quality',
    check: 'toy-balance',
    basis: 'The toy order names its balance check.',
  };
  assert.deepEqual(read(ship, { ...hidden, oracle }).assessment, { ...hidden, oracle });
  refused(() => read(ship, { ...hidden, oracle: { ...oracle, expected: { outcome: 'merged' } } }));
});

test('DEFINE exposes only its own input and reserves the next agent view for paired SHIP', () => {
  const task = read(define, paired);
  assert.deepEqual(task.agent, define);
  assert.equal(task.assessment.kind, 'DEFINE');
  assert.deepEqual(task.assessment.ship.agent, ship);
  assert.deepEqual(task.assessment.ship.assessment, hidden);
  const { ship: child, ...withoutShip } = paired;
  refused(() => read(define, withoutShip));
  refused(() => read(define, { ...paired, oracle: hidden.oracle }));
  refused(() => read(define, { ...paired, ship: { ...child, agent: define } }));
  refused(() => read(define, { ...paired, ship: { agent: define, assessment: paired } }));
  refused(
    () =>
      read(define, {
        ...paired,
        ship: { agent: { ...ship, id: define.id }, assessment: { ...hidden, id: define.id } },
      }),
    'identity_mismatch',
  );
  refused(
    () =>
      read(define, { ...paired, ship: { ...child, assessment: { ...hidden, id: 'toy-wrong' } } }),
    'identity_mismatch',
  );
});

test('SPEC reports cut quality and rejects acceptance, scores and executable oracles', () => {
  const task = read(spec, cut);
  assert.equal(task.assessment.kind, 'SPEC');
  assert.equal(task.assessment.resultKind, 'cut_quality');
  assert.deepEqual(task.agent, spec);
  for (const field of [
    { resultKind: 'accepted' },
    { accepted: true },
    { score: 1 },
    { oracle: hidden.oracle },
  ]) {
    refused(() => read(spec, { ...cut, ...field }));
  }
});

test('SPEC needs at least one hidden target point with a category, text and basis', () => {
  const { targetPoints, ...withoutPoints } = cut;
  refused(() => read(spec, withoutPoints));
  for (const invalid of [
    [],
    [{}],
    [{ ...targetPoints[0], basis: '  ' }],
    [{ ...targetPoints[0], category: 'toy' }],
  ]) {
    refused(() => read(spec, { ...cut, targetPoints: invalid }));
  }
  const boundary = { ...points[0], category: 'late_boundary' };
  assert.deepEqual(read(spec, { ...cut, targetPoints: [boundary, boundary] }).assessment, {
    ...cut,
    targetPoints: [boundary, boundary],
  });
});

test('versions dispatch before shape and identity checks, including the embedded SHIP', () => {
  refused(() => read({ schemaVersion: 2 }, {}), 'unsupported_version');
  refused(() => read({ ...ship, schemaVersion: '1' }, { schemaVersion: 2 }));
  refused(() => read(ship, { ...hidden, schemaVersion: 0 }), 'unsupported_version');
  for (const side of ['agent', 'assessment'] as const) {
    const child = { ...paired.ship, [side]: { ...paired.ship[side], schemaVersion: 2 } };
    refused(() => read(define, { ...paired, ship: child }), 'unsupported_version');
  }
});

test('malformed JSON, unknown fields and mismatched task identities fail at the boundary', () => {
  refused(() => validateTask('{', '{}'));
  refused(() => read(null, hidden));
  refused(() => read(ship, { ...hidden, id: 'toy-other' }), 'identity_mismatch');
  refused(() => read(ship, cut), 'identity_mismatch');
  refused(() => read(ship, { ...hidden, unknown: 'unexpected' }));
  refused(() => read({ ...ship, initialState: '../toy' }, hidden));
  refused(() => read({ ...ship, input: ' ' }, hidden));
  refused(() => read({ ...ship, kind: 'OTHER' }, hidden));
});
