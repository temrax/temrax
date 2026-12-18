import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { actingAccount } from '@temrax/core/vcs';
import { githubAppVcs, githubOrder, type GitHubAppVcsOptions } from '../src/index.ts';
import { memoryReports, pullAnswer, REPOSITORY } from './support/world.ts';

type InstallationRecord = {
  id: number;
  app_id: number;
  app_slug: string;
  suspended_at?: string | null;
};

const installationFields = { id: 75, app_id: 38, app_slug: 'example-dev' };
const installation = { ...installationFields, suspended_at: null };
const token = 'invented.installation-value';
const issued = { token, expires_at: '2026-05-02T11:00:00Z' };
const now = () => new Date('2026-05-02T10:00:00Z');

test('only the repository installation authenticated by this app can name the developer', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-app-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const privateKeyPath = join(root, 'disposable');
  const calls: { url: string; init: RequestInit }[] = [];
  let login = 'example-dev[bot]';
  let lookup: InstallationRecord = installation;
  let grant = issued;
  const options: GitHubAppVcsOptions = {
    repository: REPOSITORY,
    local: { repository: root, git: 'unused' },
    reports: memoryReports().store,
    appId: 38,
    privateKeyPath,
    now,
    transport: async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/installation')) return Response.json(lookup);
      if (url.endsWith('/access_tokens')) return Response.json(grant, { status: 201 });
      if (JSON.parse(String(init.body)).query === 'query { viewer { login } }')
        return Response.json({ data: { viewer: { login } } });
      if (JSON.parse(String(init.body)).query.includes('title body'))
        return Response.json({
          data: { repository: { pullRequest: { title: 'Order', body: 'One  \r\nTwo\n' } } },
        });
      return new Response(pullAnswer({}));
    },
  };
  await assert.rejects(githubAppVcs(options), { reason: 'invalid_input' });
  writeFileSync(privateKeyPath, 'not a signing key');
  await assert.rejects(githubAppVcs(options), { reason: 'invalid_input' });
  assert.equal(calls.length, 0);

  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  writeFileSync(privateKeyPath, privateKey.export({ type: 'pkcs1', format: 'pem' }));
  const vcs = await githubAppVcs(options);
  assert.equal(await actingAccount(vcs), 'example-dev[bot]');
  assert.equal((await vcs.read(7)).state, 'ready');
  assert.deepEqual(
    calls.map(({ url, init }) => [init.method, url, init.redirect]),
    [
      ['GET', 'https://api.github.com/repos/example-owner/example-repo/installation', 'error'],
      ['POST', 'https://api.github.com/app/installations/75/access_tokens', 'error'],
      ['POST', 'https://api.github.com/graphql', 'error'],
      ['POST', 'https://api.github.com/graphql', 'error'],
      ['POST', 'https://api.github.com/graphql', 'error'],
    ],
  );
  assert.deepEqual(JSON.parse(String(calls[1]!.init.body)), { repositories: ['example-repo'] });
  const authorization = calls.map(({ init }) => new Headers(init.headers).get('authorization'));
  assert.ok(authorization.slice(2).every((value) => value === 'Bearer ' + token));
  assert.equal(authorization[0], authorization[1]);

  // Independent oracle: verify the actual wire signature with only the public key.
  const match = /^Bearer ([^.]+)\.([^.]+)\.([^.]+)$/u.exec(authorization[0]!);
  assert.ok(match);
  const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString());
  assert.equal(decode(match[1]!).alg, 'RS256');
  const claims = decode(match[2]!);
  assert.equal(claims.iss, '38');
  const seconds = now().getTime() / 1000;
  assert.ok(claims.iat <= seconds && claims.exp > seconds && claims.exp <= seconds + 600);
  const signature = Buffer.from(match[3]!, 'base64url');
  const valid = (payload: string) =>
    verify('sha256', Buffer.from(match[1] + '.' + payload), publicKey, signature);
  assert.ok(valid(match[2]!));
  assert.ok(!valid(Buffer.from(JSON.stringify({ ...claims, iss: '39' })).toString('base64url')));

  assert.equal(await githubOrder(vcs, REPOSITORY, 7), 'Order\n\nOne\nTwo');

  const invalidLookups: InstallationRecord[] = [
    { ...installation, app_id: 39 },
    { ...installation, app_slug: 'typed[bot]' },
    { ...installation, id: 0 },
    { ...installation, suspended_at: '2026-05-02T09:00:00Z' },
    installationFields,
  ];
  for (lookup of invalidLookups) {
    calls.length = 0;
    await assert.rejects(githubAppVcs(options), { reason: 'invalid_record' });
    assert.deepEqual(
      calls.map(({ url, init }) => [init.method, url]),
      [['GET', 'https://api.github.com/repos/example-owner/example-repo/installation']],
    );
  }
  lookup = installation;
  for (login of ['example-dev', 'example-dev[Bot]', 'other[bot]', 'example-dev[bot][bot]']) {
    calls.length = 0;
    await assert.rejects(githubAppVcs(options), { reason: 'invalid_record' });
    assert.equal(calls.length, 3);
  }
  login = 'example-dev[bot]';
  grant = { ...issued, expires_at: now().toISOString() };
  await assert.rejects(githubAppVcs(options), { reason: 'invalid_record' });
});
