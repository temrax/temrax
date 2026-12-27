import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { SlotRefusal } from '@temrax/slots';
import { HelperFailure } from '@temrax/supervisor/host';
import { ownCheckout } from '../src/checkout-owner.ts';
import { checkLauncher, helperDiagnosis } from '../src/doctor.ts';
import { mergeRefused } from '../src/git-version.ts';
import { procedure } from '../src/procedure.ts';
import { makeHost } from './support/world.ts';

const mac = (environment: Record<string, string> = {}) => ({
  platform: 'darwin' as const,
  environment,
});
const clients = [mac({ CODEX_SANDBOX: 'seatbelt' }), mac({ SANDBOX_RUNTIME: '1' })];
const advice = /sandbox.*permission.*this command only/iu;
const blocked = new HelperFailure({
  outcome: 'helper_start_failed',
  cause: {
    call: 'provision',
    executable: 'keeper',
    code: null,
    errno: null,
    status: 1,
    signal: null,
    detail: 'macos-coalition-unavailable',
  },
  evidence: 'not_queried',
  policy: null,
});

test('doctor explains the macOS helper refusal without guessing a broken kernel', () => {
  for (const host of clients) {
    const { steps } = helperDiagnosis([blocked.record], 'unknown', host);
    assert.equal(steps.length, 1);
    assert.match(steps[0]!, advice);
    assert.doesNotMatch(steps[0]!, /kernel did not confirm/u);
  }
  const plain = helperDiagnosis([blocked.record], 'unknown', mac());
  assert.match(plain.steps[0]!, /may.*sandbox|sandbox.*may/iu);
});

test('a failed setup probe asks only about this command', async (t) => {
  const { host } = makeHost(t);
  await assert.rejects(
    checkLauncher({
      ...host,
      ...clients[0]!,
      execution: () => async () => {
        throw blocked;
      },
    }),
    { code: 'launcher_failed', message: advice },
  );
});

function denyWrite(t: TestContext, path: string, code: string) {
  const mkdir = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', (folder: string, options: fs.MakeDirectoryOptions) => {
    if (folder === path) throw Object.assign(new Error(code), { code, path });
    return mkdir(folder, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

for (const code of ['EACCES', 'EPERM']) {
  test('a denied verification write keeps the owners folder in place: ' + code, async (t) => {
    const { host, home, root } = makeHost(t);
    denyWrite(t, join(home, '.temrax', 'state', 'verify', 'jobs'), code);
    for (const context of [...clients, mac()]) {
      await assert.rejects(
        ownCheckout({ ...host, ...context }, root, () => assert.fail('started')),
        (error: Error) => {
          assert.match(
            error.message,
            context.environment['CODEX_SANDBOX'] || context.environment['SANDBOX_RUNTIME']
              ? advice
              : /sandbox.*may|may.*sandbox/iu,
          );
          assert.doesNotMatch(error.message, /move this folder|owners|other accounts/iu);
          return true;
        },
      );
    }
  });
}

test('a mark allows checkout ownership and a readable damaged record keeps its remedy', async (t) => {
  const { host, home, root } = makeHost(t);
  const marked = { ...host, ...clients[0]! };
  const run = () => ownCheckout(marked, root, async () => 'ran');
  assert.equal(await run(), 'ran');
  const file = join(home, '.temrax', 'state', 'verify', 'jobs', 'owners', 'state.json');
  const good = fs.readFileSync(file);
  fs.writeFileSync(file, '{}');
  await assert.rejects(run(), {
    code: 'state_unreadable',
    message: /move this folder away: .*owners$/u,
  });
  assert.equal(fs.readFileSync(file, 'utf8'), '{}');

  // An unreadable record is different from a record we read and found damaged.
  fs.writeFileSync(file, good);
  let remaining = 0;
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (path: string, options: BufferEncoding) => {
    if (path === file && --remaining === 0)
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return read(path, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  for (const deniedRead of [1, 2]) {
    for (const [context, message] of [
      [marked, advice],
      [{ ...host, ...mac() }, /sandbox.*may|may.*sandbox/iu],
    ] as const) {
      remaining = deniedRead;
      await assert.rejects(
        ownCheckout(context, root, async () => assert.fail('started')),
        {
          code: 'state_unreadable',
          message,
        },
      );
      assert.deepEqual(read(file), good);
    }
  }
});

test('a helper start failure never recommends moving owners', async (t) => {
  const { host, root, home } = makeHost(t);
  const folder = join(home, '.temrax', 'state', 'verify', 'jobs', 'owners');
  const mkdir = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', (path: string, options: fs.MakeDirectoryOptions) => {
    if (path === folder) throw new SlotRefusal('helper_start_failed', blocked.record);
    return mkdir(path, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  for (const context of [...clients, mac()]) {
    await assert.rejects(
      ownCheckout({ ...host, ...context }, root, async () => assert.fail('started')),
      (error: Error) => {
        assert.match(error.message, /sandbox/iu);
        assert.doesNotMatch(error.message, /owners|move this folder/iu);
        return true;
      },
    );
  }
});

test('only a marked Mac changes the advice for the reported merge calculation failure', () => {
  const message = 'Git could not merge base and head';
  const ordinary =
    'The merge of main and this branch could not be computed: Git could not merge base and head.';
  const git = process.execPath;
  for (const host of clients)
    assert.match(mergeRefused(new Error(message), git, host).message, advice);
  assert.equal(mergeRefused(new Error(message), git, mac()).message, ordinary);
  assert.equal(
    mergeRefused(new Error(message), git, { ...clients[0]!, platform: 'linux' }).message,
    ordinary,
  );
  assert.doesNotMatch(
    mergeRefused(new Error('another failure'), git, clients[0]!).message,
    /sandbox/iu,
  );
});

test('setup limits permission to the command and stays within the word budget', () => {
  assert.match(procedure, /permission.*command.*outside.*sandbox|outside.*sandbox.*permission/iu);
  assert.ok(procedure.trim().split(/\s+/u).length <= 500);
});
