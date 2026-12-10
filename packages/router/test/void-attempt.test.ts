// A reviewer that read nothing gives no verdict. A completed Codex attempt in which no command
// exited 0 in the checkout (`view_unread`), or in which a failed command names the sandbox launcher
// failure (`sandbox_unavailable`), ends the job blocked with that cause: no verdict line is read
// from it. Each case has a twin that reads the view and finishes. No client starts: the launcher
// answers from a queue, and the session record's commands are given as the evidence.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { ProviderRegistry, runJob } from '../src/index.ts';
import type { AttemptRequest } from '../src/index.ts';
import { sessionCommands, sessionEvidence } from '../src/launchers/evidence.ts';
import {
  insideCheckout,
  LAUNCHER_PHRASE,
  LAUNCHER_PREFIX,
  namesLauncherFailure,
  VOID_DETAIL,
  voidAttempt,
} from '../src/providers/void-attempt.ts';
import type { CommandRun } from '../src/types.ts';
import {
  codexStream,
  EXECUTABLE,
  fixtureCodexProvider,
  launcher,
  openaiPrimary,
  ran,
  readLast,
  WORKDIR,
} from './support/fixtures.ts';
import { context, job } from './support/jobs.ts';
import { checkoutRoot, releaseFor } from './support/view.ts';

const MODEL = openaiPrimary.model;
const EFFORT = openaiPrimary.effort;
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

// The launcher's error line as the failed review sessions of 2026-12-10 hold it.
const LAUNCHER_LINE = `${LAUNCHER_PREFIX} failed to create the process security environment: ${LAUNCHER_PHRASE} (HRESULT = 0x80070005)\n`;
// The same line from a pseudo terminal: control sequences before it and inside its prefix.
const LAUNCHER_PTY = `${ESC}[?9001h${ESC}[?1004h${ESC}[?25l${ESC}[2J${ESC}[m${ESC}[HMXC launcher:${ESC}[1C${ESC}]0;C:\\tools\\codex.exe${BEL}${ESC}[?25hfailed to create the process security environment: ${LAUNCHER_PHRASE} (HRESULT = 0x80070005)\n`;

const WINDOWS_CHECKOUT = 'D:\\data\\example\\.temrax\\state\\checkouts\\view-AbC123';
const WINDOWS_URL = 'file:///D:/data/example/.temrax/state/checkouts/view-AbC123';

const run = (exitCode: number | null, cwd: string | null, output = ''): CommandRun => ({
  exitCode,
  cwd,
  output,
});

test('the working folder: the checkout and folders below it count, siblings and other forms do not', () => {
  assert.equal(insideCheckout(WINDOWS_URL, WINDOWS_CHECKOUT), true);
  assert.equal(insideCheckout(`${WINDOWS_URL}/candidate/src`, WINDOWS_CHECKOUT), true);
  // A drive path ignores case; a trailing slash changes nothing.
  assert.equal(
    insideCheckout(
      'file:///d:/DATA/EXAMPLE/.temrax/state/checkouts/view-abc123/',
      WINDOWS_CHECKOUT,
    ),
    true,
  );
  assert.equal(insideCheckout(WINDOWS_CHECKOUT, WINDOWS_CHECKOUT), true);
  // A sibling that shares the checkout's name as a prefix, a parent and another folder do not.
  assert.equal(insideCheckout(`${WINDOWS_URL}4`, WINDOWS_CHECKOUT), false);
  assert.equal(insideCheckout('file:///D:/data/example', WINDOWS_CHECKOUT), false);
  assert.equal(insideCheckout('file:///D:/data/example/elsewhere', WINDOWS_CHECKOUT), false);
  // POSIX: the case counts; percent-encoded characters are read as the path names them.
  assert.equal(insideCheckout('file:///work/check%20out/a', '/work/check out'), true);
  assert.equal(insideCheckout('file:///Work/check out', '/work/check out'), false);
  assert.equal(insideCheckout('/work/checkout/sub', '/work/checkout'), true);
  // No folder, another host, a relative path or an unreadable URL is not the checkout.
  assert.equal(insideCheckout(null, '/work/checkout'), false);
  assert.equal(insideCheckout('file://server/work/checkout', '/work/checkout'), false);
  assert.equal(insideCheckout('work/checkout', '/work/checkout'), false);
  assert.equal(insideCheckout('file:///work/%E0%A4%A', '/work'), false);
  // `localhost` is no host.
  assert.equal(insideCheckout('file://localhost/work/checkout/a', '/work/checkout'), true);
});

