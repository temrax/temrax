import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { after } from 'node:test';
import { STATE_FORMAT } from '@temrax/router';
import { parseRouterJobRecord } from '@temrax/schema/router-job-record';
import { parseWorkResult } from '@temrax/schema/work-result';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { command } from './support/work-route-agy.ts';
import { removeWorkFixtures } from './support/work.ts';

after(removeWorkFixtures);

test(
  'the matching writer commits twice and bills only the new tokens',
  compiledToyOptions(),
  async (t) => {
    const c = command(t);
    const first = await c.invoke('write');
    assert.equal(first.exit, 0, JSON.stringify(first));
    const saved = parseWorkResult(readFileSync(first.result, 'utf8'));
    assert.ok(saved.conversation);
    assert.equal(c.f.git('show', 'HEAD:original'), 'first');
    const second = await c.invoke('continue', { '--conversation': saved.conversation });
    assert.equal(second.exit, 0, JSON.stringify(second));
    assert.equal(c.f.git('show', 'HEAD:original'), 'second');
    assert.equal(c.f.git('rev-parse', 'HEAD^^'), c.f.base);
    const attempt = parseWorkResult(readFileSync(second.result, 'utf8')).attempts[0]!;
    assert.deepEqual(attempt.usage, { inputTokens: 300, outputTokens: 50 });
    // The second turn alone has 200 fresh tokens at the upper rate, 100 cache reads and 50 output.
    assert.ok(
      Math.abs(attempt.apiEquivalentCostUsd! - (200 * 3.75 + 100 * 0.15 + 50 * 15) / 1_000_000) <
        1e-10,
    );
    assert.equal(attempt.amountPaidUsd, null);
    assert.equal(attempt.channel, 'agy-cli');
    assert.deepEqual(parseRouterJobRecord(readFileSync(second.probeRecord, 'utf8')).attempts, [
      { profile: 'first', channel: 'agy-cli', billing: 'subscription' },
    ]);
    const calls = c.client.calls();
    assert.deepEqual(
      calls.map((call) => call.args[0]),
      ['login', '-p', 'login', '-p'],
    );
    for (const call of [calls[1]!, calls[3]!]) {
      const { args } = call;
      const { content } = (JSON.parse(call.input) as { message: { content: string } }).message;
      assert.ok(content.trimEnd().endsWith(STATE_FORMAT.trimEnd()), content);
      for (const value of [
        '--sandbox',
        '--print-timeout',
        '--disable-slash-commands',
        '--settings',
      ])
        assert.ok(args.includes(value));
      assert.equal(args[args.indexOf('--model') + 1], 'gemini-4-neon-high');
      assert.equal(args[args.indexOf('--mode') + 1], 'accept-edits');
      const { settings } = call as unknown as { settings: Record<string, unknown> };
      assert.deepEqual(settings, {
        toolPermission: 'proceed-in-sandbox',
        allowNonWorkspaceAccess: false,
        enableTerminalSandbox: true,
        modelProvider: '',
        useG1Credits: false,
        permissions: {
          allow: [],
          ask: [],
          deny: [
            'read_url(*)',
            'execute_url(*)',
            'download_url(*)',
            'mcp(*)',
            'read_file(' + c.deny + ')',
          ],
        },
      });
    }
    assert.equal(calls[3]!.args[calls[3]!.args.indexOf('--conversation') + 1], saved.conversation);
  },
);
