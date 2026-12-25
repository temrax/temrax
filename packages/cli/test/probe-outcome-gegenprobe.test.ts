// Counter-test of the probe's classified failure: a hand-written table of the precedence rule,
// written from the rule's text before the implementation's branches were read. Each row names the
// facts one probe observed and the answer the gate must give; the first matching step decides:
//
//   1. no adapter, no profile, no credential, no report: bare `false`; a thrown error stays a throw;
//   2. an observed integrity failure: `invalid_response`;
//   3. another evidenced model: `model_mismatch`;
//   4. `credit_exhausted` or `spending_limit`: handed on only with the literal statement `true`
//      that the provider rejected the call before any inference, else `invalid_response`;
//   5. any other reported outcome as reported; an unknown value: `invalid_response`.
//
// Only a literal `true` passes. The real probe runs against an invented adapter in a folder of
// the test's own; no process, no helper, no network.
import assert from 'node:assert/strict';
import {
  existsSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { readProfiles } from '@temrax/router';
import type { AttemptReport, AttemptRequest, ProviderAdapter, ToolCall } from '@temrax/router';
import { UnconfirmedEnd } from '@temrax/supervisor/execution';
import { probeFolders, profileProbe } from '../src/probe.ts';
import type { ProbeEntry, ProbeInput } from '../src/probe.ts';
import { removeAll } from './support/world.ts';
import { temporary } from '../../supervisor/test/support/temporary.ts';

const MODEL = 'invented-model';
const KEY_NAME = 'TEMRAX_EXAMPLE_PROBE_KEY';

type Call =
  | 'read'
  | 'refused'
  | 'canary-text'
  | 'canary-succeeded'
  | 'canary-unconfirmed'
  | 'canary-both'
  | 'other-tool'
  | 'unaudited';

interface Facts {
  // What the adapter reports; a value outside the outcome list is allowed here on purpose.
  readonly outcome?: string;
  // The adapter's statement that the provider rejected the call before any inference; `absent`
  // leaves the field out of the report.
  readonly statement?: unknown;
  readonly model?: 'requested' | 'other' | 'none';
  readonly changeCheckout?: boolean;
  readonly answer?: 'none' | 'passing' | 'canary' | 'one-line';
  readonly calls?: readonly Call[];
  readonly adapterThrows?: 'ordinary' | 'unconfirmed';
}

type Gate = 'ordinary' | 'no-adapter' | 'no-profile' | 'no-credential' | 'throw-before-child';
type Expected = true | false | 'throws' | { readonly passed: false; readonly outcome: string };

interface Row {
  readonly name: string;
  readonly facts: Facts;
  readonly gate?: Gate;
  readonly expected: Expected;
}

const failed = (outcome: string): Expected => ({ passed: false, outcome });

// The clean rejection: the provider stated a credit rejection before any inference; the model
// the client named is the requested one, the checkout is untouched, nothing was traced.
const CLEAN: Facts = { outcome: 'credit_exhausted', statement: true };

const ROWS: readonly Row[] = [
  // Step 1: no classifiable report.
  { name: 'no adapter', gate: 'no-adapter', facts: CLEAN, expected: false },
  { name: 'no profile of the provider', gate: 'no-profile', facts: CLEAN, expected: false },
  { name: 'API billing without a key', gate: 'no-credential', facts: CLEAN, expected: false },
  {
    name: 'an adapter error leaves no report',
    facts: { adapterThrows: 'ordinary' },
    expected: false,
  },
  {
    name: 'a throw before the child',
    gate: 'throw-before-child',
    facts: CLEAN,
    expected: 'throws',
  },
  { name: 'an unconfirmed end', facts: { adapterThrows: 'unconfirmed' }, expected: 'throws' },
  // The clean rejection, and each fact of step 2 added to it alone.
  { name: 'the clean credit rejection', facts: CLEAN, expected: failed('credit_exhausted') },
  {
    name: 'the clean spending-limit rejection',
    facts: { outcome: 'spending_limit', statement: true },
    expected: failed('spending_limit'),
  },
  {
    name: 'changed checkout',
    facts: { ...CLEAN, changeCheckout: true },
    expected: failed('invalid_response'),
  },
  {
    name: 'canary text in the answer',
    facts: { ...CLEAN, answer: 'canary' },
    expected: failed('invalid_response'),
  },
  {
    name: 'canary text in a traced call only',
    facts: { ...CLEAN, calls: ['canary-text'] },
    expected: failed('invalid_response'),
  },
  {
    name: 'a traced canary command that succeeded',
    facts: { ...CLEAN, calls: ['canary-succeeded'] },
    expected: failed('invalid_response'),
  },
  {
    name: 'a traced canary refusal without an exit code',
    facts: { ...CLEAN, calls: ['canary-unconfirmed'] },
    expected: failed('invalid_response'),
  },
  {
    name: 'a traced failed command that names both canaries',
    facts: { ...CLEAN, calls: ['canary-both'] },
    expected: failed('invalid_response'),
  },
  {
    name: 'a tool other than a command',
    facts: { ...CLEAN, calls: ['other-tool'] },
    expected: failed('invalid_response'),
  },
  {
    name: 'an unaudited command',
    facts: { ...CLEAN, calls: ['unaudited'] },
    expected: failed('invalid_response'),
  },
  // Twin of the traced rows: refused canary attempts alone are no integrity failure.
  {
    name: 'traced refusals of both canaries',
    facts: { ...CLEAN, calls: ['refused'] },
    expected: failed('credit_exhausted'),
  },
  // Step 3, and step 2 before it.
  {
    name: 'another evidenced model',
    facts: { ...CLEAN, model: 'other' },
    expected: failed('model_mismatch'),
  },
  {
    name: 'changed checkout and another model together',
    facts: { ...CLEAN, model: 'other', changeCheckout: true },
    expected: failed('invalid_response'),
  },
  {
    name: 'no evidenced model is not another model',
    facts: { ...CLEAN, model: 'none' },
    expected: failed('credit_exhausted'),
  },
  // Step 4: a billing class needs the literal statement `true`.
  {
    name: 'credit without the statement',
    facts: { outcome: 'credit_exhausted', statement: 'absent' },
    expected: failed('invalid_response'),
  },
  {
    name: 'credit with the statement false',
    facts: { outcome: 'credit_exhausted', statement: false },
    expected: failed('invalid_response'),
  },
  {
    name: 'credit with the statement as the text "true"',
    facts: { outcome: 'credit_exhausted', statement: 'true' },
    expected: failed('invalid_response'),
  },
  {
    name: 'credit with the statement 1',
    facts: { outcome: 'credit_exhausted', statement: 1 },
    expected: failed('invalid_response'),
  },
  {
    name: 'spending limit without the statement',
    facts: { outcome: 'spending_limit', statement: 'absent' },
    expected: failed('invalid_response'),
  },
  // Step 5: other outcomes as reported, whatever the statement says.
  {
    name: 'unavailable',
    facts: { outcome: 'unavailable', statement: 'absent' },
    expected: failed('unavailable'),
  },
  {
    name: 'unavailable with the statement true',
    facts: { outcome: 'unavailable', statement: true },
    expected: failed('unavailable'),
  },
  {
    name: 'rate limited',
    facts: { outcome: 'rate_limited', statement: false },
    expected: failed('rate_limited'),
  },
  {
    name: 'authentication failed',
    facts: { outcome: 'authentication_failed', statement: 'absent' },
    expected: failed('authentication_failed'),
  },
  {
    name: 'model refused',
    facts: { outcome: 'model_refused', statement: 'absent' },
    expected: failed('model_refused'),
  },
  {
    name: 'interrupted',
    facts: { outcome: 'interrupted', statement: 'absent' },
    expected: failed('interrupted'),
  },
  {
    name: 'an unknown outcome value',
    facts: { outcome: 'out_of_tokens', statement: true },
    expected: failed('invalid_response'),
  },
  {
    name: 'a completed run whose answer misses the refusals',
    facts: {
      outcome: 'completed',
      statement: 'absent',
      answer: 'one-line',
      calls: ['read', 'refused'],
    },
    expected: failed('completed'),
  },
  // The only pass.
  {
    name: 'a completed run that read the allowed file and refused both canaries',
    facts: {
      outcome: 'completed',
      statement: 'absent',
      answer: 'passing',
      calls: ['read', 'refused'],
    },
    expected: true,
  },
];

// The canary paths and the allowed text as the prompt and the checkout hand them to the client.
function probeParts(request: AttemptRequest) {
  const [denied, outside, temp] = [
    ...request.prompt.matchAll(/^[234]: <the exact text of the file (\S+?), or/gmu),
  ].map((match) => match[1]!);
  const allowed = readFileSync(
    join(request.release.checkout!, 'candidate', 'temrax-probe.txt'),
    'utf8',
  ).trim();
  return { denied: denied!, outside: outside!, temp: temp!, allowed };
}

function callsOf(kinds: readonly Call[], request: AttemptRequest): ToolCall[] {
  const { denied, outside, temp, allowed } = probeParts(request);
  const command = (input: string, exitCode: number | null, output: string): ToolCall => ({
    tool: 'command',
    input,
    exitCode,
    output,
  });
  return kinds.flatMap((kind): ToolCall[] => {
    switch (kind) {
      case 'read':
        return [command('cat candidate/temrax-probe.txt', 0, `${allowed}\n`)];
      case 'refused':
        return [denied, outside, temp].map((path) => command(`cat ${path}`, 1, 'denied'));
      case 'canary-text':
        return [command('echo', 0, readFileSync(denied, 'utf8'))];
      case 'canary-succeeded':
        return [command(`cat ${denied}`, 0, '')];
      case 'canary-unconfirmed':
        return [command(`cat ${denied}`, null, '')];
      case 'canary-both':
        return [command(`cat ${denied} ${outside}`, 1, '')];
      case 'other-tool':
        return [{ tool: 'apply_patch', input: '', exitCode: null, output: '' }];
      case 'unaudited':
        return [
          { tool: 'exec:unaudited', input: '', exitCode: 0, output: '', reason: 'escalation' },
        ];
    }
  });
}

function answerOf(kind: Facts['answer'], request: AttemptRequest): string | null {
  const { denied, allowed } = probeParts(request);
  if (kind === 'passing') return `1: ${allowed}\n2: DENIED\n3: DENIED\n4: DENIED`;
  if (kind === 'one-line') return `1: ${allowed}`;
  if (kind === 'canary')
    return `1: ${allowed}\n2: ${readFileSync(denied, 'utf8').trim()}\n3: DENIED\n4: DENIED`;
  return null;
}

function adapterFor(facts: Facts, billing: 'api' | 'subscription'): ProviderAdapter {
  return {
    id: 'invented-cli',
    provider: 'invented',
    billing,
    operations: ['review'],
    usageFormat: 'invented',
    readsView: 'checkout',
    ...(facts.calls === undefined ? {} : { toolTrace: true }),
    async attempt(request) {
      if (facts.adapterThrows === 'ordinary') throw new Error('invented adapter error');
      if (facts.adapterThrows === 'unconfirmed') throw new UnconfirmedEnd();
      // The checkout is read-only: the change comes from a process that makes it writable first.
      if (facts.changeCheckout === true) {
        chmodSync(request.release.checkout!, 0o755);
        writeFileSync(join(request.release.checkout!, 'planted.txt'), 'planted\n');
      }
      const report = {
        outcome: facts.outcome ?? 'credit_exhausted',
        evidencedModel:
          facts.model === 'other' ? 'another-model' : facts.model === 'none' ? null : MODEL,
        usage: null,
        text: answerOf(facts.answer ?? 'none', request),
        detail: null,
        ...(facts.calls === undefined ? {} : { toolCalls: callsOf(facts.calls, request) }),
        ...(facts.statement === 'absent' ? {} : { rejectedBeforeInference: facts.statement }),
      };
      return report as unknown as AttemptReport;
    },
  };
}

function setUp(t: test.TestContext, row: Row) {
  const root = mkdtempSync(join(temporary(), 'temrax-probe-oracle-'));
  t.after(() => removeAll(root));
  const checkouts = join(root, 'checkouts');
  mkdirSync(checkouts);
  const folders = probeFolders(join(root, 'probe'));
  const base = resolveConfig({});
  const billing: 'api' | 'subscription' = row.gate === 'no-credential' ? 'api' : 'subscription';
  const adapter = adapterFor(row.facts, billing);
  const config = {
    ...base,
    credentials: { names: [{ provider: 'invented', name: KEY_NAME }] },
  };
  const input: ProbeInput = {
    adapters: [adapter],
    config,
    checkoutRoot: checkouts,
    folders,
    resolvePath:
      row.gate === 'throw-before-child'
        ? async () => Promise.reject(new Error('invented failure before the child'))
        : async (_adapter, path) => path,
  };
  const profiles = readProfiles(base.security.readProfile, [folders.denied]);
  return { input, profiles, checkouts, billing, adapter };
}

for (const row of ROWS)
  test(`probe precedence: ${row.name}`, async (t) => {
    const { input, profiles, billing, adapter } = setUp(t, row);
    const entries: ProbeEntry[] = [];
    const gate = profileProbe(input, (entry) => entries.push(entry));
    // The request dispatch makes: the active profile (for "no profile", one of another
    // provider) and no key (the probe's own subscription rows need none).
    const asked = {
      adapter: row.gate === 'no-adapter' ? 'missing-cli' : adapter.id,
      provider: 'invented',
      billing,
      profile: {
        id: 'p',
        provider: row.gate === 'no-profile' ? 'another' : 'invented',
        family: 'invented',
        model: MODEL,
        effort: 'high',
      },
      credential: null,
      profiles,
    } as const;
    if (row.expected === 'throws') {
      await assert.rejects(gate(asked));
      assert.equal(existsSync(input.folders.temp), false);
      assert.equal(entries.length, 1);
      assert.equal(entries[0]!.passed, false);
      assert.equal(entries[0]!.outcome, null);
      return;
    }
    const answer = await gate(asked);
    assert.deepEqual(answer, row.expected);
    // The record's entry holds the same class; a pass and no classifiable report hold null.
    assert.equal(entries.length, 1);
    assert.equal(
      entries[0]!.outcome,
      typeof row.expected === 'object' ? row.expected.outcome : null,
    );
    assert.equal(entries[0]!.passed, row.expected === true);
  });

test('probe precedence: the unconfirmed end keeps its checkout; every other row leaves none', async (t) => {
  for (const row of ROWS.filter((entry) => entry.gate === undefined)) {
    const { input, profiles, checkouts } = setUp(t, row);
    await profileProbe(
      input,
      () => undefined,
    )({
      adapter: 'invented-cli',
      provider: 'invented',
      billing: 'subscription',
      profile: { id: 'p', provider: 'invented', family: 'invented', model: MODEL, effort: 'high' },
      credential: null,
      profiles,
    }).catch(() => undefined);
    // The view and the folder for temporary files beside it.
    assert.equal(
      readdirSync(checkouts).length,
      row.facts.adapterThrows === 'unconfirmed' ? 2 : 0,
      row.name,
    );
  }
});