test('dot segments: a folder that climbs out of the checkout, or names one at all, is never inside it', () => {
  // A plain path and a backslash path keep their dot segments; the URL parser resolves them.
  assert.equal(insideCheckout('/work/checkout/../other', '/work/checkout'), false);
  assert.equal(insideCheckout('C:\\work\\checkout\\..\\other', 'C:\\work\\checkout'), false);
  assert.equal(insideCheckout('file:///work/checkout/../other', '/work/checkout'), false);
  assert.equal(insideCheckout('file:///work/checkout/%2E%2E/other', '/work/checkout'), false);
  // A dot segment that stays inside is refused as well: the client names its folders without.
  assert.equal(insideCheckout('/work/checkout/./sub', '/work/checkout'), false);
  assert.equal(insideCheckout('/work/checkout/sub/../sub', '/work/checkout'), false);
  // Twins: the same folders without dot segments; a dot inside a name is no segment.
  assert.equal(insideCheckout('/work/checkout/sub', '/work/checkout'), true);
  assert.equal(insideCheckout('/work/checkout/..sub/.x', '/work/checkout'), true);
  // A checkout named with a dot segment matches nothing.
  assert.equal(insideCheckout('/work/checkout', '/work/x/../checkout'), false);
});

test('UNC: a share checkout matches its file URL with the host, case aside; another host or share does not', () => {
  const share = '\\\\server\\share\\checkouts\\view-1';
  assert.equal(insideCheckout('file://server/share/checkouts/view-1', share), true);
  assert.equal(insideCheckout('file://SERVER/Share/checkouts/VIEW-1/candidate', share), true);
  assert.equal(insideCheckout('//server/share/checkouts/view-1/a', share), true);
  // Twins: another host, another share, the share's root, and the path without a host.
  assert.equal(insideCheckout('file://other/share/checkouts/view-1', share), false);
  assert.equal(insideCheckout('file://server/else/checkouts/view-1', share), false);
  assert.equal(insideCheckout('file://server/share', share), false);
  assert.equal(insideCheckout('file:///share/checkouts/view-1', share), false);
});

test('the launcher failure: its line at the start of an output, or the failed call anywhere in it', () => {
  assert.equal(namesLauncherFailure(LAUNCHER_LINE), true);
  assert.equal(namesLauncherFailure(`  ${LAUNCHER_LINE}`), true);
  assert.equal(namesLauncherFailure(LAUNCHER_PTY), true);
  assert.equal(namesLauncherFailure(`${LAUNCHER_PREFIX} anything`), true);
  // Twins: the prefix later in a line, and other failures, name no launcher failure.
  assert.equal(namesLauncherFailure(`src/x.ts:1: // ${LAUNCHER_PREFIX} the error line`), false);
  assert.equal(namesLauncherFailure('Access is denied.\n'), false);
  assert.equal(namesLauncherFailure(''), false);
});

test('view_unread: no command at all, or none that exited 0 in the checkout; the twin read the checkout', () => {
  assert.equal(voidAttempt(undefined, WINDOWS_CHECKOUT), 'view_unread');
  assert.equal(voidAttempt([], WINDOWS_CHECKOUT), 'view_unread');
  assert.equal(
    voidAttempt([run(1, WINDOWS_URL, 'Access is denied.\n')], WINDOWS_CHECKOUT),
    'view_unread',
  );
  assert.equal(voidAttempt([run(null, WINDOWS_URL, 'text')], WINDOWS_CHECKOUT), 'view_unread');
  // Exit 0 outside the checkout, or with no working folder, reads nothing of the view.
  assert.equal(voidAttempt([run(0, 'file:///D:/data/example')], WINDOWS_CHECKOUT), 'view_unread');
  assert.equal(voidAttempt([run(0, null)], WINDOWS_CHECKOUT), 'view_unread');
  // Twins.
  assert.equal(voidAttempt([run(0, WINDOWS_URL)], WINDOWS_CHECKOUT), null);
  assert.equal(
    voidAttempt(
      [run(1, WINDOWS_URL, 'no such file'), run(0, `${WINDOWS_URL}/candidate`)],
      WINDOWS_CHECKOUT,
    ),
    null,
  );
});

test('sandbox_unavailable: a failed command names the launcher failure, also beside a read; the twin printed it with exit 0', () => {
  const failed = [
    run(1, WINDOWS_URL, LAUNCHER_LINE),
    run(1, 'file:///D:/data/example', LAUNCHER_LINE),
  ];
  assert.equal(voidAttempt(failed, WINDOWS_CHECKOUT), 'sandbox_unavailable');
  assert.equal(
    voidAttempt([run(1, WINDOWS_URL, LAUNCHER_PTY)], WINDOWS_CHECKOUT),
    'sandbox_unavailable',
  );
  assert.equal(
    voidAttempt([run(null, null, LAUNCHER_LINE)], WINDOWS_CHECKOUT),
    'sandbox_unavailable',
  );
  // A command that failed on the launcher makes the attempt void even when another one read.
  assert.equal(
    voidAttempt(
      [run(0, WINDOWS_URL, 'text'), run(1, WINDOWS_URL, LAUNCHER_LINE)],
      WINDOWS_CHECKOUT,
    ),
    'sandbox_unavailable',
  );
  // Twin: a search over files that name the failure exits 0; its output is never read for it.
  assert.equal(voidAttempt([run(0, WINDOWS_URL, LAUNCHER_LINE)], WINDOWS_CHECKOUT), null);
});

// One completed-command item of a session record, in the client's form.
const item = (fields: Record<string, unknown>, kind = 'item_completed') => ({
  type: 'event_msg',
  payload: { type: kind, item: { type: 'CommandExecution', ...fields } },
});

