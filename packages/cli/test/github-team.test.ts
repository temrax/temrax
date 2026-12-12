import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { ENQUEUE_MUTATION, READ_QUERY } from '@temrax/vcs-github';
import { storeContract } from '@temrax/verify';
import { contractHead, screens } from '../../gate/test/support/world.ts';
import { enqueueAnswer, NODE, pullAnswer } from '../../vcs-github/test/support/world.ts';
import {
  B,
  entry,
  ENTRY_ID,
  H,
  Q,
  queueAnswer,
  queuePlatform,
  reader,
  waiting,
  X,
  Y,
} from '../../vcs-github/test/support/queue-world.ts';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import type { Host } from '../src/host.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { openVcs } from '../src/pull-vcs.ts';
import { git, NAME, PULL } from './support/gate-world.ts';
import { gitPath, makeWorld } from './support/world.ts';

test('the app can enqueue the bound head but cannot accept as the similarly named person', async (t) => {
  const w = makeWorld(t, { config: { schemaVersion: 5, ...teamProject } });
  const { repository, candidate: head, base } = w;
  const records = { repository, git: gitPath() };
  const contract = contractHead({ surfaces: [screens] });
  await storeContract({ ...records, ref: 'refs/temrax/contracts' }, contract, ['toy-owner']);
  const file = w.file('delivery.json', JSON.stringify(contract));
  const last = () => JSON.parse(w.lines.at(-1)!);
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ format: 'pem', type: 'pkcs1' })
    .toString();
  const privateKeyPath = w.file('disposable-app-material', key);
  const token = 'disposable-value-for-the-test';
  const transcript: string[] = [];
  const requests: { query: string; variables: Record<string, unknown> }[] = [];
  const pull = { headRefOid: head, baseRef: { target: { oid: base } } };
  let fail = false;
  const host: Host = {
    ...w.host,
    now: () => new Date(0),
    terminal: () => ({ show: (text) => transcript.push(text), ask: async () => 'yes' }),
    transport: async (url, init) => {
      if (url.endsWith('/installation'))
        return Response.json({ id: 41, app_id: 56, app_slug: 'toy-owner', suspended_at: null });
      if (url.endsWith('/access_tokens'))
        return Response.json({ token, expires_at: '1970-01-01T01:00:00Z' }, { status: 201 });
      if (fail) throw new Error([token, key, privateKeyPath].join(' '));
      if (new Headers(init.headers).get('authorization') !== 'Bearer ' + token) throw new Error();
      const body = JSON.parse(String(init.body));
      if (body.query === 'query { viewer { login } }')
        return Response.json({ data: { viewer: { login: 'toy-owner[bot]' } } });
      requests.push(body);
      return new Response(body.query === READ_QUERY ? pullAnswer(pull) : enqueueAnswer());
    },
  };
  const args = [
    'gate',
    'accept',
    '--repository',
    repository,
    '--repository-name',
    NAME,
    '--git',
    gitPath(),
    '--contract',
    file,
    '--pull-request',
    String(PULL),
    '--surface',
    'screens',
    '--vcs',
    'github',
  ];
  const app = [...args, '--github-app-id', '56', '--github-app-key', privateKeyPath];
  assert.equal(await run([...app, '--gh', gitPath()], host), EXIT.refused);
  assert.equal(last().refusal, 'invalid_option');
  assert.equal(await run(app, host), EXIT.domainBlocked);
  assert.equal(last().reason.code, 'approver_unlisted');
  const ref = 'refs/temrax/acceptances';
  assert.equal(git(repository, ['for-each-ref', ref]), '');

  fail = true;
  assert.equal(await run(app, host), EXIT.refused);
  assert.equal(last().refusal, 'vcs_unavailable');
  fail = false;
  const personal: Host = {
    ...host,
    github: () => ({
      async run(fields) {
        const answer = fields.includes('query=query { viewer { login } }')
          ? JSON.stringify({ data: { viewer: { login: 'Toy-Owner' } } })
          : pullAnswer(pull);
        return { exit: 0, stdout: Buffer.from(answer) };
      },
    }),
  };
  assert.equal(await run([...args, '--gh', gitPath()], personal), EXIT.passed);
  const record = git(repository, ['show', ref + ':' + last().digest]);
  assert.equal(JSON.parse(record).approver.account, 'Toy-Owner');
  const output = JSON.stringify([record, transcript, w.lines, w.output]);
  for (const forbidden of [token, key.split('\n')[1]!, 'disposable-app-material'])
    assert.ok(!output.includes(forbidden));

  const vcs = await openVcs(host, { vcs: 'github', appId: 56, privateKeyPath }, records, NAME);
  assert.equal(await vcs.currentAccount(), 'toy-owner[bot]');
  const request = {
    id: PULL,
    base,
    head,
    tree: git(repository, ['rev-parse', head + '^{tree}']),
  };
  pull.headRefOid = base;
  await assert.rejects(vcs.merge(request), { reason: 'head_mismatch' });
  pull.headRefOid = head;
  pull.baseRef.target.oid = head;
  await assert.rejects(vcs.merge(request), { reason: 'stale_base' });
  pull.baseRef.target.oid = base;
  assert.equal((await vcs.merge(request)).outcome, 'enqueued');
  assert.deepEqual(
    requests.filter((call) => call.query !== READ_QUERY),
    [{ query: ENQUEUE_MUTATION, variables: { id: NODE, head } }],
  );
});

test('the second delivery needs its own group on the first landing and a current final read', async () => {
  const secondId = 'MQE_second';
  const first = entry();
  const second = entry({
    id: secondId,
    base: Q,
    group: { commit: X, parents: [Q] },
    pull: { number: 8, head: Y },
  });
  const answers = [
    queueAnswer([first, waiting(secondId, 2, 8)]),
    queueAnswer([second], Q),
    queueAnswer([{ ...second, pullRequest: { number: 8, headRefOid: H, state: 'OPEN' } }], Q),
    queueAnswer([], X),
  ];
  const queue = reader(queuePlatform((i) => ({ exit: 0, stdout: answers[i - 1]! })).runner);
  const leading = { group: Q, base: B, expected: { entry: ENTRY_ID, head: H } };
  const next = { group: X, base: Q, expected: { entry: secondId, head: Y } };
  assert.equal((await queue.groupEntry(leading)).outcome, 'current');
  assert.equal((await queue.groupEntry(next)).outcome, 'current');
  assert.deepEqual(await queue.groupEntry(next), {
    outcome: 'stale',
    reason: 'head_moved',
  });
  assert.deepEqual(await queue.groupEntry(next), { outcome: 'stale', reason: 'landed' });
});
