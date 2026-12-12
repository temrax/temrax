import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { parseRouterJobRecord } from '@temrax/schema/router-job-record';
import { parseWorkResult } from '@temrax/schema/work-result';
import { workFixtures } from '../../../router/test/support/work.ts';
import { writer } from '../../../router/test/support/work-client.ts';
import { run } from '../../src/cli.ts';
import { type Host } from '../../src/host.ts';
import { placesOf } from '../../src/places.ts';
import { makeHost } from './world.ts';

export function project() {
  const profile = {
    id: 'first',
    provider: 'openai',
    family: 'example',
    model: 'example-model',
    effort: 'high',
  };
  return {
    schemaVersion: 7,
    models: [profile, { ...profile, id: 'second', model: 'other' }],
    router: { assignments: [{ role: 'build', profiles: ['first', 'second'] }] },
    security: {
      providerData: [
        { provider: 'openai', operations: ['work'], sides: ['candidate'], attachments: false },
      ],
    },
    work: { roles: ['build'], maxConcurrentTurns: 1, timeoutMs: 120000 },
  };
}

const defaultConfig = JSON.stringify(project());
const { workFixture, removeWorkFixtures } = workFixtures((f) => {
  writeFileSync(join(f.main, 'temrax.config.json'), defaultConfig);
  f.git('add', 'temrax.config.json');
  f.git('commit', '-m', 'Configure the project');
  return writer(f).home;
});
export { removeWorkFixtures };

export function workCommand(t: TestContext, config: unknown = project(), marked = true) {
  const f = workFixture();
  const { host } = makeHost(t, marked ? ['openai'] : null);
  const client = writer(f);
  const configured = JSON.stringify(config);
  if (configured !== defaultConfig) {
    // Replace only this copy's configuration commit. Its parent has no configuration.
    writeFileSync(join(f.tree, 'temrax.config.json'), configured);
    f.git('commit', '--amend', '--no-edit', '--', 'temrax.config.json');
    f.base = f.git('rev-parse', 'HEAD');
  }
  // A different project on disk must never supply authority.
  writeFileSync(join(f.tree, 'temrax.config.json'), defaultConfig);
  const options: Record<string, string> = {
    '--operation': 'work',
    '--repository': f.main,
    '--worktree': f.tree,
    '--base': f.base,
    '--role': 'build',
    '--delivery': 'D1',
    '--git': f.request().git,
    '--codex': client.executable,
    '--codex-home': client.home,
  };
  const announced: string[] = [];
  const environment: Record<string, string> = {};
  async function invoke(overrides: Record<string, string> = {}, brief = 'write', caller = host) {
    const prompt = join(f.root, randomUUID());
    writeFileSync(prompt, brief);
    const args = Object.entries({ ...options, '--prompt-file': prompt, ...overrides }).flat();
    const lines: string[] = [];
    const commandHost: Host = {
      ...caller,
      environment: {
        ...caller.environment,
        ...f.request().environment,
        HOME: caller.home,
        USERPROFILE: caller.home,
        ...environment,
      },
      write: (line) => lines.push(line),
      output: (_channel, bytes) => announced.push(Buffer.from(bytes).toString('utf8').trim()),
    };
    const exit = await run(['route', ...args], commandHost);
    assert.equal(lines.length, 1);
    const summary = JSON.parse(lines[0]!);
    assert.equal(summary.exit, exit);
    return summary;
  }
  function result(summary: { result: string; job: string; probeRecord: string; exit: number }) {
    assert.ok(summary.result, JSON.stringify(summary));
    const text = readFileSync(summary.result, 'utf8');
    const record = parseRouterJobRecord(readFileSync(summary.probeRecord, 'utf8'));
    assert.equal(record.job, summary.job);
    assert.equal(record.result, createHash('sha256').update(text).digest('hex'));
    assert.deepEqual(record.attempts, [
      { profile: 'first', channel: 'codex-cli', billing: 'subscription' },
    ]);
    assert.deepEqual(record.switches, []);
    const saved = parseWorkResult(text);
    assert.equal(saved.job, summary.job);
    assert.equal(saved.attempts[0]!.model, 'example-model');
    assert.equal(saved.attempts[0]!.effort, 'high');
    assert.equal(saved.attempts[0]!.amountPaidUsd, null);
    return saved;
  }
  function secondTree() {
    const other = join(f.root, 'other');
    f.git('worktree', 'add', '-b', 'codex/other', other, f.base);
    return other;
  }
  return {
    f,
    host,
    client,
    options,
    environment,
    invoke,
    result,
    announced,
    secondTree,
    jobDirectory: (job: string) => join(placesOf(host.home).state, 'work', 'v1', 'jobs', job),
  };
}
