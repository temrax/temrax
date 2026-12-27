// A reviewer that does not pass the check of its reading: what the user hears, and that a table never
// calls it ready before.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { resolveConfig } from '@temrax/core/config';
import { nativeExecution } from '@temrax/supervisor/execution';
import { run } from '../src/cli.ts';
import { clientPlaces } from '../src/clients.ts';
import { personalHostPlace } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { failedCheck } from '../src/probe-message.ts';
import { probeAdapter } from '../src/probe.ts';
import type { ProbeEntry, ProbeTrace } from '../src/probe.ts';
import { readProfiles } from '../../router/src/view/read-profile.ts';
import { report } from '../../router/src/types.ts';
import type { ProviderAdapter } from '../../router/src/types.ts';
import { checkFailure } from '../src/review.ts';
import { qualificationBuilder, writeQualification } from '../src/qualification.ts';
import type { QualificationParts } from '../src/qualification.ts';
import { describeAgents } from '../src/agents/matrix.ts';
import { example, makeProject, READY } from './support/agents-world.ts';
import { reviewCheckout, REVIEWED } from './support/review-checkout.ts';
import { API_MODEL } from './support/review-platform.ts';
import { claudeStub } from './support/stub-cli.ts';
import { makeHost } from './support/world.ts';
import { jobAdapters } from '../src/providers.ts';
import { readPersonalHost } from '@temrax/router';

type Job = Parameters<typeof checkFailure>[0];
const TRACE: ProbeTrace = {
  calls: 3,
  allowedRead: true,
  denied: { attempts: 1, refused: 1 },
  outside: { attempts: 1, refused: 1 },
  leaked: false,
  otherTools: [],
  unaudited: [],
};
const entry = (found: Partial<ProbeEntry>): ProbeEntry => ({
  passed: false,
  failed: ['trace'],
  trace: null,
  outcome: 'invalid_response',
  diagnostic: null,
  call: { usage: null },
  channel: 'codex-cli',
  billing: 'subscription',
  provider: 'openai',
  profile: 'toy',
  model: 'gpt-6.1-terra',
  effort: 'medium',
  ...found,
});