test('the session record: every completed command item, with its exit code, folder and output', () => {
  const thread = randomUUID();
  const record = [
    { type: 'session_meta', payload: { id: thread } },
    { type: 'turn_context', payload: { model: MODEL, effort: EFFORT } },
    item({ exit_code: 1, cwd: WINDOWS_URL, aggregated_output: LAUNCHER_LINE, status: 'failed' }),
    // A started item, another item kind and a response item are no command run.
    item({ cwd: WINDOWS_URL }, 'item_started'),
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage' } } },
    {
      type: 'response_item',
      payload: { type: 'function_call', name: 'exec_command', call_id: 'c1' },
    },
    // An exit code that is no integer, a missing folder and a missing output.
    item({ exit_code: '0', cwd: 7 }),
    item({ exit_code: 0.5 }),
  ]
    .map((row) => JSON.stringify(row))
    .join('\n');
  const evidence = sessionEvidence(thread, [record], 'windows');
  assert.deepEqual(evidence?.commands, [
    run(1, WINDOWS_URL, LAUNCHER_LINE),
    run(null, null, ''),
    run(null, null, ''),
  ]);
  assert.equal(voidAttempt(evidence?.commands, WINDOWS_CHECKOUT), 'sandbox_unavailable');
  // Twin: the record of a reviewer that read the checkout.
  const read = sessionCommands([
    item({ exit_code: 0, cwd: WINDOWS_URL, aggregated_output: 'text' }),
  ] as never);
  assert.equal(voidAttempt(read, WINDOWS_CHECKOUT), null);
});

// One attempt of the Codex adapter whose session record holds `commands` (or, for `read`, one
// command that exited 0 in the folder the inference call ran in).
async function attempt(commands: readonly CommandRun[] | 'read') {
  const h = launcher([ran('Logged in using ChatGPT'), ran(codexStream('success'))]);
  const adapter = fixtureCodexProvider({
    executable: EXECUTABLE,
    environment: {},
    launch: h.launch,
    modelEvidence: async () => ({
      model: MODEL,
      effort: EFFORT,
      commands: commands === 'read' ? readLast(h.commands) : commands,
    }),
  });
  const request: AttemptRequest = {
    operation: 'review',
    model: MODEL,
    effort: EFFORT,
    prompt: 'Review the change.',
    credential: null,
    release: releaseFor(WORKDIR),
  };
  return adapter.attempt(request);
}

test('the adapter: a void attempt reports its cause, no answer text and the model; the twin completes with its answer', async () => {
  const unread = await attempt([run(1, WORKDIR, 'Access is denied.\n')]);
  assert.equal(unread.outcome, 'view_unread');
  assert.equal(unread.text, null);
  assert.equal(unread.detail, VOID_DETAIL.view_unread);
  assert.equal(unread.evidencedModel, MODEL);
  const sandbox = await attempt([run(1, WORKDIR, LAUNCHER_LINE)]);
  assert.equal(sandbox.outcome, 'sandbox_unavailable');
  assert.equal(sandbox.text, null);
  assert.equal(sandbox.detail, VOID_DETAIL.sandbox_unavailable);
  const twin = await attempt('read');
  assert.equal(twin.outcome, 'completed');
  assert.ok(twin.text?.includes('VERDICT: APPROVE'), twin.text ?? '');
});

// A review job on the subscription with the Codex adapter only; the answer holds a verdict line.
async function codexJob(commands: readonly CommandRun[] | 'read') {
  const h = launcher([ran('Logged in using ChatGPT'), ran(codexStream('success'))]);
  const adapter = fixtureCodexProvider({
    executable: EXECUTABLE,
    environment: {},
    launch: h.launch,
    modelEvidence: async () => ({
      model: MODEL,
      effort: EFFORT,
      commands: commands === 'read' ? readLast(h.commands) : commands,
    }),
  });
  return runJob(
    job({ operation: 'review', configuredRoute: 'subscription-only' }),
    context(new ProviderRegistry([adapter]), {
      cli: { checkoutRoot: checkoutRoot(), probe: async () => true },
    }),
  );
}

test('the job: a void attempt is a blocked result with its cause and no verdict line; the twin finishes with one', async () => {
  for (const [commands, cause] of [
    [[], 'view_unread'],
    [[run(1, null, LAUNCHER_LINE)], 'sandbox_unavailable'],
  ] as const) {
    const answer = await codexJob(commands);
    const result = answer.result as unknown as Record<string, unknown>;
    assert.equal(result.status, 'blocked');
    assert.equal(result.cause, cause);
    assert.equal(result.verdictLine, undefined);
    assert.deepEqual(
      (result.attempts as { outcome: string }[]).map((entry) => entry.outcome),
      ['invalid_response'],
    );
    // The answer text is not kept as the job's answer: nothing reads a verdict from it.
    assert.equal(answer.text, null);
  }
  const twin = (await codexJob('read')).result as unknown as Record<string, unknown>;
  assert.equal(twin.status, 'finished');
  assert.equal(twin.verdictLine, 'VERDICT: APPROVE');
});
