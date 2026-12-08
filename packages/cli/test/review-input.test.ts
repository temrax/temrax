// What `temrax review` reads from its caller and from its job: the author declaration file read
// exactly, the option forms, and the read profile of a job from the adapters its attempts ran on.
import assert from 'node:assert/strict';
import test from 'node:test';
import { jobReadProfile } from '../src/job-run.ts';
import { CliRefusal } from '../src/outcome.ts';
import {
  identifier,
  parseAuthors,
  pullRequestNumber,
  repositoryName,
} from '../src/review-input.ts';

const HEAD = 'a'.repeat(40);
const entry = { kind: 'author', family: 'gpt', model: 'gpt-example-1' };
const refused = (code: string) => (error: unknown) =>
  error instanceof CliRefusal && error.code === code;

test('the authors file is read exactly: the declared set passes, every other shape is refused', () => {
  assert.deepEqual(parseAuthors(JSON.stringify({ candidate: HEAD, entries: [entry] })), {
    candidate: HEAD,
    entries: [entry],
  });
  // Field order does not matter; the copy holds exactly the three fields.
  assert.deepEqual(
    parseAuthors('{"entries":[{"model":"m","family":"f","kind":"writer"}],"candidate":"x"}'),
    { candidate: 'x', entries: [{ kind: 'writer', family: 'f', model: 'm' }] },
  );
  const many = Array.from({ length: 64 }, () => entry);
  assert.equal(parseAuthors(JSON.stringify({ candidate: HEAD, entries: many })).entries.length, 64);
  for (const text of [
    null,
    '',
    'not json',
    '﻿{"candidate":"x","entries":[{"kind":"author","family":"f","model":"m"}]}',
    '[]',
    'null',
    JSON.stringify({ candidate: HEAD }),
    JSON.stringify({ candidate: HEAD, entries: [] }),
    JSON.stringify({ candidate: HEAD, entries: [...many, entry] }),
    JSON.stringify({ candidate: HEAD, entries: [entry], extra: 1 }),
    JSON.stringify({ candidate: 7, entries: [entry] }),
    JSON.stringify({ candidate: HEAD, entries: entry }),
    JSON.stringify({ candidate: HEAD, entries: [{ ...entry, note: 'x' }] }),
    JSON.stringify({ candidate: HEAD, entries: [{ kind: 'author', family: 'gpt' }] }),
    JSON.stringify({ candidate: HEAD, entries: [{ ...entry, model: 3 }] }),
    JSON.stringify({ candidate: HEAD, entries: [null] }),
    JSON.stringify({ candidate: HEAD, entries: [[entry]] }),
    // A duplicate key, a reserved key and a secret-shaped value are refused by the JSON reader.
    `{"candidate":"${HEAD}","candidate":"${HEAD}","entries":[]}`,
    `{"candidate":"${HEAD}","entries":[{"kind":"author","family":"f","model":"m","__proto__":{}}]}`,
    JSON.stringify({
      candidate: HEAD,
      // Put together at run time, so the file itself holds no key shape.
      entries: [{ ...entry, model: ['sk', 'abcdefghijklmnopqrstuvwx'].join('-') }],
    }),
    `{"candidate":"${HEAD}","entries":[${Array.from({ length: 2000 }, () => '{"kind":"a","family":"f","model":"m"}').join(',')}]}`,
  ])
    assert.throws(
      () => parseAuthors(text),
      refused('authors_unreadable'),
      String(text).slice(0, 60),
    );
});

test('options: a pull request number, a repository name and an identifier, or a refusal', () => {
  assert.equal(pullRequestNumber('7'), 7);
  assert.equal(pullRequestNumber('9007199254740991'), Number.MAX_SAFE_INTEGER);
  for (const value of ['0', '07', '-1', '1.0', '1e3', ' 7', '9007199254740992', ''])
    assert.throws(() => pullRequestNumber(value), refused('invalid_option'), value);
  assert.equal(repositoryName('owner/name'), 'owner/name');
  assert.equal(repositoryName('a.b-c_d/e/f'), 'a.b-c_d/e/f');
  for (const value of [
    '',
    '/name',
    'owner/',
    'owner//name',
    '.hidden/x',
    'own er/x',
    'x'.repeat(201),
  ])
    assert.throws(() => repositoryName(value), refused('invalid_option'), value);
  assert.equal(identifier('code-review', '--role'), 'code-review');
  for (const value of ['Code', '1role', '', 'a'.repeat(65), 'role.x'])
    assert.throws(() => identifier(value, '--role'), refused('invalid_option'), value);
});

test('a job is non-strict when any attempt ran on a non-strict adapter; otherwise strict', () => {
  const adapters = [
    { id: 'openai-agents-api' },
    { id: 'codex-cli', confinement: { kind: 'non-strict' as const, credentials: [] } },
    { id: 'claude-cli', confinement: { kind: 'strict' as const } },
  ];
  const attempts = (...channels: string[]) => ({
    attempts: channels.map((channel) => ({ channel })) as never,
  });
  assert.equal(jobReadProfile(attempts('codex-cli'), adapters), 'non-strict');
  assert.equal(jobReadProfile(attempts('openai-agents-api', 'codex-cli'), adapters), 'non-strict');
  assert.equal(jobReadProfile(attempts('codex-cli', 'claude-cli'), adapters), 'non-strict');
  assert.equal(jobReadProfile(attempts('openai-agents-api'), adapters), 'strict');
  assert.equal(jobReadProfile(attempts('claude-cli'), adapters), 'strict');
  assert.equal(jobReadProfile(attempts(), adapters), 'strict');
  // The same channel on a strict adapter is strict.
  assert.equal(
    jobReadProfile(attempts('codex-cli'), [{ id: 'codex-cli', confinement: { kind: 'strict' } }]),
    'strict',
  );
});
