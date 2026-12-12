import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { run } from '../src/cli.ts';
import { doctorOutcome } from '../src/doctor-environment.ts';
import { roleListCheck } from '../src/doctor-review.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { apiHost, PROMPT, reviewOnly, setup } from './support/review.ts';
import { gitPath } from './support/world.ts';

const settings = reviewOnly('required');
const project = { ...settings, schemaVersion: 7, work: { roles: ['qa-check'] } };

// The two roles share a profile, a release and an explicit family policy. Count every
// request at the receiver, including input counts, independently of the CLI's answer.
test('only the read role can reach the provider', compiledToyOptions(), async (t) => {
  const pull = await setup(t, 'VERDICT: APPROVE', { config: project });
  const { world } = pull;
  const api = apiHost(world, () => 'VERDICT: APPROVE');
  const requests: string[] = [];
  const host: Host = {
    ...api,
    transport(url, init) {
      requests.push(url);
      return api.transport(url, init);
    },
  };
  const result = join(world.root, 'result.json');
  const prompt = world.file('prompt.txt', PROMPT);
  const route = (operation: string, role: string, ...extra: string[]) => [
    'route',
    '--operation',
    operation,
    '--role',
    role,
    '--repository',
    world.repository,
    '--base',
    world.base,
    '--candidate',
    world.candidate,
    '--git',
    gitPath(),
    '--prompt-file',
    prompt,
    '--result',
    result,
    ...extra,
  ];
  // Each configuration reserves a different role. Neither can undo the other.
  world.file('temrax.config.json', JSON.stringify({ ...project, work: { roles: ['qa-other'] } }));
  const installed = ['--config-dir', world.root];
  for (const args of [
    route('review', 'qa-check'),
    route('role', 'qa-check'),
    route('review', 'qa-check', ...installed),
    route('role', 'qa-other', ...installed),
    pull.args('run', ['--role', 'qa-check', '--route', 'api-first']),
  ]) {
    assert.equal(await run(args, host), EXIT.refused);
    assert.equal(pull.lastLine().refusal, 'role_unassigned');
    assert.deepEqual(requests, []);
    assert.deepEqual(pull.stub.calls(), []);
    assert.equal(existsSync(result), false);
  }
  assert.equal(await run(route('review', 'qa-other'), host), EXIT.passed);
  assert.equal(requests.filter((url) => url.endsWith('/responses')).length, 1);
});

test('doctor ignores both workers but reports a missing review policy under version 7', async () => {
  const review = settings.review.familyPolicy[0]!;
  for (const present of [true, false]) {
    const config = resolveConfig({
      project: JSON.stringify({
        ...project,
        work: { roles: ['qa-check', 'qa-other'] },
        review: { familyPolicy: present ? [review] : [] },
      }),
    });
    const steps: string[] = [];
    const check = roleListCheck('review.roles', config, steps);
    const { exit } = await doctorOutcome([check], [config], { launcher: 'native' }, []);
    assert.equal(exit, present ? EXIT.passed : EXIT.domainBlocked);
    assert.equal(check.reason, present ? null : 'role_entries_skipped');
    assert.equal(steps.length, present ? 0 : 1);
    assert.deepEqual(
      check.detail.roles,
      present ? 1 : [{ role: 'code-review', policy: null, skipped: ['claude-review'] }],
    );
  }
});
