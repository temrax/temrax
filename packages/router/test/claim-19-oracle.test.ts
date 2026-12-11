// Independent oracle for the routing decisions of REQ-ROUTER-007 to 010 and 019. Every expected
// value below is derived by hand from the requirement text, not from the implementation. Where
// the requirements leave a choice open, the row lists every allowed path and says why.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { dispatch, ProviderRegistry, RouterRefusal } from '../src/index.ts';
import type {
  AttemptReport,
  AttemptRequest,
  Billing,
  DispatchContext,
  DispatchRequest,
  DispatchResult,
  ModelProfile,
  Operation,
  Outcome,
  ProviderAdapter,
  Route,
  RouterRefusalCode,
} from '../src/index.ts';
import {
  ANTHROPIC_KEY,
  ANTHROPIC_KEY_NAME,
  anthropicFallback,
  anthropicPrimary,
  config,
  keys,
  OPENAI_KEY,
  OPENAI_KEY_NAME,
  openaiFallback,
  openaiPrimary,
} from './support/fixtures.ts';
import { personalHost } from './support/personal-host.ts';
import { bound } from './support/view.ts';

type Provider = 'openai' | 'anthropic';
type Index = 0 | 1;
type Step = readonly [Index, Billing, Outcome];
type Hop = readonly [
  'billing' | 'model',
  Outcome,
  readonly [Index, Billing],
  readonly [Index, Billing],
];
// A scripted answer: an outcome, a completion that names another model, or a completion whose
// text and detail echo the key value it was given.
type Script = Outcome | 'wrong-model' | 'leak';
type Mark = 'save' | 'restore' | Billing;

interface Path {
  readonly route: Route;
  readonly status: 'finished' | 'stopped';
  readonly attempts: readonly Step[];
  readonly switches: readonly Hop[];
  readonly calls: readonly [api: number, subscription: number];
  // Only for `qa`: guard actions and calls in the order they happened.
  readonly timeline?: readonly Mark[];
}

interface Refused {
  readonly refusal: readonly RouterRefusalCode[];
  readonly names?: readonly string[];
}

interface Row {
  readonly name: string;
  readonly operation: Operation;
  readonly route: Route;
  readonly caller: Provider | null;
  readonly provider: Provider;
  readonly profiles: 0 | 1 | 2 | 3 | 'cross';
  readonly key: 'present' | 'absent' | 'fallback-absent';
  readonly guard?: 'failing' | 'missing';
  readonly api: readonly Script[];
  readonly sub: readonly Script[];
  readonly expect: readonly Path[] | Refused;
}

const A: Billing = 'api';
const S: Billing = 'subscription';
const AF: Route = 'api-first';
const SO: Route = 'subscription-only';
const SPARE_KEY_NAME = 'TEMRAX_EXAMPLE_SPARE_KEY';
const KEY_VALUES = [OPENAI_KEY, ANTHROPIC_KEY];
const OTHER_MODEL = 'example-other-model';