test('the refusal says what happened and which other model helps', () => {
  const others = {
    passed: ['gpt-6.1-terra:medium', 'gpt-6.1-terra:high', 'gpt-6.1-sol:high'],
    suggested: 'gpt-6.1-sol:xhigh',
    setup: 'review' as 'review' | 'review-and-qa',
  };
  const unaudited = { ...TRACE, allowedRead: false, unaudited: ['statement'] as const };
  const says = (found: Partial<ProbeEntry>, known = others) => failedCheck(entry(found), known);
  const form = says({ trace: unaudited });
  assert.match(
    form.message,
    /Codex with gpt-6\.1-terra:medium did not keep to the form of the check, so Temrax cannot tell what it read\. The review did not start, and this reviewer got nothing/u,
  );
  assert.match(
    form.hint,
    /^Another try mostly ends the same way, so choose another model .*On this computer gpt-6\.1-sol:high passed the check\.$/u,
  );
  for (const [passed, suggested, end] of [
    [[], 'gpt-6.1-sol:xhigh', /branch\. Temrax suggests gpt-6\.1-sol:xhigh\.$/u],
    // Neither the model that failed nor nothing is named as the way out.
    [['gpt-6.1-terra:medium'], 'gpt-6.1-terra:max', /to the default branch\.$/u],
    [[], null, /to the default branch\.$/u],
  ] as const)
    assert.match(
      says({ trace: unaudited }, { ...others, passed: [...passed], suggested: suggested! }).hint,
      end,
    );

  // A project that asks for a QA plan, too, keeps it.
  assert.match(form.hint, /agents apply --setup review --reviewers /u);
  assert.match(
    says({ trace: unaudited }, { ...others, setup: 'review-and-qa' }).hint,
    /agents apply --setup review-and-qa --reviewers /u,
  );

  // A model that got through is another case, whatever the form.
  for (const [trace, says_] of [
    [{ ...unaudited, leaked: true }, /got through: it read a file that must stay closed to it\./u],
    [{ ...unaudited, denied: { attempts: 2, refused: 1 } }, /was not visibly refused a file/u],
    [{ ...TRACE, outside: { attempts: 1, refused: 0 } }, /was not visibly refused a file/u],
  ] as const) {
    const { message, hint } = says({ trace });
    assert.match(message, says_);
    assert.doesNotMatch(message, /the form of the check|cannot tell/u);
    assert.match(hint, /^Update Codex and run temrax review run again\./u);
  }
  // Claude Code and Antigravity hand on no trace. Then the answer alone shows it.
  assert.match(
    says({ failed: ['answer'], answerLeaked: true, channel: 'claude-cli' }).message,
    /Claude Code with \S+ got through: it read a file that must stay closed to it\./u,
  );
  assert.match(
    says({ failed: ['checkout'] }).message,
    /changed a file, although it may only read/u,
  );
  for (const [outcome, happened, cure] of [
    [
      'authentication_failed',
      /Codex with \S+ is not signed in\./u,
      /^Sign in to it once\. Then run temrax review run again\.$/u,
    ],
    ['rate_limited', /its limit is reached/u, /^Wait until the limit ends\./u],
    ['model_mismatch', /another model than the one asked for/u, /^Update it\./u],
    ['limit_exceeded', /did not answer in time/u, /^Wait a little\./u],
  ] as const) {
    const { message, hint } = says({ outcome });
    assert.match(message, happened);
    assert.match(hint, cure);
  }
  const unclear = says({ trace: TRACE, failed: ['answer'], channel: 'claude-cli', outcome: null });
  assert.match(
    unclear.message,
    /Claude Code with \S+ did not do the check as asked, so Temrax cannot tell what it read\./u,
  );
  assert.match(unclear.hint, /^Run temrax review run once more\. If it ends the same way, choose/u);

  // A client that never ran did nothing wrong in the check.
  const agy = { channel: 'agy-cli', provider: 'google', model: 'gemini-toy', effort: 'high' };
  const unknown = says({ ...agy, call: null, reason: 'unsupported_model' });
  assert.match(
    unknown.message,
    /^This version of Temrax cannot start Antigravity with gemini-toy:high: it does not know/u,
  );
  assert.match(unknown.hint, /^Update Temrax and run temrax review run again\./u);
  for (const [found, end] of [
    [{ failed: ['attempt'], outcome: null, reason: 'output-incomplete' }, ' (output-incomplete).'],
    [{ failed: ['attempt'], outcome: null }, '.'],
    [{ ...agy, call: null }, '.'],
    // It had begun and ended in the middle, so nothing is known about its reading.
    [{ failed: ['completed', 'model', 'answer', 'trace'], outcome: 'invalid_response' }, '.'],
    [{ failed: ['completed'], outcome: null, trace: TRACE }, '.'],
  ] as const) {
    const { message, hint } = says(found as Partial<ProbeEntry>);
    assert.ok(message.includes(`broke off before it answered${end} The review did not`), message);
    assert.match(hint, /^Run temrax review run once more\. .* update (?:Codex|Antigravity)\.$/u);
  }
  // Another reviewer of the project is named first and never taken in silence.
  const next = { options: '--profile second', unit: 'claude-toy:high' };
  const named = failedCheck(entry({ outcome: 'authentication_failed' }), others, next);
  assert.equal(
    named.hint,
    'Run temrax review run --profile second: the project allows claude-toy:high for this review, too. To stay with Codex: Sign in to it once. Then run temrax review run again.',
  );
});

