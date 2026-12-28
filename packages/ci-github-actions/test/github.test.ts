import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { CiRefusal } from '@temrax/core/ci';
import { actionsApi, ghCommand, ghEnvironment, type GhAnswer } from '@temrax/ci-github-actions';
import { GitHubStub, head, repository } from './support/github-stub.ts';

const refusal = (code: string) => (error: unknown) =>
  error instanceof CiRefusal && error.code === code;
const encode = (text: string) => new TextEncoder().encode(text);
const answer = (text: string): GhAnswer => ({ exit: 0, stdout: encode(text) });
const run = {
  id: 47000000001,
  head_sha: head,
  head_branch: 'main',
  path: '.github/workflows/temrax-verify.yml',
  display_title: 'temrax verify ' + '0'.repeat(32),
  event: 'workflow_dispatch',
  status: 'completed',
  conclusion: 'success',
  run_attempt: 1,
  repository: { full_name: repository },
};
const runs = (entries: unknown[], total = entries.length) =>
  JSON.stringify({ total_count: total, workflow_runs: entries });

async function listed(text: string | GhAnswer) {
  const stub = new GitHubStub();
  stub.answers.push({ match: /\/runs\?/, answer: typeof text === 'string' ? answer(text) : text });
  return actionsApi(repository, stub).workflowRuns('temrax-verify.yml', head);
}

test('claim 8: a run answer reads its used fields exactly and ignores the rest', async () => {
  const [read] = await listed(runs([{ ...run, extra: { nested: [1, 'x'] } }]));
  assert.deepEqual(read, {
    id: '47000000001',
    repository,
    path: run.path,
    event: 'workflow_dispatch',
    head,
    branch: 'main',
    // An answer without a workflow URL names none; one with it names that URL (row M7.6b).
    workflowUrl: null,
    title: run.display_title,
    attempt: 1,
    status: 'completed',
    conclusion: 'success',
  });
  const url = 'https://api.github.com/repos/toy-owner/toy-repo/actions/required_workflows/77';
  const [required] = await listed(runs([{ ...run, workflow_url: url }]));
  assert.equal(required!.workflowUrl, url);
  const [waiting] = await listed(runs([{ ...run, status: 'queued', conclusion: null }]));
  assert.equal(waiting!.conclusion, null);
  const [detached] = await listed(runs([{ ...run, head_branch: null }]));
  assert.equal(detached!.branch, null);
});

test('claim 8: malformed, unknown or contradicting run answers refuse', async () => {
  const token = 'gh' + 'o_' + 'Z'.repeat(36);
  const bad: [string, string][] = [
    ['not JSON', '{'],
    ['an array', '[]'],
    ['duplicate key', runs([run]).replace('{', '{"total_count":0,')],
    ['prototype key', runs([run]).replace('{', '{"__proto__":{},')],
    ['byte order mark', '﻿' + runs([run])],
    ['secret shape', runs([{ ...run, display_title: token }])],
    ['unknown status', runs([{ ...run, status: 'done' }])],
    ['unknown conclusion', runs([{ ...run, conclusion: 'green' }])],
    ['completed without conclusion', runs([{ ...run, conclusion: null }])],
    ['running with conclusion', runs([{ ...run, status: 'in_progress' }])],
    ['id as text', runs([{ ...run, id: '47000000001' }])],
    ['fractional id', runs([{ ...run, id: 1.5 }])],
    ['id beyond 2^53 - 1', runs([run]).replace('47000000001', '9007199254740993')],
    ['zero id', runs([{ ...run, id: 0 }])],
    ['short head', runs([{ ...run, head_sha: head.slice(1) }])],
    ['attempt zero', runs([{ ...run, run_attempt: 0 }])],
    ['missing title', runs([{ ...run, display_title: undefined }])],
    ['workflow URL not text', runs([{ ...run, workflow_url: 77 }])],
    ['repository as text', runs([{ ...run, repository: repository }])],
    ['bad repository name', runs([{ ...run, repository: { full_name: 'x' } }])],
    ['fewer than counted', runs([run], 0)],
    ['list as object', JSON.stringify({ total_count: 1, workflow_runs: { 0: run } })],
  ];
  for (const [label, text] of bad)
    await assert.rejects(listed(text), refusal('invalid_response'), label);
  // A list longer than one page is refused rather than read in part.
  await assert.rejects(listed(runs([run], 101)), refusal('too_many_entries'));
  const page = Array.from({ length: 101 }, (_, index) => ({ ...run, id: index + 1 }));
  await assert.rejects(listed(runs(page)), refusal('invalid_response'));
  // A failed or stopped call is a refusal with a fixed code; its output is never read.
  await assert.rejects(listed({ exit: 1, stdout: encode(runs([run])) }), refusal('call_failed'));
  await assert.rejects(listed({ exit: null, stdout: encode(runs([run])) }), refusal('call_failed'));
});