// The decision table. Abbreviations in names: AF api-first, SO subscription-only, 1p/2p number
// of profiles of the row's provider.
const ROWS: readonly Row[] = [
  // --- api-first, review, openai, one profile: every outcome on the first API attempt ---------
  // 007/019: OpenAI switches on credit exhaustion, spending limit and unavailability; every other
  // outcome stops (threat model: no switch on auth, rate limit, content or other errors).
  {
    name: 'AF review openai 1p: api completed',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['completed'],
    sub: [],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [[0, A, 'completed']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review openai 1p: api unavailable switches to the subscription',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['unavailable'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'unavailable'],
          [0, S, 'completed'],
        ],
        switches: [['billing', 'unavailable', [0, A], [0, S]]],
        calls: [1, 1],
      },
    ],
  },
  {
    name: 'AF review openai 1p: api credit_exhausted switches',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['credit_exhausted'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'credit_exhausted'],
          [0, S, 'completed'],
        ],
        switches: [['billing', 'credit_exhausted', [0, A], [0, S]]],
        calls: [1, 1],
      },
    ],
  },
  {
    name: 'AF review openai 1p: api spending_limit switches',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['spending_limit'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'spending_limit'],
          [0, S, 'completed'],
        ],
        switches: [['billing', 'spending_limit', [0, A], [0, S]]],
        calls: [1, 1],
      },
    ],
  },
  {
    name: 'AF review openai 1p: api model_refused stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['model_refused'],
    sub: [],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'model_refused']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review openai 1p: api limit_exceeded stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['limit_exceeded'],
    sub: [],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'limit_exceeded']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review openai 1p: api interrupted stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['interrupted'],
    sub: [],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'interrupted']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review openai 1p: api invalid_response stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['invalid_response'],
    sub: [],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'invalid_response']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review openai 1p: api authentication_failed stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['authentication_failed'],
    sub: [],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'authentication_failed']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review openai 1p: api rate_limited stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['rate_limited'],
    sub: [],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'rate_limited']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review openai 1p: api content_rejected stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['content_rejected'],
    sub: [],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'content_rejected']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review openai 1p: api model_mismatch stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['model_mismatch'],
    sub: [],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'model_mismatch']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  // A completion that names another model is not a completion: the evidenced model must equal the
  // requested one. `model_mismatch` is the only outcome of the list that fits; it is never a
  // provider's unavailability, so it neither switches nor falls back.
  {
    name: 'AF review openai 1p: api completed with another model is a mismatch and stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['wrong-model'],
    sub: [],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'model_mismatch']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },

  // --- api-first, review, openai, two profiles --------------------------------------------------
  // 009: a model fallback happens only for unavailability, so with a fallback profile every
  // non-switch outcome still stops after one attempt.
  {
    name: 'AF review openai 2p: api completed',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'present',
    api: ['completed'],
    sub: [],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [[0, A, 'completed']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  // Open: on API unavailability both a billing switch (007) and a model fallback (009) are allowed;
  // the requirements do not order them. Either first step is accepted.
  {
    name: 'AF review openai 2p: api unavailable switches billing or falls back to the model',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'present',
    api: ['unavailable', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'unavailable'],
          [0, S, 'completed'],
        ],
        switches: [['billing', 'unavailable', [0, A], [0, S]]],
        calls: [1, 1],
      },
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'unavailable'],
          [1, A, 'completed'],
        ],
        switches: [['model', 'unavailable', [0, A], [1, A]]],
        calls: [2, 0],
      },
    ],
  },
  {
    name: 'AF review openai 2p: api credit_exhausted switches billing, no model fallback',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'present',
    api: ['credit_exhausted', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'credit_exhausted'],
          [0, S, 'completed'],
        ],
        switches: [['billing', 'credit_exhausted', [0, A], [0, S]]],
        calls: [1, 1],
      },
    ],
  },
  {
    name: 'AF review openai 2p: api spending_limit switches billing, no model fallback',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'present',
    api: ['spending_limit', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'spending_limit'],
          [0, S, 'completed'],
        ],
        switches: [['billing', 'spending_limit', [0, A], [0, S]]],
        calls: [1, 1],
      },
    ],
  },
  {
    name: 'AF review openai 2p: api model_refused ends without fallback',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'present',
    api: ['model_refused', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'model_refused']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review openai 2p: api limit_exceeded stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'present',
    api: ['limit_exceeded', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'limit_exceeded']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review openai 2p: api interrupted stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'present',
    api: ['interrupted', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'interrupted']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review openai 2p: api invalid_response stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'present',
    api: ['invalid_response', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'invalid_response']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review openai 2p: api authentication_failed stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'present',
    api: ['authentication_failed', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'authentication_failed']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review openai 2p: api rate_limited stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'present',
    api: ['rate_limited', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'rate_limited']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review openai 2p: api content_rejected stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'present',
    api: ['content_rejected', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'content_rejected']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review openai 2p: api model_mismatch stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'present',
    api: ['model_mismatch', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'model_mismatch']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },

  // --- api-first, review, anthropic, one profile ------------------------------------------------
  // 019: Anthropic switches on credit exhaustion and unavailability only; a spending limit stops.
  {
    name: 'AF review anthropic 1p: api completed',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['completed'],
    sub: [],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [[0, A, 'completed']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review anthropic 1p: api unavailable switches',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['unavailable'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'unavailable'],
          [0, S, 'completed'],
        ],
        switches: [['billing', 'unavailable', [0, A], [0, S]]],
        calls: [1, 1],
      },
    ],
  },
  {
    name: 'AF review anthropic 1p: api credit_exhausted switches',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['credit_exhausted'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'credit_exhausted'],
          [0, S, 'completed'],
        ],
        switches: [['billing', 'credit_exhausted', [0, A], [0, S]]],
        calls: [1, 1],
      },
    ],
  },
  {
    name: 'AF review anthropic 1p: api spending_limit stops (no Anthropic switch reason)',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['spending_limit'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'spending_limit']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review anthropic 1p: api model_refused stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['model_refused'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'model_refused']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review anthropic 1p: api limit_exceeded stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['limit_exceeded'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'limit_exceeded']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review anthropic 1p: api interrupted stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['interrupted'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'interrupted']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review anthropic 1p: api invalid_response stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['invalid_response'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'invalid_response']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review anthropic 1p: api authentication_failed stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['authentication_failed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'authentication_failed']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review anthropic 1p: api rate_limited stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['rate_limited'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'rate_limited']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review anthropic 1p: api content_rejected stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['content_rejected'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'content_rejected']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review anthropic 1p: api model_mismatch stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['model_mismatch'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'model_mismatch']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },

  // --- api-first, review, anthropic, two profiles -----------------------------------------------
  {
    name: 'AF review anthropic 2p: api completed',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'present',
    api: ['completed'],
    sub: [],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [[0, A, 'completed']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  // Open, as for OpenAI: billing switch or model fallback first.
  {
    name: 'AF review anthropic 2p: api unavailable switches billing or falls back to the model',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'present',
    api: ['unavailable', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'unavailable'],
          [0, S, 'completed'],
        ],
        switches: [['billing', 'unavailable', [0, A], [0, S]]],
        calls: [1, 1],
      },
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'unavailable'],
          [1, A, 'completed'],
        ],
        switches: [['model', 'unavailable', [0, A], [1, A]]],
        calls: [2, 0],
      },
    ],
  },
  {
    name: 'AF review anthropic 2p: api credit_exhausted switches billing',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'present',
    api: ['credit_exhausted', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'credit_exhausted'],
          [0, S, 'completed'],
        ],
        switches: [['billing', 'credit_exhausted', [0, A], [0, S]]],
        calls: [1, 1],
      },
    ],
  },
  {
    name: 'AF review anthropic 2p: api spending_limit stops, no switch and no fallback',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'present',
    api: ['spending_limit', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'spending_limit']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review anthropic 2p: api model_refused ends without fallback',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'present',
    api: ['model_refused', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'model_refused']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review anthropic 2p: api limit_exceeded stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'present',
    api: ['limit_exceeded', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'limit_exceeded']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review anthropic 2p: api interrupted stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'present',
    api: ['interrupted', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'interrupted']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review anthropic 2p: api invalid_response stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'present',
    api: ['invalid_response', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'invalid_response']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review anthropic 2p: api authentication_failed stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'present',
    api: ['authentication_failed', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'authentication_failed']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review anthropic 2p: api rate_limited stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'present',
    api: ['rate_limited', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'rate_limited']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review anthropic 2p: api content_rejected stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'present',
    api: ['content_rejected', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'content_rejected']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review anthropic 2p: api model_mismatch stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'present',
    api: ['model_mismatch', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'model_mismatch']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },

  // --- subscription-only, review, openai, two profiles, no key: every outcome on the subscription
  // 007: never an API call, so no billing switch; 009: a model fallback only for unavailability.
  // No key exists at all: subscription-only must not need, and must not read, a key.
  {
    name: 'SO review openai 2p: sub completed',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'absent',
    api: ['completed'],
    sub: ['completed'],
    expect: [
      {
        route: SO,
        status: 'finished',
        attempts: [[0, S, 'completed']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review openai 2p: sub unavailable falls back to the next model',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'absent',
    api: ['completed'],
    sub: ['unavailable', 'completed'],
    expect: [
      {
        route: SO,
        status: 'finished',
        attempts: [
          [0, S, 'unavailable'],
          [1, S, 'completed'],
        ],
        switches: [['model', 'unavailable', [0, S], [1, S]]],
        calls: [0, 2],
      },
    ],
  },
  {
    name: 'SO review openai 2p: sub credit_exhausted stops, never the API',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'absent',
    api: ['completed'],
    sub: ['credit_exhausted', 'completed'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'credit_exhausted']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review openai 2p: sub spending_limit stops',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'absent',
    api: ['completed'],
    sub: ['spending_limit', 'completed'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'spending_limit']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review openai 2p: sub model_refused ends without fallback',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'absent',
    api: ['completed'],
    sub: ['model_refused', 'completed'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'model_refused']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review openai 2p: sub limit_exceeded stops',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'absent',
    api: ['completed'],
    sub: ['limit_exceeded', 'completed'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'limit_exceeded']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review openai 2p: sub interrupted stops',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'absent',
    api: ['completed'],
    sub: ['interrupted', 'completed'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'interrupted']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review openai 2p: sub invalid_response stops',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'absent',
    api: ['completed'],
    sub: ['invalid_response', 'completed'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'invalid_response']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review openai 2p: sub authentication_failed stops',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'absent',
    api: ['completed'],
    sub: ['authentication_failed', 'completed'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'authentication_failed']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review openai 2p: sub rate_limited stops',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'absent',
    api: ['completed'],
    sub: ['rate_limited', 'completed'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'rate_limited']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review openai 2p: sub content_rejected stops',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'absent',
    api: ['completed'],
    sub: ['content_rejected', 'completed'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'content_rejected']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review openai 2p: sub model_mismatch stops',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'absent',
    api: ['completed'],
    sub: ['model_mismatch', 'completed'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'model_mismatch']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review openai 1p: sub unavailable stops without a fallback profile',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'absent',
    api: ['completed'],
    sub: ['unavailable', 'completed'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'unavailable']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },

  // --- subscription-only, review, anthropic, one profile, key present (must still not be read) --
  {
    name: 'SO review anthropic 1p: sub completed',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['completed'],
    sub: ['completed'],
    expect: [
      {
        route: SO,
        status: 'finished',
        attempts: [[0, S, 'completed']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review anthropic 1p: sub unavailable stops',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['completed'],
    sub: ['unavailable'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'unavailable']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review anthropic 1p: sub credit_exhausted stops',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['completed'],
    sub: ['credit_exhausted'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'credit_exhausted']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review anthropic 1p: sub spending_limit stops',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['completed'],
    sub: ['spending_limit'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'spending_limit']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review anthropic 1p: sub model_refused stops',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['completed'],
    sub: ['model_refused'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'model_refused']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review anthropic 1p: sub limit_exceeded stops',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['completed'],
    sub: ['limit_exceeded'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'limit_exceeded']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review anthropic 1p: sub interrupted stops',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['completed'],
    sub: ['interrupted'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'interrupted']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review anthropic 1p: sub invalid_response stops',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['completed'],
    sub: ['invalid_response'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'invalid_response']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review anthropic 1p: sub authentication_failed stops',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['completed'],
    sub: ['authentication_failed'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'authentication_failed']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review anthropic 1p: sub rate_limited stops',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['completed'],
    sub: ['rate_limited'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'rate_limited']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review anthropic 1p: sub content_rejected stops',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['completed'],
    sub: ['content_rejected'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'content_rejected']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review anthropic 1p: sub model_mismatch stops',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['completed'],
    sub: ['model_mismatch'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'model_mismatch']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'SO review anthropic 2p: sub unavailable falls back to the next model',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'present',
    api: ['completed'],
    sub: ['unavailable', 'completed'],
    expect: [
      {
        route: SO,
        status: 'finished',
        attempts: [
          [0, S, 'unavailable'],
          [1, S, 'completed'],
        ],
        switches: [['model', 'unavailable', [0, S], [1, S]]],
        calls: [0, 2],
      },
    ],
  },

  // --- api-first, outcomes on the subscription after a billing switch ---------------------------
  {
    name: 'AF review openai 1p: credit switch, then sub unavailable stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['credit_exhausted', 'completed'],
    sub: ['unavailable', 'completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [
          [0, A, 'credit_exhausted'],
          [0, S, 'unavailable'],
        ],
        switches: [['billing', 'credit_exhausted', [0, A], [0, S]]],
        calls: [1, 1],
      },
    ],
  },
  // Open: after a billing switch and a subscription unavailability, the fallback profile may run on
  // the subscription or try its own API attempt; the requirements fix only that it is a model
  // fallback within the provider for unavailability.
  {
    name: 'AF review openai 2p: credit switch, then sub unavailable falls back to the model',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'present',
    api: ['credit_exhausted', 'completed'],
    sub: ['unavailable', 'completed'],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'credit_exhausted'],
          [0, S, 'unavailable'],
          [1, S, 'completed'],
        ],
        switches: [
          ['billing', 'credit_exhausted', [0, A], [0, S]],
          ['model', 'unavailable', [0, S], [1, S]],
        ],
        calls: [1, 2],
      },
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'credit_exhausted'],
          [0, S, 'unavailable'],
          [1, A, 'completed'],
        ],
        switches: [
          ['billing', 'credit_exhausted', [0, A], [0, S]],
          ['model', 'unavailable', [0, S], [1, A]],
        ],
        calls: [2, 1],
      },
    ],
  },
  {
    name: 'AF review anthropic 1p: unavailable switch, then sub credit_exhausted stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['unavailable', 'completed'],
    sub: ['credit_exhausted', 'completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [
          [0, A, 'unavailable'],
          [0, S, 'credit_exhausted'],
        ],
        switches: [['billing', 'unavailable', [0, A], [0, S]]],
        calls: [1, 1],
      },
    ],
  },
  {
    name: 'AF review anthropic 2p: credit switch, then sub model_refused stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'present',
    api: ['credit_exhausted', 'completed'],
    sub: ['model_refused', 'completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [
          [0, A, 'credit_exhausted'],
          [0, S, 'model_refused'],
        ],
        switches: [['billing', 'credit_exhausted', [0, A], [0, S]]],
        calls: [1, 1],
      },
    ],
  },
  {
    name: 'AF review openai 1p: spending switch, then sub rate_limited stops',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['spending_limit', 'completed'],
    sub: ['rate_limited', 'completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [
          [0, A, 'spending_limit'],
          [0, S, 'rate_limited'],
        ],
        switches: [['billing', 'spending_limit', [0, A], [0, S]]],
        calls: [1, 1],
      },
    ],
  },

  // --- missing keys (008) -----------------------------------------------------------------------
  // The stop is a refusal before any call; the message names the key and rules out the switch.
  {
    name: 'AF review openai 1p: missing key stops before any call',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'absent',
    api: ['completed'],
    sub: ['completed'],
    expect: { refusal: ['key_missing'], names: [OPENAI_KEY_NAME] },
  },
  {
    name: 'AF review anthropic 2p: missing key stops before any call',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'absent',
    api: ['unavailable', 'completed'],
    sub: ['completed'],
    expect: { refusal: ['key_missing'], names: [ANTHROPIC_KEY_NAME] },
  },
  // 008 says the stop comes "before any API or subscription call", so a key missing only for the
  // fallback profile must also stop before the primary runs.
  {
    name: 'AF review openai 2p: missing fallback key stops before any call',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'fallback-absent',
    api: ['unavailable', 'completed'],
    sub: ['completed'],
    expect: { refusal: ['key_missing'], names: [SPARE_KEY_NAME] },
  },
  {
    name: 'AF review anthropic 2p: missing fallback key stops before any call',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'fallback-absent',
    api: ['completed'],
    sub: ['completed'],
    expect: { refusal: ['key_missing'], names: [SPARE_KEY_NAME] },
  },
  {
    name: 'AF role openai 1p: missing key stops before any call',
    operation: 'role',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'absent',
    api: ['completed'],
    sub: [],
    expect: { refusal: ['key_missing'], names: [OPENAI_KEY_NAME] },
  },
  {
    name: 'AF qa anthropic 1p: missing key stops before any call and never restores',
    operation: 'qa',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'absent',
    api: ['completed'],
    sub: ['completed'],
    expect: { refusal: ['key_missing'], names: [ANTHROPIC_KEY_NAME] },
  },

  // --- caller provider (billing rule) -----------------------------------------------------------
  {
    name: 'AF review own-provider caller openai: subscription-only, no key needed',
    operation: 'review',
    route: AF,
    caller: 'openai',
    provider: 'openai',
    profiles: 1,
    key: 'absent',
    api: ['completed'],
    sub: ['completed'],
    expect: [
      {
        route: SO,
        status: 'finished',
        attempts: [[0, S, 'completed']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'AF review own-provider caller anthropic 2p: sub unavailable falls back on the sub',
    operation: 'review',
    route: AF,
    caller: 'anthropic',
    provider: 'anthropic',
    profiles: 2,
    key: 'present',
    api: ['completed'],
    sub: ['unavailable', 'completed'],
    expect: [
      {
        route: SO,
        status: 'finished',
        attempts: [
          [0, S, 'unavailable'],
          [1, S, 'completed'],
        ],
        switches: [['model', 'unavailable', [0, S], [1, S]]],
        calls: [0, 2],
      },
    ],
  },
  {
    name: 'AF review own-provider caller openai: sub credit_exhausted stops, never the API',
    operation: 'review',
    route: AF,
    caller: 'openai',
    provider: 'openai',
    profiles: 2,
    key: 'present',
    api: ['completed'],
    sub: ['credit_exhausted', 'completed'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'credit_exhausted']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },
  {
    name: 'AF review other-provider caller: configured api-first is kept',
    operation: 'review',
    route: AF,
    caller: 'anthropic',
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [[0, A, 'completed']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF review other-provider caller: credit switch within the reviewer provider',
    operation: 'review',
    route: AF,
    caller: 'openai',
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['credit_exhausted'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'credit_exhausted'],
          [0, S, 'completed'],
        ],
        switches: [['billing', 'credit_exhausted', [0, A], [0, S]]],
        calls: [1, 1],
      },
    ],
  },
  {
    name: 'SO review other-provider caller: configured subscription-only is kept',
    operation: 'review',
    route: SO,
    caller: 'anthropic',
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['completed'],
    sub: ['completed'],
    expect: [
      {
        route: SO,
        status: 'finished',
        attempts: [[0, S, 'completed']],
        switches: [],
        calls: [0, 1],
      },
    ],
  },

  // --- role: only through the OpenAI API, no switch (019) ---------------------------------------
  {
    name: 'AF role openai 1p: api completed',
    operation: 'role',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [[0, A, 'completed']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF role openai 1p: api credit_exhausted stops, no switch',
    operation: 'role',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['credit_exhausted'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'credit_exhausted']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF role openai 1p: api spending_limit stops, no switch',
    operation: 'role',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['spending_limit'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'spending_limit']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF role openai 1p: api unavailable stops, no switch',
    operation: 'role',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['unavailable'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'unavailable']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  // With no billing switch for role, unavailability can only lead to the model fallback (009).
  {
    name: 'AF role openai 2p: api unavailable falls back to the next model on the API',
    operation: 'role',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'present',
    api: ['unavailable', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'unavailable'],
          [1, A, 'completed'],
        ],
        switches: [['model', 'unavailable', [0, A], [1, A]]],
        calls: [2, 0],
      },
    ],
  },
  {
    name: 'AF role openai 2p: api credit_exhausted stops, no switch and no fallback',
    operation: 'role',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'present',
    api: ['credit_exhausted', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'credit_exhausted']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF role openai 2p: api model_refused ends without fallback',
    operation: 'role',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 2,
    key: 'present',
    api: ['model_refused', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'model_refused']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  // Open: the refusal code. Fixed: role needs the API and subscription-only never calls one, so
  // nothing may run.
  {
    name: 'SO role openai: refused before any call',
    operation: 'role',
    route: SO,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['completed'],
    sub: ['completed'],
    expect: { refusal: ['route_unsupported', 'invalid_request'] },
  },
  // Open: the refusal code. Fixed: role runs only through the OpenAI API.
  {
    name: 'AF role anthropic: refused before any call',
    operation: 'role',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['completed'],
    sub: ['completed'],
    expect: { refusal: ['route_unsupported', 'provider_mismatch', 'invalid_request'] },
  },

  // --- qa: writing job with save and restore (010) ----------------------------------------------
  {
    name: 'AF qa anthropic 1p: api completed after the initial save',
    operation: 'qa',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [[0, A, 'completed']],
        switches: [],
        calls: [1, 0],
        timeline: ['save', A],
      },
    ],
  },
  {
    name: 'AF qa anthropic 1p: api credit_exhausted restores before the switch',
    operation: 'qa',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['credit_exhausted'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'credit_exhausted'],
          [0, S, 'completed'],
        ],
        switches: [['billing', 'credit_exhausted', [0, A], [0, S]]],
        calls: [1, 1],
        timeline: ['save', A, 'restore', S],
      },
    ],
  },
  {
    name: 'AF qa anthropic 1p: api unavailable restores before the switch',
    operation: 'qa',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['unavailable'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'unavailable'],
          [0, S, 'completed'],
        ],
        switches: [['billing', 'unavailable', [0, A], [0, S]]],
        calls: [1, 1],
        timeline: ['save', A, 'restore', S],
      },
    ],
  },
  {
    name: 'AF qa anthropic 1p: api interrupted halts and leaves the partial state',
    operation: 'qa',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['interrupted'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'interrupted']],
        switches: [],
        calls: [1, 0],
        timeline: ['save', A],
      },
    ],
  },
  {
    name: 'AF qa anthropic 2p: api interrupted halts, no restore and no fallback',
    operation: 'qa',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'present',
    api: ['interrupted', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'interrupted']],
        switches: [],
        calls: [1, 0],
        timeline: ['save', A],
      },
    ],
  },
  {
    name: 'AF qa anthropic 2p: api model_refused stops without restore',
    operation: 'qa',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'present',
    api: ['model_refused', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'model_refused']],
        switches: [],
        calls: [1, 0],
        timeline: ['save', A],
      },
    ],
  },
  {
    name: 'AF qa anthropic 2p: api rate_limited stops without restore',
    operation: 'qa',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'present',
    api: ['rate_limited', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [[0, A, 'rate_limited']],
        switches: [],
        calls: [1, 0],
        timeline: ['save', A],
      },
    ],
  },
  // Open which step comes first (see the review rows); either way a restore precedes it.
  {
    name: 'AF qa anthropic 2p: api unavailable restores before the next step',
    operation: 'qa',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'present',
    api: ['unavailable', 'completed'],
    sub: ['completed'],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'unavailable'],
          [0, S, 'completed'],
        ],
        switches: [['billing', 'unavailable', [0, A], [0, S]]],
        calls: [1, 1],
        timeline: ['save', A, 'restore', S],
      },
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'unavailable'],
          [1, A, 'completed'],
        ],
        switches: [['model', 'unavailable', [0, A], [1, A]]],
        calls: [2, 0],
        timeline: ['save', A, 'restore', A],
      },
    ],
  },
  // Open the billing of the fallback profile (see the review row); a restore precedes each step.
  {
    name: 'AF qa anthropic 2p: credit switch, then sub unavailable, restore before each step',
    operation: 'qa',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'present',
    api: ['credit_exhausted', 'completed'],
    sub: ['unavailable', 'completed'],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'credit_exhausted'],
          [0, S, 'unavailable'],
          [1, S, 'completed'],
        ],
        switches: [
          ['billing', 'credit_exhausted', [0, A], [0, S]],
          ['model', 'unavailable', [0, S], [1, S]],
        ],
        calls: [1, 2],
        timeline: ['save', A, 'restore', S, 'restore', S],
      },
      {
        route: AF,
        status: 'finished',
        attempts: [
          [0, A, 'credit_exhausted'],
          [0, S, 'unavailable'],
          [1, A, 'completed'],
        ],
        switches: [
          ['billing', 'credit_exhausted', [0, A], [0, S]],
          ['model', 'unavailable', [0, S], [1, A]],
        ],
        calls: [2, 1],
        timeline: ['save', A, 'restore', S, 'restore', A],
      },
    ],
  },
  {
    name: 'AF qa anthropic 1p: credit switch, then sub interrupted halts without restore',
    operation: 'qa',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['credit_exhausted'],
    sub: ['interrupted'],
    expect: [
      {
        route: AF,
        status: 'stopped',
        attempts: [
          [0, A, 'credit_exhausted'],
          [0, S, 'interrupted'],
        ],
        switches: [['billing', 'credit_exhausted', [0, A], [0, S]]],
        calls: [1, 1],
        timeline: ['save', A, 'restore', S],
      },
    ],
  },
  {
    name: 'SO qa anthropic 1p: sub completed after the initial save',
    operation: 'qa',
    route: SO,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'absent',
    api: ['completed'],
    sub: ['completed'],
    expect: [
      {
        route: SO,
        status: 'finished',
        attempts: [[0, S, 'completed']],
        switches: [],
        calls: [0, 1],
        timeline: ['save', S],
      },
    ],
  },
  {
    name: 'SO qa anthropic 2p: sub unavailable restores before the model fallback',
    operation: 'qa',
    route: SO,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'absent',
    api: ['completed'],
    sub: ['unavailable', 'completed'],
    expect: [
      {
        route: SO,
        status: 'finished',
        attempts: [
          [0, S, 'unavailable'],
          [1, S, 'completed'],
        ],
        switches: [['model', 'unavailable', [0, S], [1, S]]],
        calls: [0, 2],
        timeline: ['save', S, 'restore', S],
      },
    ],
  },
  {
    name: 'SO qa anthropic 2p: sub interrupted halts, no restore and no fallback',
    operation: 'qa',
    route: SO,
    caller: null,
    provider: 'anthropic',
    profiles: 2,
    key: 'absent',
    api: ['completed'],
    sub: ['interrupted', 'completed'],
    expect: [
      {
        route: SO,
        status: 'stopped',
        attempts: [[0, S, 'interrupted']],
        switches: [],
        calls: [0, 1],
        timeline: ['save', S],
      },
    ],
  },
  // Open: the refusal code. Fixed: no OpenAI adapter serves qa, and a fallback to another provider
  // is never automatic, so nothing may run.
  {
    name: 'AF qa openai: refused before any call',
    operation: 'qa',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['completed'],
    sub: ['completed'],
    expect: { refusal: ['route_unsupported', 'provider_mismatch', 'invalid_request'] },
  },
  // 010: the initial state is saved before starting; a failed save must not start the job.
  {
    name: 'AF qa anthropic: failing initial save refuses before any call',
    operation: 'qa',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    guard: 'failing',
    api: ['completed'],
    sub: ['completed'],
    expect: { refusal: ['save_failed'] },
  },
  // Open: the refusal code. Fixed: without a guard the initial state cannot be saved, so the
  // writing job must not start.
  {
    name: 'AF qa anthropic: no guard refuses before any call',
    operation: 'qa',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    guard: 'missing',
    api: ['completed'],
    sub: ['completed'],
    expect: { refusal: ['invalid_request', 'save_failed'] },
  },

  // --- crossing fallback and profile count ------------------------------------------------------
  {
    name: 'AF review openai primary with anthropic fallback: refused before any call',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 'cross',
    key: 'present',
    api: ['unavailable', 'completed'],
    sub: ['unavailable', 'completed'],
    expect: { refusal: ['fallback_provider'] },
  },
  {
    name: 'SO review anthropic primary with openai fallback: refused before any call',
    operation: 'review',
    route: SO,
    caller: null,
    provider: 'anthropic',
    profiles: 'cross',
    key: 'present',
    api: ['completed'],
    sub: ['unavailable', 'completed'],
    expect: { refusal: ['fallback_provider'] },
  },
  {
    name: 'AF review openai with three profiles: refused',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 3,
    key: 'present',
    api: ['completed'],
    sub: ['completed'],
    expect: { refusal: ['invalid_request'] },
  },
  {
    name: 'AF review with no profile: refused',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 0,
    key: 'present',
    api: ['completed'],
    sub: ['completed'],
    expect: { refusal: ['invalid_request'] },
  },

  // --- key values never leave the transport -----------------------------------------------------
  {
    name: 'AF review openai 1p: a provider echoing the key does not leak it into the result',
    operation: 'review',
    route: AF,
    caller: null,
    provider: 'openai',
    profiles: 1,
    key: 'present',
    api: ['leak'],
    sub: [],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [[0, A, 'completed']],
        switches: [],
        calls: [1, 0],
      },
    ],
  },
  {
    name: 'AF qa anthropic 1p: a provider echoing the key does not leak it into the result',
    operation: 'qa',
    route: AF,
    caller: null,
    provider: 'anthropic',
    profiles: 1,
    key: 'present',
    api: ['leak'],
    sub: [],
    expect: [
      {
        route: AF,
        status: 'finished',
        attempts: [[0, A, 'completed']],
        switches: [],
        calls: [1, 0],
        timeline: ['save', A],
      },
    ],
  },
];