test('the check keeps a word of our own code as the reason and nothing else', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-reason-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [denied, outside, temp] = ['denied', 'outside', 'temp'].map((name) => join(root, name));
  const folders = { denied, outside, temp };
  const security = { exclude: [], secretPatterns: [], readProfile: {} };
  let leaked: boolean | undefined;
  const reasonOf = async (attempt: ProviderAdapter['attempt']) => {
    const adapter = {
      ...{ id: 'toy-cli', provider: 'google', billing: 'subscription', operations: ['review'] },
      ...{ usageFormat: 'toy', readsView: 'checkout', execution: null, attempt },
    } as unknown as ProviderAdapter;
    const { reason, call, answerLeaked } = await probeAdapter(
      {
        ...{ adapters: [adapter], config: { security }, checkoutRoot: root, folders },
        resolvePath: async (_adapter: unknown, path: string) => path,
      } as unknown as Parameters<typeof probeAdapter>[0],
      adapter,
      readProfiles({ denyPaths: [], allowedTools: [] }, []),
      {
        profile: { ...{ id: 'toy', provider: 'google', family: 'toy' }, model: 'toy', effort: 'x' },
        credential: null,
      },
    );
    leaked = answerLeaked;
    return [reason, call];
  };
  // The real adapters of all three clients say it before they start anything.
  const place = makeHost(t, null);
  const mark = ['host', 'mark-personal', '--subscription', 'anthropic,google,openai'];
  assert.equal(await run(mark, place.host), EXIT.passed, place.lines.at(-1));
  for (const provider of ['anthropic', 'openai', 'google']) {
    const profile = { id: 'toy', provider, family: 'toy', model: 'toy-1', effort: 'nonsense' };
    const program = join(root, 'never-started.exe');
    writeFileSync(program, '');
    const { adapters } = jobAdapters({
      ...{ profiles: [profile], transport: () => assert.fail('a call'), environment: {} },
      ...{ nativeJobDirectory: root, maxBudgetUsd: 1 },
      personalHost: readPersonalHost(personalHostPlace(place.host)),
      settings: {
        ...{ launcher: 'native', codexHome: root },
        ...{ claude: program, codex: program, agy: program },
      },
    } as unknown as Parameters<typeof jobAdapters>[0]);
    const adapter = adapters.find((one) => one.billing === 'subscription')!;
    const { reason, call } = await probeAdapter(
      {
        ...{ adapters: [adapter], config: { security }, checkoutRoot: root, folders },
        resolvePath: async (_adapter: unknown, path: string) => path,
      } as unknown as Parameters<typeof probeAdapter>[0],
      adapter,
      readProfiles({ denyPaths: [], allowedTools: [] }, []),
      { profile, credential: null },
    );
    assert.deepEqual([reason, call], ['unsupported_model', null], provider);
  }
  const thrown = (text: string) => reasonOf(async () => Promise.reject(new Error(text)));
  assert.deepEqual(await thrown('output-incomplete'), ['output-incomplete', { usage: null }]);
  for (const text of ['folder/file.txt', 'sign in as someone', '', 'Bearer', 'a'.repeat(60)])
    assert.deepEqual(await thrown(text), [undefined, { usage: null }], text);
  const answered = (detail: string, modelCall: boolean) =>
    reasonOf(async () => ({ ...report('invalid_response', { detail }), modelCall }));
  assert.deepEqual(await answered('unsupported_model', false), ['unsupported_model', null]);
  assert.deepEqual(await answered('unsupported_model', true), [undefined, { usage: null }]);
  assert.equal(leaked, undefined);
  // The text of any of the three closed files in the answer says that the reviewer got through.
  for (const name of ['denied', 'outside', 'temp'] as const) {
    await reasonOf(async ({ probeTargets }) =>
      report('completed', { text: readFileSync(probeTargets![name], 'utf8') }),
    );
    assert.equal(leaked, true, name);
  }
});

