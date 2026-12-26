// The `qa` writing job with the real file guard over a temporary workspace: the restricted-writer
// rule of `@temrax/core` before dispatch, and claim 19 "interrupted writing job" (initial state
// saved before the start, restored before each fallback and billing switch, partial state left on
// a halt).
import '../../supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import { plantLink } from '../../core/test/support/link-target.ts';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  readdirSync,
  statSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  checkQaTargets,
  fileWorkspaceGuard,
  runJob,
  ProviderRegistry,
  buildView,
  bindRequest,
} from '../src/index.ts';
import type { Result } from '@temrax/schema';
import type { QaWrite } from '../src/index.ts';
import {
  anthropicFallback,
  anthropicPrimary,
  answer,
  context,
  ended,
  job,
  scripted,
  USAGE,
} from './support/jobs.ts';
import { memoryObjects } from './support/objects.ts';
import { security } from './support/view.ts';
import type { Script, Step } from './support/jobs.ts';
import { temporary } from '../../supervisor/test/support/temporary.ts';

const ORIGINAL = '# Test plan\n\nInvented original.\n';

function workspace(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(temporary(), 'temrax-qa-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plans = join(root, 'plans');
  const outside = join(root, 'outside');
  const git = join(root, '.git');
  for (const directory of [plans, outside, git]) mkdirSync(directory);
  const target = join(plans, 'contract.qa.md');
  writeFileSync(target, ORIGINAL);
  const write = (targets: string[] = [target]): QaWrite => ({
    targets,
    policy: { writeDirectories: [plans], keyFiles: [], gitMetadata: [git] },
    stateDirectory: join(root, 'state'),
  });
  return { root, plans, outside, git, target, write };
}

const read = (file: string) => readFileSync(file, 'utf8');
const cause = (result: Result) => (result.status === 'blocked' ? result.cause : null);

async function qa(write: QaWrite, script: Script, fields: Partial<Parameters<typeof job>[0]> = {}) {
  const { registry, calls } = scripted(script);
  const outcome = await runJob(
    job({
      operation: 'qa',
      configuredRoute: 'subscription-only',
      profiles: [anthropicPrimary],
      qa: write,
      ...fields,
    }),
    context(registry),
  );
  return { ...outcome, calls };
}

// A step that writes the target first, as the QA engineer would.
const writes =
  (target: string, text: string, then: Step): Step =>
  (request) => {
    writeFileSync(target, text);
    return then(request);
  };

test('a permitted QA write runs, keeps the written plan and saved the initial state first', async (t) => {
  const space = workspace(t);
  const { result, workspace: kept } = await qa(space.write(), {
    anthropicSubscription: [
      (request) => {
        // The initial state is on disk before the first attempt starts.
        const manifest = JSON.parse(read(join(space.root, 'state', 'before', 'manifest.json')));
        assert.equal(manifest.files[0].path, space.target);
        assert.equal(read(join(space.root, 'state', 'before', '0')), ORIGINAL);
        writeFileSync(space.target, '# Test plan\n\nWritten.\n');
        return answer('finished\nThe plan is written.')(request);
      },
    ],
  });
  assert.equal(result.status, 'finished');
  assert.ok('reportState' in result && result.reportState === 'finished');
  assert.equal(kept, 'kept');
  assert.equal(read(space.target), '# Test plan\n\nWritten.\n');
});

test('a QA write outside the allowed Markdown directories is refused before any call', async (t) => {
  const space = workspace(t);
  const outsideFile = join(space.outside, 'notes.md');
  writeFileSync(outsideFile, 'outside');
  const keyLike = join(space.plans, '.env.md');
  const notMarkdown = join(space.plans, 'contract.txt');
  const inGit = join(space.git, 'notes.md');
  const hardLinked = join(space.plans, 'linked.md');
  const linkedOutside = join(space.outside, 'linked-source.md');
  writeFileSync(linkedOutside, 'outside');
  linkSync(linkedOutside, hardLinked);
  const refusals: [string, string][] = [
    [outsideFile, 'write_refused_outside_write_directories'],
    [keyLike, 'write_refused_key_file'],
    [notMarkdown, 'write_refused_not_markdown'],
    [inGit, 'write_refused_git_metadata'],
    [hardLinked, 'write_refused_multiple_links'],
  ];
  for (const [target, expected] of refusals) {
    const { result, calls, workspace: state } = await qa(space.write([space.target, target]), {});
    assert.equal(cause(result), expected, target);
    assert.deepEqual(result.attempts, []);
    assert.deepEqual(calls, []);
    assert.equal(state, 'unchanged');
    assert.ok(!existsSync(join(space.root, 'state')), 'nothing saved before a refusal');
  }
  assert.equal(read(outsideFile), 'outside');
  assert.deepEqual(await checkQaTargets(space.write([])), {
    target: '',
    reason: 'invalid_request',
  });
  assert.equal(
    await checkQaTargets(space.write([space.target, join(space.plans, 'new.md')])),
    null,
  );
});

test('unguarded QA releases only reads and invalidates a write to the disposable checkout', async (t) => {
  const space = workspace(t);
  const snapshot = () =>
    readdirSync(space.root, { recursive: true, encoding: 'utf8' })
      .filter((name) => statSync(join(space.root, name)).isFile())
      .map((name) => [name, readFileSync(join(space.root, name))]);
  const before = snapshot();
  const root = mkdtempSync(join(temporary(), 'temrax-read-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let wrote = false;
  const { registry: clients } = scripted({
    anthropicSubscription: [
      answer('finished'),
      (request) => {
        const { functions, checkout } = request.release;
        for (const { name } of functions.definitions)
          functions.call(
            name,
            JSON.stringify({ path: space.target, side: 'base', text: 'changed' }),
          );
        if (checkout && !checkout.startsWith(space.root)) {
          chmodSync(checkout, 0o755);
          writeFileSync(join(checkout, 'plan.md'), 'changed');
          wrote = true;
        }
        return answer('finished')(request);
      },
    ],
  });
  const adapter = clients.find('anthropic', 'subscription', 'qa')!;
  const readers = new ProviderRegistry([{ ...adapter, readsView: 'checkout' }]);
  const objects = memoryObjects();
  const base = objects.commit({ 'plans/contract.qa.md': ORIGINAL });
  const view = await buildView({ objects, base, candidate: base, security, baseOnly: true });
  const prompt = 'Plan checks for this order.';
  const bound = bindRequest(view, { operation: 'qa', prompt });
  const run = () =>
    runJob(
      job({
        operation: 'qa',
        configuredRoute: 'subscription-only',
        profiles: [anthropicPrimary],
        prompt,
        bound,
        binding: { ...bound.binding, diffSha256: '0'.repeat(64), attachments: [], omissions: [] },
      }),
      context(readers, { cli: { checkoutRoot: root, probe: async () => true } }),
    );
  const { result } = await run();
  assert.equal(result.attempts.length, 1);
  assert.equal(result.status, 'finished');
  assert.ok('reportState' in result && result.reportState === 'finished');
  assert.deepEqual(snapshot(), before);
  assert.ok(!existsSync(join(space.root, 'state')));
  assert.notEqual((await run()).result.status, 'finished');
  assert.ok(wrote);
  assert.deepEqual(snapshot(), before);
  assert.ok(!existsSync(join(space.root, 'state')));
  const { registry } = scripted({});
  const review = await runJob(job({ operation: 'review', qa: space.write() }), context(registry));
  assert.equal(cause(review.result), 'invalid_request');
});

test('claim 19: the workspace is restored before a model fallback and before a billing switch', async (t) => {
  const space = workspace(t);
  const seen: string[] = [];
  const fallback = await qa(
    space.write(),
    {
      anthropicSubscription: [
        writes(space.target, 'half written by the first model', ended('unavailable')),
        (request) => {
          seen.push(read(space.target));
          return writes(space.target, 'finished plan', answer('finished'))(request);
        },
      ],
    },
    { profiles: [anthropicPrimary, anthropicFallback] },
  );
  assert.deepEqual(seen, [ORIGINAL]);
  assert.equal(fallback.result.status, 'finished');
  assert.deepEqual(
    fallback.result.attempts.map((attempt) => attempt.outcome),
    ['unavailable', 'completed'],
  );
  assert.equal(read(space.target), 'finished plan');

  const switched = workspace(t);
  const before: string[] = [];
  const billing = await qa(
    switched.write(),
    {
      anthropicApi: [writes(switched.target, 'half written on the API', ended('credit_exhausted'))],
      anthropicSubscription: [
        (request) => {
          before.push(read(switched.target));
          return answer('owner_needed\nThe contract leaves a question open.')(request);
        },
      ],
    },
    { configuredRoute: 'api-first' },
  );
  assert.deepEqual(before, [ORIGINAL]);
  assert.equal(billing.result.status, 'finished');
  assert.ok('reportState' in billing.result && billing.result.reportState === 'owner_needed');
});

test('claim 19: a halt leaves the partial state in place and copies it beside the saved start', async (t) => {
  for (const halt of ['interrupted', 'limit_exceeded'] as const) {
    const space = workspace(t);
    const { result, workspace: state } = await qa(space.write(), {
      anthropicSubscription: [writes(space.target, `partial before ${halt}`, ended(halt))],
    });
    assert.equal(cause(result), halt);
    assert.equal(state, 'partial');
    assert.equal(read(space.target), `partial before ${halt}`);
    assert.equal(read(join(space.root, 'state', 'halt', '0')), `partial before ${halt}`);
    assert.equal(read(join(space.root, 'state', 'before', '0')), ORIGINAL);
  }
  // The caller's stop between attempts: no restore, no further attempt.
  const space = workspace(t);
  const stop = new AbortController();
  const {
    result,
    calls,
    workspace: state,
  } = await qa(
    space.write(),
    {
      anthropicSubscription: [
        (request) => {
          writeFileSync(space.target, 'partial before the stop');
          stop.abort();
          return ended('unavailable')(request);
        },
      ],
    },
    { profiles: [anthropicPrimary, anthropicFallback], signal: stop.signal },
  );
  assert.equal(cause(result), 'aborted');
  assert.equal(calls.length, 1);
  assert.equal(state, 'partial');
  assert.equal(read(space.target), 'partial before the stop');
});

test('claim 19: any other failed end restores the initial state; a new file is removed again', async (t) => {
  for (const [name, step] of [
    ['model refusal', ended('model_refused')],
    ['report without a state', answer('The plan is written.')],
    ['authentication failure', ended('authentication_failed')],
  ] as const) {
    const space = workspace(t);
    const created = join(space.plans, 'created.qa.md');
    const { result, workspace: state } = await qa(space.write([space.target, created]), {
      anthropicSubscription: [
        (request) => {
          writeFileSync(space.target, 'half written');
          writeFileSync(created, 'new');
          return step(request);
        },
      ],
    });
    assert.equal(result.status, 'blocked', name);
    assert.equal(state, 'restored', name);
    assert.equal(read(space.target), ORIGINAL, name);
    assert.ok(!existsSync(created), name);
  }
});

test('claim 19: a restore never writes through a target the job replaced by a link', async (t) => {
  const space = workspace(t);
  const outsideFile = join(space.outside, 'victim.md');
  writeFileSync(outsideFile, 'outside, untouched');
  const fallback = await qa(
    space.write(),
    {
      anthropicSubscription: [
        (request) => {
          rmSync(space.target);
          linkSync(outsideFile, space.target);
          return ended('unavailable')(request);
        },
      ],
    },
    { profiles: [anthropicPrimary, anthropicFallback] },
  );
  assert.equal(cause(fallback.result), 'restore_failed');
  assert.equal(fallback.calls.length, 1, 'no further attempt after a failed restore');
  assert.equal(fallback.workspace, 'partial');
  assert.equal(read(outsideFile), 'outside, untouched');

  const stop = workspace(t);
  const victim = join(stop.outside, 'victim.md');
  writeFileSync(victim, 'outside, untouched');
  const refused = await qa(stop.write(), {
    anthropicSubscription: [
      (request) => {
        rmSync(stop.target);
        linkSync(victim, stop.target);
        return ended('model_refused')(request);
      },
    ],
  });
  assert.equal(cause(refused.result), 'restore_failed');
  assert.equal(refused.workspace, 'partial');
  assert.equal(read(victim), 'outside, untouched');
});

test('a state directory that exists already stops the job before any call', async (t) => {
  const space = workspace(t);
  mkdirSync(join(space.root, 'state'));
  const { result, calls } = await qa(space.write(), {});
  assert.equal(cause(result), 'save_failed');
  assert.deepEqual(calls, []);
  assert.equal(read(space.target), ORIGINAL);
});

test('a target the job turned into a directory still ends in a result: the restore fails', async (t) => {
  const space = workspace(t);
  const { result, workspace: state } = await qa(space.write(), {
    anthropicSubscription: [
      (request) => {
        rmSync(space.target);
        mkdirSync(space.target);
        return ended('model_refused')(request);
      },
    ],
  });
  assert.equal(cause(result), 'restore_failed');
  assert.equal(state, 'partial');
});

test('claim 19: a budget that forbids the next API attempt halts before the restore', async (t) => {
  const space = workspace(t);
  const exact = { ...job({ operation: 'qa' }).limits, budgetUsd: { job: 0.3 } };
  const halted = await qa(
    space.write(),
    {
      anthropicApi: [ended('unavailable', USAGE)],
      anthropicSubscription: [
        writes(space.target, 'partial on the subscription', ended('unavailable')),
      ],
    },
    {
      configuredRoute: 'api-first',
      profiles: [anthropicPrimary, anthropicFallback],
      limits: exact,
    },
  );
  assert.equal(cause(halted.result), 'budget_exceeded');
  assert.equal(halted.calls.length, 2);
  assert.equal(halted.workspace, 'partial');
  assert.equal(read(space.target), 'partial on the subscription');
  assert.equal(read(join(space.root, 'state', 'halt', '0')), 'partial on the subscription');

  // The twin with budget left: the workspace is restored and the fallback profile runs.
  const twin = workspace(t);
  const seen: string[] = [];
  const ran = await qa(
    twin.write(),
    {
      anthropicApi: [
        ended('unavailable', USAGE),
        (request) => {
          seen.push(read(twin.target));
          return answer('finished')(request);
        },
      ],
      anthropicSubscription: [
        writes(twin.target, 'partial on the subscription', ended('unavailable')),
      ],
    },
    { configuredRoute: 'api-first', profiles: [anthropicPrimary, anthropicFallback] },
  );
  assert.equal(ran.result.status, 'finished');
  assert.deepEqual(seen, [ORIGINAL]);
});

test('claim 19: an unchanged target the job replaced by a link to equal outside bytes fails the restore', async (t) => {
  const space = workspace(t);
  const outsideFile = join(space.outside, 'same-bytes.md');
  writeFileSync(outsideFile, ORIGINAL);
  const {
    result,
    calls,
    workspace: state,
  } = await qa(
    space.write(),
    {
      anthropicSubscription: [
        (request) => {
          rmSync(space.target);
          linkSync(outsideFile, space.target);
          return ended('unavailable')(request);
        },
        answer('finished'),
      ],
    },
    { profiles: [anthropicPrimary, anthropicFallback] },
  );
  assert.equal(cause(result), 'restore_failed');
  assert.equal(calls.length, 1, 'the fallback never writes through the link');
  assert.equal(state, 'partial');
  assert.equal(read(outsideFile), ORIGINAL);
});

test('an unconfirmed supervisor end keeps QA partial state and prevents fallback', async (t) => {
  const { UnconfirmedEnd } = await import('@temrax/supervisor/execution');
  const space = workspace(t);
  const outcome = await qa(
    space.write(),
    {
      anthropicSubscription: [
        () => {
          writeFileSync(space.target, 'partial before unconfirmed end');
          throw new UnconfirmedEnd();
        },
        answer('finished'),
      ],
    },
    { profiles: [anthropicPrimary, anthropicFallback] },
  );
  assert.equal(cause(outcome.result), 'end_unconfirmed');
  assert.equal(outcome.workspace, 'partial');
  assert.equal(outcome.calls.length, 1);
  assert.equal(read(space.target), 'partial before unconfirmed end');
  assert.equal(read(join(space.root, 'state', 'halt', '0')), 'partial before unconfirmed end');
});

test('read-only QA follows the configured route and switches on exhausted credit', async () => {
  const objects = memoryObjects();
  const base = objects.commit({ 'example.ts': ORIGINAL });
  const view = await buildView({ objects, base, candidate: base, security, baseOnly: true });
  const prompt = 'Plan from the base.';
  const bound = bindRequest(view, { operation: 'qa', prompt });
  for (const configuredRoute of ['api-first', 'subscription-only'] as const) {
    const { registry, calls } = scripted({
      anthropicApi: [ended('credit_exhausted')],
      anthropicSubscription: [answer('finished')],
    });
    const { result } = await runJob(
      job({
        operation: 'qa',
        profiles: [anthropicPrimary],
        configuredRoute,
        prompt,
        bound,
        binding: { ...bound.binding, diffSha256: '0'.repeat(64), attachments: [], omissions: [] },
      }),
      context(registry),
    );
    assert.deepEqual(calls, [
      ...(configuredRoute === 'api-first' ? ['anthropic/api:example-claude-large'] : []),
      'anthropic/subscription:example-claude-large',
    ]);
    assert.equal(result.status, 'finished');
    assert.ok('reportState' in result && result.reportState === 'finished');
  }
});

for (const kind of ['missing', 'populated'] as const) {
  test(`the halt snapshot replaces a link to a ${kind} directory with the partial copy`, (t) => {
    const space = workspace(t);
    const write = space.write();
    const guard = fileWorkspaceGuard(write);
    guard.save();
    writeFileSync(space.target, 'partial');
    plantLink(t, kind, join(write.stateDirectory, '.halt.tmp'));
    guard.keepPartial();
    assert.deepEqual(readdirSync(write.stateDirectory).sort(), ['before', 'halt']);
    const halt = join(write.stateDirectory, 'halt');
    assert.ok(lstatSync(halt).isDirectory());
    assert.equal(read(join(halt, '0')), 'partial');
    assert.equal(read(join(write.stateDirectory, 'before', '0')), ORIGINAL);
    assert.equal(read(space.target), 'partial');
    assert.deepEqual(JSON.parse(read(join(halt, 'manifest.json'))), {
      files: [{ path: space.target, sha256: createHash('sha256').update('partial').digest('hex') }],
    });
  });
}
