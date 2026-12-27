import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeContractChoice } from '@temrax/gate';
import { baseConfiguration } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { storeQa } from '../src/qa.ts';
import { roleResult } from '../../gate/test/support/world.ts';
import { entry, queueAnswer } from '../../vcs-github/test/support/queue-world.ts';
import { ok } from '../../vcs-github/test/support/world.ts';
import { git, queueWorld, NAME, PULL } from './support/queue-run-world.ts';
import { orderHash, updatedEvidence } from './support/qa-order.ts';
import { gitPath } from './support/world.ts';

test('queue judgement requires readable, matching pull text even after publication', async (t) => {
  await checkQueue(t, '0f1b8207d6dad3e0a0ffc437c6c8d30a4faf026fae84885dccb2d37203be968c', [
    ['BODY-MARK one\r\nBODY-MARK two \r\n\r\n', []],
    ['BODY-MARK one\nBODY-MARK three', ['record_stale']],
    [null, ['qa_order_unreadable']],
  ]);
});

test('the queue counts the published QA record after an evidence edit', async (t) => {
  await checkQueue(t, orderHash, [[updatedEvidence, []]]);
});

for (const kind of ['neighbour', 'judged', 'unknown'] as const)
  test(
    'the queue ' +
      (kind === 'neighbour' ? 'keeps' : 'blocks') +
      ' a published QA plan behind the queue base on a ' +
      kind +
      ' move (S4)',
    async (t) => {
      const q = await queueWorld(t, true);
      const planBase = q.base;
      const body = 'finished\nPLAN-MARK';
      const original = roleResult({
        repository: NAME,
        pullRequest: PULL,
        base: kind === 'unknown' ? 'f'.repeat(40) : planBase,
        head: kind === 'unknown' ? 'f'.repeat(40) : planBase,
      });
      const digest = await storeQa(
        { repository: q.remote, git: gitPath() },
        {
          ...original,
          binding: {
            ...original.binding,
            request: orderHash,
            diff: createHash('sha256').update(body).digest('hex'),
          },
        },
        body,
      );
      const work = join(q.world.root, 'work');
      git(work, ['checkout', '--quiet', '--detach', planBase]);
      if (kind === 'neighbour' || kind === 'unknown') {
        writeFileSync(join(work, 'src/neighbour.ts'), 'export const neighbour = 1;\n');
      } else {
        writeFileSync(join(work, 'src/a.ts'), 'export const a = 3;\n');
      }
      git(work, ['add', '--all']);
      git(work, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Advance main']);
      const queueBase = git(work, ['rev-parse', 'HEAD']);
      let head = q.head;
      if (kind === 'judged') {
        writeFileSync(join(work, 'src/a.ts'), 'export const a = 4;\n');
        git(work, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--all', '-m', 'Rebased']);
        head = git(work, ['rev-parse', 'HEAD']);
        const records = { repository: q.remote, git: gitPath() };
        const config = (await baseConfiguration(records, planBase)).config;
        const chosen = await writeContractChoice(records, config, {
          repository: NAME,
          pullRequest: PULL,
          head,
          contract: q.contract,
        });
        assert.equal(chosen.status, 'written');
      }
      const tree = git(work, ['merge-tree', '--write-tree', queueBase, head]).split('\n')[0]!;
      const group = git(work, ['commit-tree', tree, '-p', queueBase, '-m', `Delivery (#${PULL})`]);
      git(work, [
        'push',
        '--quiet',
        '--force',
        q.remote,
        `${queueBase}:refs/heads/main`,
        `${head}:refs/pull/${PULL}/head`,
        `${group}:refs/heads/gh-readonly-queue/main/pr-${PULL}-${queueBase}`,
      ]);
      const answer = () =>
        ok(
          queueAnswer(
            [
              entry({
                group: { commit: group, parents: [queueBase] },
                base: queueBase,
                pull: { number: PULL, head },
              }),
            ],
            queueBase,
          ),
        );
      const { host, github } = q.hostWith(answer);
      const client: typeof host = {
        ...host,
        github: () => ({
          run: async (args, input, limit) => {
            if (args[3] === 'repos/' + NAME + '/pulls/7') {
              return {
                exit: 0,
                stdout: Buffer.from(
                  JSON.stringify({ title: 'V9.9 TITLE-MARK', body: updatedEvidence }),
                ),
              };
            }
            return github.runner.run(args, input, limit);
          },
        }),
      };
      const out = join(q.world.root, 's4-' + kind);
      await run(q.args({ '--base': queueBase, '--group': group, '--out': out }), client);
      const line = q.last();
      const qaReasons = line.decision.reasons
        .filter((r: { role: string }) => r.role === 'qa')
        .map((r: { code: string }) => r.code);
      if (kind === 'neighbour') {
        assert.deepEqual(qaReasons, [], JSON.stringify(line));
        const file = JSON.parse(readFileSync(join(out, 'decision.json'), 'utf8'));
        assert.deepEqual(file.inputs.results, [digest]);
      } else {
        assert.deepEqual(
          qaReasons,
          [kind === 'unknown' ? 'validity_unknown' : 'record_stale'],
          JSON.stringify(line),
        );
        assert.match(line.decision.decision, /block/u);
      }
    },
  );

async function checkQueue(t: TestContext, request: string, cases: [string | null, string[]][]) {
  const q = await queueWorld(t, true);
  const { host, github } = q.hostWith(q.current);
  const original = roleResult({ repository: NAME, pullRequest: PULL, base: q.base, head: q.base });
  const body = 'finished\nPLAN-MARK';
  const digest = await storeQa(
    { repository: q.remote, git: gitPath() },
    {
      ...original,
      binding: {
        ...original.binding,
        request,
        diff: createHash('sha256').update(body).digest('hex'),
      },
    },
    body,
  );
  for (const [text, expected] of cases) {
    let reads = 0;
    const client: typeof host = {
      ...host,
      github: () => ({
        run: async (args, input, limit) => {
          if (args[3] === 'repos/' + NAME + '/pulls/7') {
            reads++;
            return {
              exit: 0,
              stdout: Buffer.from(
                JSON.stringify(text === null ? {} : { title: 'V9.9 TITLE-MARK', body: text }),
              ),
            };
          }
          return github.runner.run(args, input, limit);
        },
      }),
    };
    const out = join(q.world.root, 'run-' + (expected[0] ?? 'current'));
    await run(q.args({ '--out': out }), client);
    const line = q.last();
    assert.ok(reads > 0, JSON.stringify(line));
    assert.deepEqual(
      line.decision.reasons
        .filter((r: { role: string }) => r.role === 'qa')
        .map((r: { code: string }) => r.code),
      expected,
    );
    if (expected.length) assert.match(line.decision.decision, /block/u);
    else {
      const file = JSON.parse(readFileSync(join(out, 'decision.json'), 'utf8'));
      assert.deepEqual(file.inputs.results, [digest]);
    }
  }
}