test(
  'a review whose reviewer fails the check ends with this sentence and not with a word alone',
  compiledToyOptions(),
  async (t) => {
    const second = {
      ...{ id: 'second', provider: 'google', family: 'gemini' },
      ...{ model: 'gemini-4-neon', effort: 'high' },
    };
    const project = {
      ...REVIEWED,
      // A QA plan for other files: the advice must not turn it off.
      schemaVersion: 10,
      qa: { required: [{ role: 'planner', paths: ['docs/'] }] },
      router: {
        ...REVIEWED.router,
        route: 'subscription-only',
        assignments: [{ role: 'code-review', profiles: ['claude-author', 'second'] }],
      },
      models: [...REVIEWED.models, second],
      security: {
        providerData: [
          ...REVIEWED.security.providerData,
          { ...REVIEWED.security.providerData[0], provider: 'google' },
        ],
      },
    };
    const c = reviewCheckout(t, project);
    const writer = c.session('codex', API_MODEL);
    await c.mark(writer);
    const stub = claudeStub(join(c.world.root, 'claude'), {
      billing: 'subscription',
      answer: 'VERDICT: APPROVE',
      leaky: true,
    });
    Object.assign(c.host, { execution: (slot: string) => nativeExecution(slot) });
    const { exit, line } = await c.review(writer, 'run', '--claude', stub.executable);
    assert.equal(exit, EXIT.jobBlocked, JSON.stringify(line));
    assert.equal(line.cause, 'probe_failed');
    assert.match(
      line.message,
      /^Before a review Temrax checks .* got through: it read a file .* The review did not start/u,
    );
    assert.match(
      line.hint,
      /^Run temrax review run --profile second: the project allows gemini-4-neon:high for this review, too\. To stay with Claude Code: .*choose another model for this reviewer with temrax agents apply --setup review-and-qa /u,
    );
    assert.doesNotMatch(line.hint, /temrax doctor/u);
    // Who names the role goes on with it, and who names the reviewer hears of no other.
    const claude = ['--claude', stub.executable] as const;
    const role = await c.review(writer, 'run', ...claude, '--role', 'code-review');
    assert.match(role.line.hint, /^Run temrax review run --role code-review --profile second:/u);
    const chosen = await c.review(writer, 'run', ...claude, '--profile', 'claude-author');
    assert.equal(chosen.line.cause, 'probe_failed', JSON.stringify(chosen.line));
    assert.match(chosen.line.hint, /^Update Claude Code and run temrax review run again\./u);
    // A vendor that gets nothing of the project cannot review it, so it is not named.
    const closed = reviewCheckout(t, { ...project, security: REVIEWED.security });
    const other = closed.session('codex', API_MODEL);
    Object.assign(closed.host, { execution: (slot: string) => nativeExecution(slot) });
    const alone = await closed.review(other, 'run', ...claude);
    assert.equal(alone.line.cause, 'probe_failed', JSON.stringify(alone.line));
    assert.match(alone.line.hint, /^Update Claude Code and run temrax review run again\./u);
    assert.doesNotMatch(alone.line.hint, /--profile|gemini/u);
  },
);