test('claim 8: integers are read from their exact token, never rounded from another form', async () => {
  const text = runs([run]);
  const tokens: [string, string, string][] = [
    ['attempt rounding to 1', '"run_attempt":1', '"run_attempt":1.0000000000000001'],
    ['attempt as 1.0', '"run_attempt":1', '"run_attempt":1.0'],
    ['attempt as 1e0', '"run_attempt":1', '"run_attempt":1e0'],
    ['attempt with a leading zero', '"run_attempt":1', '"run_attempt":01'],
    ['id rounding to an integer', '"id":47000000001', '"id":47000000001.00000001'],
    ['count as 1.0', '"total_count":1', '"total_count":1.0'],
    ['negative zero count', '"total_count":1', '"total_count":-0'],
  ];
  for (const [label, from, to] of tokens) {
    assert.ok(text.includes(from), label);
    await assert.rejects(listed(text.replace(from, to)), refusal('invalid_response'), label);
  }
  assert.equal((await listed(text))[0]!.attempt, 1);
  // The artifact size is read the same way.
  const stub = new GitHubStub();
  const artifact = (size: string) =>
    `{"total_count":1,"artifacts":[{"id":5,"name":"a","size_in_bytes":${size},"expired":false,"workflow_run":null}]}`;
  stub.answers.push({ match: /artifacts\?/, answer: answer(artifact('10.0')) });
  await assert.rejects(actionsApi(repository, stub).runArtifacts('7'), refusal('invalid_response'));
  stub.answers.push({ match: /artifacts\?/, answer: answer(artifact('10')) });
  assert.equal((await actionsApi(repository, stub).runArtifacts('7'))[0]!.size, 10);
});

test('claim 8: artifact, branch and dispatch answers are read exactly', async () => {
  const stub = new GitHubStub();
  const api = actionsApi(repository, stub);
  const artifact = {
    id: 5,
    name: 'temrax-x-1',
    size_in_bytes: 10,
    expired: false,
    workflow_run: { id: 7, head_sha: head },
  };
  const list = (entries: unknown[]) =>
    answer(JSON.stringify({ total_count: entries.length, artifacts: entries }));
  stub.answers.push({ match: /artifacts\?/, answer: list([artifact]) });
  assert.deepEqual(await api.runArtifacts('7'), [
    { id: '5', name: 'temrax-x-1', size: 10, expired: false, run: '7', head },
  ]);
  stub.answers.push({ match: /artifacts\?/, answer: list([{ ...artifact, workflow_run: null }]) });
  assert.deepEqual((await api.runArtifacts('7'))[0]!.run, null);
  for (const broken of [
    { ...artifact, expired: 'false' },
    { ...artifact, size_in_bytes: -1 },
    { ...artifact, workflow_run: { id: 7 } },
    { ...artifact, name: 5 },
  ]) {
    stub.answers.push({ match: /artifacts\?/, answer: list([broken]) });
    await assert.rejects(api.runArtifacts('7'), refusal('invalid_response'));
  }
  const ref = (fields: object) =>
    answer(
      JSON.stringify({ ref: 'refs/heads/main', object: { sha: head, type: 'commit' }, ...fields }),
    );
  stub.answers.push({ match: /git\/ref/, answer: ref({}) });
  assert.equal(await api.branchHead('main'), head);
  for (const fields of [
    { ref: 'refs/heads/main-2' },
    { object: { sha: head, type: 'tag' } },
    { object: { sha: head.toUpperCase(), type: 'commit' } },
  ]) {
    stub.answers.push({ match: /git\/ref/, answer: ref(fields) });
    await assert.rejects(api.branchHead('main'), refusal('invalid_response'));
  }
  stub.answers.push({ match: /dispatches/, answer: answer('{"workflow_run_id":1}') });
  await assert.rejects(
    api.dispatchWorkflow('temrax-verify.yml', 'main', {}),
    refusal('invalid_response'),
  );
  stub.answers.push({ match: /zip$/, answer: answer('') });
  await assert.rejects(api.artifactArchive('5', 100), refusal('invalid_response'));
  stub.answers.push({ match: /zip$/, answer: answer('x'.repeat(101)) });
  await assert.rejects(api.artifactArchive('5', 100), refusal('call_failed'));
});

