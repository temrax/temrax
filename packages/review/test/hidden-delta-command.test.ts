// Exercise the real Git delta and stored verdicts through the local review command.
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../../cli/src/cli.ts';
import { EXIT } from '../../cli/src/outcome.ts';
import { apiHost, reviewOnly, setup, stored } from '../../cli/test/support/review.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';

test(
  'hidden file and folder refusals leave round two free for the visible repair',
  compiledToyOptions(),
  async (t) => {
    const config = reviewOnly('required');
    const providerData = config.security.providerData.map((entry) => ({
      ...entry,
      exclude: ['temrax.config.json'],
    }));
    const pull = await setup(t, 'VERDICT: APPROVE', {
      config: { ...config, security: { providerData } },
    });
    const src = join(pull.world.repository, 'src');
    const visible = join(src, 'a.ts');
    const hidden = join(src, 'sk-' + 'abcdefghijklmnop');
    const calls: string[] = [];
    const api = apiHost(pull.world, () => 'VERDICT: APPROVE');
    const review = () =>
      run(pull.args('run', ['--role', 'qa-check', '--route', 'api-first']), {
        ...api,
        transport: async (url, init) => {
          if (url.endsWith('/responses')) calls.push(String(init.body));
          return api.transport(url, init);
        },
      });
    const verdicts = () => stored(pull, 'refs/temrax/verdicts', 'verdict');
    mkdirSync(src, { recursive: true });
    writeFileSync(visible, 'export const a = 1;\n');
    // moveHead stages the complete working tree. Keep example.ts constant on later heads.
    const example = 'export const example = 3;\n';
    const first = await pull.moveHead(example);
    assert.equal(await review(), EXIT.passed);
    assert.equal(calls.length, 1);
    assert.equal(verdicts()[0]!.binding.head, first);

    const repair = 'export const a = 2;\n';
    for (const folder of [false, true]) {
      if (folder) mkdirSync(hidden);
      const added = folder ? join(hidden, 'x.ts') : hidden + '.ts';
      writeFileSync(added, 'export const helper = 1;\n');
      // Keep the importer's text visible to the reviewer.
      const suffix = folder ? '/x' : '';
      writeFileSync(visible, repair + `void import('./sk-' + 'abcdefghijklmnop${suffix}.js');\n`);
      await pull.moveHead(example);
      assert.equal(await review(), EXIT.jobBlocked);
      const line = pull.lastLine();
      assert.deepEqual([line.status, line.cause], ['job_blocked', 'view_incomplete']);
      assert.equal(calls.length, 1);
      assert.deepEqual(
        verdicts().map((v) => v.binding.head),
        [first],
      );
      rmSync(added);
    }

    writeFileSync(visible, repair);
    const last = await pull.moveHead(example);
    assert.equal(await review(), EXIT.passed);
    assert.equal(pull.lastLine().status, 'written');
    assert.equal(pull.lastLine().outcome, 'approve');
    assert.equal(calls.length, 2);
    assert.ok(calls[1]!.includes('Round 2. Head limit 2. This is a short check'));
    const records = verdicts();
    assert.equal(records.length, 2);
    assert.equal(records.find((v) => v.binding.assignment.round === 2)?.binding.head, last);
  },
);
