// The GH calls have recorded answers. Git history, plan approval, stack, receipts and
// verification are real. The same assignment must fail without the publication receipt.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { GitHubRunner } from '@temrax/vcs-github';
import team from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import example from '../../schema/test/fixtures/verify-v1/aggregate-assignment.json' with { type: 'json' };
import { toyRepository } from '../../verify/test/support/world.ts';
import { githubAggregate } from '../src/aggregate-github.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { APPROVE, CONTRACT, PROJECT } from './support/verify.ts';
import { makeHost } from './support/world.ts';

test('aggregate-ci requires the published bytes and advances exactly the acquired remote tip on checked green', async (t) => {
  const world = makeHost(t);
  const toy = toyRepository(t, {
    ...PROJECT,
    'temrax.config.json': JSON.stringify({
      schemaVersion: 5,
      ...team,
      evidence: { collection: { recommendAfter: 2 } },
    }),
  });
  toy.run('config', 'temrax.account', 'toy-architect');
  const base = toy.run('rev-parse', 'HEAD');
  const text = JSON.stringify({ ...example, initialBase: base, scope: 'repository' });
  const digest = createHash('sha256').update(text).digest('hex');
  const commit = toy.commit({ '.github/temrax/aggregate-assignment.json': text });
  const head = toy.commit({ 'src/a.ts': 'export const a = 1;\n' });
  const contract = join(world.root, 'contract.json');
  writeFileSync(contract, JSON.stringify(CONTRACT));
  const shared = ['--repository', toy.repository, '--contract', contract];
  const reply = () => JSON.parse(world.lines.at(-1)!);
  assert.equal(
    await run(['verify', 'approve', ...shared, '--base', base, ...APPROVE], world.host),
    0,
    world.lines.at(-1),
  );
  const command = ['verify', 'aggregate-ci', ...shared, '--approval', reply().approval];
  const repository = { full_name: 'example/project' };
  const common = { head_branch: 'main', repository, head_repository: repository, run_attempt: 1 };
  const active = { status: 'in_progress', head_sha: head };
  const success = { status: 'completed', conclusion: 'success', head_sha: base };
  const actor = { login: 'Toy-Owner' };
  const ref = 'refs/heads/temrax-aggregate-marker';
  const lock = 'b'.repeat(40);
  const revisions: string[] = [];
  let remote: string | null = null;
  const idle = 'c'.repeat(40);
  let receipt = 'published ' + commit + ' ' + '0'.repeat(64);
  function answer(path: string, body: any) {
    switch (path) {
      case 'branches/main':
        return { protected: true, name: 'main', commit: { sha: head } };
      case 'actions/runs/21':
        return {
          ...common,
          ...active,
          event: 'push',
          id: 21,
          path: '.github/workflows/aggregate.yml',
        };
      case 'actions/runs/21/attempts/1/jobs?per_page=100':
        return {
          jobs: [
            {
              ...active,
              run_id: 21,
              run_attempt: 1,
              id: 42,
              name: 'aggregate',
              runner_name: 'example',
            },
          ],
        };
      case 'rules/branches/temrax-aggregate-marker':
        return ['creation', 'update', 'non_fast_forward', 'deletion'].map((type) => ({
          type,
          ruleset_id: 3,
        }));
      case 'rulesets/3':
        return {
          id: 3,
          enforcement: 'active',
          target: 'branch',
          name: 'temrax-aggregate-writer',
          bypass_actors: [{ actor_type: 'Integration', actor_id: 4, bypass_mode: 'always' }],
        };
      case 'git/matching-refs/heads/temrax-aggregate-marker':
        return remote ? [{ ref, object: { type: 'commit', sha: remote } }] : [];
      case 'contents/marker?ref=' + idle: {
        const bytes = Buffer.from(revisions[1]!);
        return {
          path: 'marker',
          type: 'file',
          size: bytes.length,
          encoding: 'base64',
          content: bytes.toString('base64'),
        };
      }
      case 'actions/workflows/publish-aggregate.yml/runs?event=workflow_dispatch&status=success&head_sha=' +
        base:
        return {
          workflow_runs: [
            {
              ...common,
              ...success,
              id: 13,
              actor,
              triggering_actor: actor,
              event: 'workflow_dispatch',
              path: '.github/workflows/publish-aggregate.yml',
            },
          ],
        };
      case 'actions/runs/13/attempts/1/jobs?per_page=100':
        return { jobs: [{ ...success, id: 14, run_id: 13, run_attempt: 1, name: receipt }] };
      case 'git/trees':
        revisions.push(body.tree[0].content);
        return { sha: 'a'.repeat(40) };
      case 'git/commits':
        assert.deepEqual(body.parents, []);
        return { sha: lock };
      case 'git/refs':
        assert.deepEqual(body, { ref, sha: lock });
        remote = lock;
        return { ref, object: { sha: lock } };
      case 'graphql': {
        const input = body.variables.input;
        if (input.expectedHeadOid !== remote) return { errors: [{ message: 'stale head' }] };
        assert.equal(input.expectedHeadOid, lock);
        assert.equal(input.branch.branchName, 'temrax-aggregate-marker');
        revisions.push(Buffer.from(input.fileChanges.additions[0].contents, 'base64').toString());
        remote = idle;
        return { data: { createCommitOnBranch: { commit: { oid: idle } } } };
      }
      default:
        throw new Error('unexpected platform call');
    }
  }
  const runner: GitHubRunner = {
    async run(args, input) {
      const path = args[3]!.replace('repos/example/project/', '');
      const result = answer(path, input && JSON.parse(Buffer.from(input).toString()));
      return { exit: 0, stdout: Buffer.from(JSON.stringify(result)) };
    },
  };
  const host = {
    ...world.host,
    github: () => runner,
    now: () => new Date('2026-02-01T00:00:00Z'),
    environment: {
      ...world.host.environment,
      GITHUB_REPOSITORY: repository.full_name,
      GITHUB_REF: 'refs/heads/main',
      GITHUB_SHA: head,
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'aggregate',
      GITHUB_RUN_ID: '21',
      GITHUB_RUN_ATTEMPT: '1',
      RUNNER_NAME: 'example',
    },
  };
  assert.equal(await run(command, world.host), EXIT.domainBlocked);
  assert.equal(reply().reason, 'aggregate_context_invalid');
  assert.equal(await run(command, host), EXIT.domainBlocked);
  assert.equal(reply().reason, 'assignment_invalid');
  assert.deepEqual(revisions, []);
  receipt = 'published ' + commit + ' ' + digest;
  const exit = await run(command, host);
  assert.equal(exit, EXIT.passed, world.lines.at(-1));
  assert.equal(reply().lastGreen, head);
  assert.match(reply().green, /^[0-9a-f]{64}$/u);
  assert.equal(revisions.length, 2);
  const [acquired, released] = revisions.map((value) => JSON.parse(value));
  assert.deepEqual(
    [acquired.schemaVersion, acquired.start, acquired.running.assignment, acquired.running.job],
    [2, base, digest, '42'],
  );
  assert.deepEqual(
    [released.revision, released.running, released.lastGreen, released.start],
    [2, null, head, head],
  );

  // A later contender reads an existing marker. Even an identical file at
  // another tip must lose the comparison on the original commit.
  const { markers } = githubAggregate(runner, host.environment, 'github.com');
  const before = await markers.read();
  assert.equal(before, revisions[1]);
  remote = 'd'.repeat(40);
  assert.equal(await markers.compareAndSet(before, revisions[0]!), false);
  assert.equal(revisions.length, 2);
});