interface Call {
  readonly provider: string;
  readonly billing: Billing;
  readonly operation: Operation;
  readonly model: string;
  readonly effort: string;
  readonly credential: string | null;
}

function profilesFor(row: Row): ModelProfile[] {
  const [primary, fallback] =
    row.provider === 'openai'
      ? [openaiPrimary, openaiFallback]
      : [anthropicPrimary, anthropicFallback];
  const second =
    row.key === 'fallback-absent' ? { ...fallback, credentialName: SPARE_KEY_NAME } : fallback;
  switch (row.profiles) {
    case 0:
      return [];
    case 1:
      return [primary];
    case 2:
      return [primary, second];
    case 3:
      return [primary, fallback, { ...fallback, id: `${fallback.id}-extra` }];
    case 'cross':
      return [primary, row.provider === 'openai' ? anthropicFallback : openaiFallback];
  }
}

function answer(script: Script, request: AttemptRequest): AttemptReport {
  const usage = { input_tokens: 10, output_tokens: 5 };
  if (script === 'completed')
    return { outcome: 'completed', evidencedModel: request.model, usage, text: 'ok', detail: null };
  if (script === 'wrong-model')
    return { outcome: 'completed', evidencedModel: OTHER_MODEL, usage, text: 'ok', detail: null };
  if (script === 'leak') {
    const value = request.credential?.reveal() ?? 'no key';
    return {
      outcome: 'completed',
      evidencedModel: request.model,
      usage,
      text: `echo ${value}`,
      detail: `sent ${value}`,
    };
  }
  return { outcome: script, evidencedModel: null, usage: null, text: null, detail: script };
}