test('token: calls carry only checked values; anything else refuses before a process starts', async () => {
  const stub = new GitHubStub();
  const api = actionsApi(repository, stub);
  const token = 'gh' + 'p_' + 'Y'.repeat(36);
  await assert.rejects(api.branchHead(token), refusal('invalid_request'));
  await assert.rejects(api.branchHead('main --jq .'), refusal('invalid_request'));
  await assert.rejects(api.workflowRuns('x.yml --paginate', head), refusal('invalid_request'));
  await assert.rejects(api.runArtifacts('7 -F x=1'), refusal('invalid_request'));
  await assert.rejects(api.artifactArchive('07', 10), refusal('invalid_request'));
  await assert.rejects(api.dispatchWorkflow('x.yml', '-X', {}), refusal('invalid_request'));
  assert.deepEqual(stub.calls, []);
});

test('token: the gh child gets no host or repository override and prompts for nothing', () => {
  const environment = ghEnvironment({
    PATH: '/toy/bin',
    GH_HOST: 'other.example',
    gh_repo: 'other/repo',
    GH_DEBUG: 'api',
    DEBUG: '1',
    GH_CONFIG_DIR: '/toy/gh',
  });
  assert.deepEqual(Object.keys(environment).sort(), [
    'GH_CONFIG_DIR',
    'GH_NO_UPDATE_NOTIFIER',
    'GH_PROMPT_DISABLED',
    'NO_COLOR',
    'PATH',
  ]);
});

const folder = mkdtempSync(join(tmpdir(), 'temrax-gh-'));
after(() => rmSync(folder, { recursive: true, force: true }));
const standIn = join(folder, 'gh-stand-in.mjs');
writeFileSync(
  standIn,
  [
    "import { readFileSync } from 'node:fs';",
    'const [mode] = process.argv.slice(2);',
    "const input = readFileSync(0, 'utf8');",
    "process.stderr.write('gh' + 'p_' + 'X'.repeat(36) + ' diagnostic\\n');",
    "if (mode === 'echo') process.stdout.write(JSON.stringify({ args: process.argv.slice(3), input, host: process.env.GH_HOST ?? null, prompt: process.env.GH_PROMPT_DISABLED }));",
    "if (mode === 'big') process.stdout.write('x'.repeat(5000));",
    "if (mode === 'fail') process.exitCode = 4;",
    "if (mode === 'hang') setTimeout(() => {}, 60000);",
    // A complete answer, then a grandchild that holds the inherited stdout open until signaled.
    "if (mode === 'grandchild') { const { spawn } = await import('node:child_process'); const [, , , started, done, exited] = process.argv; spawn(process.execPath, ['-e', `const fs=require('node:fs');fs.writeFileSync(process.argv[1],'1');const end=Date.now()+120000;const t=setInterval(()=>{if(fs.existsSync(process.argv[2])||Date.now()>=end){clearInterval(t);fs.writeFileSync(process.argv[3],'1');}},25);`, started, done, exited], { stdio: ['ignore', 'inherit', 'ignore'], detached: true, windowsHide: true }).unref(); process.stdout.write('{}'); }",
    "if (mode === 'quick') process.stdout.write('{}');",
  ].join('\n'),
);
const command = (mode: string, timeout = 30_000) =>
  ghCommand({ program: process.execPath, prefix: [standIn, mode], timeout });