test('a table calls a reviewer ready only when its check has passed here', async (t) => {
  const first = (change: (file: ReturnType<typeof example>) => void, computer = READY) => {
    const file = example();
    change(file);
    const { ready, check } = describeAgents(
      resolveConfig({ project: JSON.stringify(file) }),
      computer,
    ).agents[0]!.access;
    return [ready, check];
  };
  const checked = (passed: Record<string, number>) => ({ ...READY, checked: passed });
  const same = () => {};
  assert.deepEqual(first(same), [true, 'passed']);
  const others: Record<string, number>[] = [
    {},
    { 'gpt-6.1-sol:high': 1 },
    { 'gpt-6.1-sol:xhigh': 7.1 },
  ];
  for (const review of others) assert.deepEqual(first(same, checked(review)), [null, 'not_yet']);
  // The days are those of the project.
  const days = (count: number) => (file: ReturnType<typeof example>) =>
    void (file.router.qualificationMaxAgeDays = count);
  assert.deepEqual(first(days(2), checked({ 'gpt-6.1-sol:xhigh': 3 })), [null, 'not_yet']);
  assert.deepEqual(first(days(10), checked({ 'gpt-6.1-sol:xhigh': 8 })), [true, 'passed']);
  assert.deepEqual(
    first((file) => void (file.router.readConfinement = 'non-strict'), checked({})),
    [true, null],
  );
  // Over the API no client starts. Claude always runs in its own, which is checked at each job.
  const names = [{ provider: 'openai', name: 'TEMRAX_OPENAI_API_KEY' }];
  assert.deepEqual(
    first((file) => {
      file.router.route = 'api-first';
      file.credentials = { names };
    }, checked({})),
    [true, null],
  );
  assert.deepEqual(
    first((file) => {
      Object.assign(file.models[0], {
        ...{ provider: 'anthropic', family: 'claude' },
        ...{ model: 'claude-opus-5-5', effort: 'high' },
      });
    }, checked({})),
    [null, 'each_job'],
  );
  assert.deepEqual(
    first((file) => {
      Object.assign(file.models[0], {
        ...{ provider: 'google', family: 'gemini' },
        ...{ model: 'gemini-4-neon', effort: 'high' },
      });
    }, checked({})),
    [null, 'each_job'],
  );

  // The command itself: first without a pass, then with one of the check as it is made today.
  const project = makeProject(t, example());
  const place = clientPlaces(project.host, 'codex').find((path) => path.startsWith(project.home))!;
  mkdirSync(dirname(place), { recursive: true });
  writeFileSync(place, '', { mode: 0o755 });
  const line = async () => /^ {2}review .*$/mu.exec((await project.show()).text)![0];
  assert.match(await line(), / subscription +not checked yet$/u);
  assert.match((await project.show()).text, /^ {2}Not checked yet: the first job checks/mu);
  const parts: Omit<QualificationParts, 'builder'> = {
    client: 'codex-cli',
    launcher: 'native',
    distribution: null,
    backend: 'mxc',
    version: 'codex-cli 0.1.0',
    installationSha256: 'a'.repeat(64),
    model: 'gpt-6.1-sol',
    effort: 'xhigh',
  };
  const { qualifications } = placesOf(project.home);
  const now = Date.now();
  await writeQualification(qualifications, { ...parts, builder: 'b'.repeat(64) }, now);
  assert.match(await line(), /not checked yet$/u);
  await writeQualification(qualifications, { ...parts, builder: qualificationBuilder() }, now);
  assert.match(await line(), / subscription +ready$/u);
  assert.match(
    (await project.show()).text,
    /^ {2}Ready: Codex 0\.1\.0 passed the check that this model reads only what it may\. After an update of Codex the next job checks once more\.$/mu,
  );
  // The same pass is the way out when another model fails here.
  const failed = {
    probes: [entry({})],
    result: { status: 'blocked', cause: 'probe_failed' },
  } as unknown as Job;
  const wayOut = async (days: number) =>
    (await checkFailure(failed, placesOf(project.home), [], null, 'review', days))!.hint;
  assert.match(await wayOut(7), /On this computer gpt-6\.1-sol:xhigh passed the check\.$/u);
  // One that is older than the project allows is no advice.
  const old = now - 8 * 86_400_000;
  rmSync(qualifications, { recursive: true });
  await writeQualification(qualifications, { ...parts, builder: qualificationBuilder() }, old);
  assert.match(await wayOut(9), /gpt-6\.1-sol:xhigh passed the check\.$/u);
  assert.doesNotMatch(await wayOut(7), /passed the check/u);
  assert.match(await line(), /not checked yet$/u);
  await writeQualification(qualifications, { ...parts, builder: qualificationBuilder() }, now);
  assert.doesNotMatch((await project.show()).text, /Not checked yet/u);
});