function world(row: Row) {
  const timeline: Mark[] = [];
  const calls: Call[] = [];
  const overflow: string[] = [];
  const reads: string[] = [];
  const scripts = new Map<string, Script[]>([
    [`${row.provider}-api`, [...row.api]],
    [`${row.provider}-subscription`, [...row.sub]],
  ]);
  const adapter = (
    provider: Provider,
    billing: Billing,
    operations: readonly Operation[],
    switchReasons?: ProviderAdapter['switchReasons'],
  ): ProviderAdapter => {
    const id = `${provider}-${billing}`;
    return {
      id,
      provider,
      billing,
      operations,
      execution: {
        read: true,
        write: true,
        workLocation: { kind: 'native', path: 'fixture-workspace' },
        providerSession: 'custom',
        confirmedEnd: true,
      },
      usageFormat: provider,
      readsView: 'functions',
      ...(switchReasons === undefined ? {} : { switchReasons }),
      async attempt(request) {
        const credential = request.credential;
        calls.push({
          provider,
          billing,
          operation: request.operation,
          model: request.model,
          effort: request.effort,
          credential: credential === null ? null : credential.reveal(),
        });
        timeline.push(billing);
        const next = scripts.get(id)?.shift();
        if (next === undefined) {
          overflow.push(id);
          return answer('invalid_response', request);
        }
        return answer(next, request);
      },
    };
  };
  const registry = new ProviderRegistry([
    adapter('openai', A, ['review', 'role'], {
      review: ['credit_exhausted', 'spending_limit', 'unavailable'],
      role: [],
    }),
    adapter('openai', S, ['review']),
    adapter('anthropic', A, ['review', 'qa'], {
      review: ['credit_exhausted', 'unavailable'],
      qa: ['credit_exhausted', 'unavailable'],
    }),
    adapter('anthropic', S, ['review', 'qa']),
  ]);
  const values: Readonly<Record<string, string>> = row.key === 'absent' ? {} : keys;
  const credentials = {
    read(name: string) {
      reads.push(name);
      return Object.hasOwn(values, name) ? values[name] : undefined;
    },
  };
  const guard =
    row.guard === 'failing'
      ? {
          save() {
            timeline.push('save');
            throw new Error('the workspace could not be saved');
          },
          restore() {
            timeline.push('restore');
          },
        }
      : {
          save() {
            timeline.push('save');
          },
          restore() {
            timeline.push('restore');
          },
        };
  // A host marked for both providers: the rows judge the routes, not the allowance.
  const context: DispatchContext = { registry, credentials, config, personalHost: personalHost() };
  return { timeline, calls, overflow, reads, context, guard };
}