test('gh: the program gets the argument vector and stdin as given, without a shell', async () => {
  process.env.GH_HOST = 'other.example';
  try {
    const args = ['api', '--method', 'GET', 'repos/a/b;echo x', '$(x)', '`y`'];
    const result = await command('echo').run(args, encode('{"k":"v"}'), 4096);
    assert.equal(result.exit, 0);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(result.stdout)), {
      args,
      input: '{"k":"v"}',
      host: null,
      prompt: '1',
    });
  } finally {
    delete process.env.GH_HOST;
  }
});

test('gh: a call settles at its limit even while a grandchild holds its output open', async (t) => {
  const realSetTimeout = globalThis.setTimeout;
  const pause = (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms));
  const startedFile = join(folder, 'grandchild-started');
  const doneFile = join(folder, 'grandchild-done');
  const exitedFile = join(folder, 'grandchild-exited');
  let settled = false;
  let running: Promise<GhAnswer> | undefined;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    running = command('grandchild', 500)
      .run([startedFile, doneFile, exitedFile], null, 4096)
      .finally(() => {
        settled = true;
      });
    const waitStarted = performance.now() + 120_000;
    while (!existsSync(startedFile) && !settled && performance.now() < waitStarted) await pause(20);
    assert.equal(existsSync(startedFile), true, 'grandchild never signaled stdout hold');
    assert.equal(settled, false, 'gh call settled before its timeout');
    t.mock.timers.tick(499);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false, 'gh call settled before reaching its 500 ms limit');
    t.mock.timers.tick(1);
    const held = await running;
    assert.equal(held.exit, null);
    assert.equal(existsSync(exitedFile), false, 'gh call waited for grandchild to exit');
  } finally {
    t.mock.timers.reset();
    writeFileSync(doneFile, '1');
    if (running !== undefined && !settled) await running;
    const waitExited = performance.now() + 120_000;
    while (existsSync(startedFile) && !existsSync(exitedFile) && performance.now() < waitExited)
      await pause(20);
    if (existsSync(startedFile))
      assert.equal(existsSync(exitedFile), true, 'grandchild did not acknowledge cleanup');
  }
  // Twin: the same answer without a grandchild ends before the limit and counts.
  const quick = await command('quick', 120_000).run([], null, 4096);
  assert.equal(quick.exit, 0);
  assert.equal(new TextDecoder().decode(quick.stdout), '{}');
});

test('gh: an answer that ends at or after the limit is no answer, however complete', async () => {
  // The program ends with a complete answer, but the clock says the limit has passed by then,
  // as when the end is handled before the limit's own timer in the same turn of the loop.
  const late = (offset: number) => {
    let reads = 0;
    return ghCommand({
      program: process.execPath,
      prefix: [standIn, 'quick'],
      timeout: 60_000,
      clock: () => (reads++ === 0 ? 1000 : 1000 + offset),
    });
  };
  assert.equal((await late(60_000).run([], null, 4096)).exit, null);
  assert.equal((await late(60_001).run([], null, 4096)).exit, null);
  // Twin: one millisecond before the limit the answer counts.
  assert.equal((await late(59_999).run([], null, 4096)).exit, 0);
});

test('gh: a failure, a stop, too much output or a missing program is no answer', async () => {
  assert.equal((await command('fail').run([], null, 10)).exit, 4);
  assert.equal((await command('big').run([], null, 4096)).exit, null);
  assert.equal((await command('hang', 300).run([], null, 4096)).exit, null);
  const missing = ghCommand({ program: join(folder, 'no-such-program') });
  assert.equal((await missing.run([], null, 10)).exit, null);
  // The refusal a caller sees names only the fixed code, never the program's stderr.
  const api = actionsApi(repository, command('fail'));
  await assert.rejects(api.branchHead('main'), (error: unknown) => {
    assert.ok(error instanceof CiRefusal);
    assert.equal(error.message, 'call_failed');
    return true;
  });
});