function idOf(value: unknown): unknown {
  return typeof value === 'object' && value !== null && 'id' in value ? value.id : value;
}

function keyFor(profile: ModelProfile): string | undefined {
  if (profile.credentialName !== undefined) return undefined;
  return profile.provider === 'openai' ? OPENAI_KEY : ANTHROPIC_KEY;
}

function assertNoKeyValue(text: string, where: string): void {
  for (const value of KEY_VALUES)
    assert.ok(!text.includes(value), `a key value appears in the ${where}`);
}

for (const row of ROWS) {
  test(row.name, async () => {
    const profiles = profilesFor(row);
    const { timeline, calls, overflow, reads, context, guard } = world(row);
    const request: DispatchRequest = {
      operation: row.operation,
      configuredRoute: row.route,
      callerProvider: row.caller,
      profiles,
      bound: bound(row.operation),
      ...(row.operation === 'qa' && row.guard !== 'missing' ? { guard } : {}),
    };
    let result: DispatchResult | undefined;
    let error: unknown;
    try {
      result = await dispatch(request, context);
    } catch (caught) {
      error = caught;
    }

    // Common to every row: no call beyond a script, never another provider, a key only under API
    // billing and only the profile's own key, and never a key value in a result or an error.
    assert.deepEqual(overflow, [], 'an adapter was called more often than its script allows');
    for (const call of calls) {
      assert.equal(call.provider, row.provider, 'a call went to another provider');
      assert.equal(call.operation, row.operation);
      const owner = profiles.find((entry) => entry.model === call.model);
      assert.ok(owner, `a call asked for an unknown model ${call.model}`);
      assert.equal(call.effort, owner.effort);
      if (call.billing === S) assert.equal(call.credential, null, 'a key went to a subscription');
      else assert.equal(call.credential, keyFor(owner), 'the API call got the wrong key');
    }
    if (result !== undefined) assertNoKeyValue(JSON.stringify(result), 'result');
    if (error instanceof Error) assertNoKeyValue(`${error.message}\n${error.stack}`, 'error');

    if (!Array.isArray(row.expect)) {
      const refused = row.expect as Refused;
      assert.ok(
        error instanceof RouterRefusal,
        `expected a refusal, got ${String(error ?? 'a result')}`,
      );
      assert.ok(
        refused.refusal.includes(error.code),
        `refusal code ${error.code} is not one of ${refused.refusal.join(', ')}`,
      );
      assert.deepEqual(calls, [], 'a call happened before the refusal');
      assert.ok(!timeline.includes('restore'), 'a restore happened on a refusal');
      for (const name of refused.names ?? [])
        assert.ok(error.message.includes(name), error.message);
      // 008: the message rules out the switch to the subscription.
      if (error.code === 'key_missing') assert.match(error.message, /subscription/iu);
      return;
    }

    if (error !== undefined) throw error;
    assert.ok(result);
    const paths = row.expect as readonly Path[];
    const indexOf = (value: unknown) => profiles.findIndex((entry) => entry.id === idOf(value));
    for (const attempt of result.attempts) {
      const owner = profiles[indexOf(attempt.profile)];
      assert.ok(owner, 'an attempt names an unknown profile');
      assert.equal(attempt.model, owner.model);
      assert.equal(attempt.effort, owner.effort);
    }
    // The attempt records describe the calls that really happened, in order.
    assert.deepEqual(
      result.attempts.map((attempt) => [indexOf(attempt.profile), attempt.billing]),
      calls.map((call) => [
        profiles.findIndex((entry) => entry.model === call.model),
        call.billing,
      ]),
    );
    const qa = row.operation === 'qa';
    const observed = {
      route: result.route,
      status: result.status,
      attempts: result.attempts.map((attempt) => [
        indexOf(attempt.profile),
        attempt.billing,
        attempt.outcome,
      ]),
      switches: result.switches.map((hop) => [
        hop.kind,
        hop.reason,
        [indexOf(hop.from.profile), hop.from.billing],
        [indexOf(hop.to.profile), hop.to.billing],
      ]),
      calls: [
        calls.filter((call) => call.billing === A).length,
        calls.filter((call) => call.billing === S).length,
      ],
      ...(qa ? { timeline } : {}),
    };
    const allowed = paths.map((path) => {
      if (qa) assert.ok(path.timeline, 'a qa row must give the timeline');
      return {
        route: path.route,
        status: path.status,
        attempts: path.attempts,
        switches: path.switches,
        calls: path.calls,
        ...(qa ? { timeline: path.timeline } : {}),
      };
    });
    if (!allowed.some((path) => isDeepStrictEqual(observed, path)))
      assert.deepEqual(observed, allowed[0], `matches none of ${allowed.length} allowed paths`);
    // 007: subscription-only never calls an API and so never needs, or reads, a key.
    if (result.route === SO) assert.deepEqual(reads, [], 'a key was read under subscription-only');
  });
}
