import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import { stackRequestDigest } from '@temrax/schema/stack-protocol';
import { HelperFailure, UnconfirmedEnd } from '@temrax/supervisor/execution';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { verifyWorld } from './support/verify.ts';

test(
  'a refused job folder is named at planning and still blocks recovery',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const world = verifyWorld(t);
    let denied = '';
    const execution: Host['execution'] = (slot) => {
      if (basename(slot) === 'adapter' && !denied) {
        denied = slot;
        mkdirSync(slot, { recursive: true });
        execFileSync(
          join(process.env.SystemRoot!, 'System32', 'icacls.exe'),
          [slot, '/grant', '*S-1-1-0:(W)'],
          { windowsHide: true },
        );
      }
      return world.host.execution(slot);
    };
    const verify = () => run(['verify', 'plan', ...world.shared()], { ...world.host, execution });
    assert.equal(await verify(), EXIT.domainBlocked);
    const first = world.line();
    assert.equal(first.reason, 'adapter_refused');
    assert.equal(first.detail.cause, 'owner-check');
    assert.ok(first.detail.hint.includes(denied));
    assert.match(first.detail.hint, /owner|permission/i);
    assert.ok(!first.detail.unknown?.length);
    assert.equal(await verify(), EXIT.refused);
    const second = world.line();
    assert.equal(second.refusal, 'end_unconfirmed');
    assert.ok(second.message.includes(denied));
    assert.match(second.message, /owner|permission/i);
  },
);

for (const cause of [
  'transport_failed',
  'invalid_json',
  'unavailable',
  'timeout',
  'unconfirmed',
  'unconfirmed-helper',
]) {
  test(
    'describe explains ' + cause + ' without blaming a changed path or leaking command output',
    async (t) => {
      const world = verifyWorld(t);
      const execution: Host['execution'] = (slot) => {
        if (basename(slot) !== 'adapter') return world.host.execution(slot);
        return async (cmd) => {
          if (cause === 'transport_failed') throw new Error('private fixture text');
          if (cause === 'unconfirmed') throw new UnconfirmedEnd();
          if (cause === 'timeout' || cause === 'unconfirmed-helper') {
            const timeout = new HelperFailure({
              outcome: 'helper_start_failed',
              evidence: 'no_record',
              policy: null,
              cause: {
                call: 'owner-check',
                executable: 'fixture',
                code: 'ETIMEDOUT',
                errno: null,
                status: null,
                signal: 'SIGTERM',
                detail: 'private fixture text',
              },
            });
            if (cause === 'unconfirmed-helper') throw new UnconfirmedEnd(timeout.record);
            throw timeout;
          }
          const stdout =
            cause === 'unavailable'
              ? JSON.stringify({
                  protocol: 'temrax-stack',
                  version: 1,
                  operation: 'describe',
                  request: stackRequestDigest(cmd.input),
                  outcome: 'refused',
                  reason: 'unavailable',
                })
              : 'private fixture text';
          return {
            started: true,
            code: 0,
            confirmedEnd: true,
            stdout,
            stderr: '',
            aborted: false,
            expired: false,
          };
        };
      };
      assert.equal(
        await run(['verify', 'plan', ...world.shared()], { ...world.host, execution }),
        EXIT.domainBlocked,
      );
      const answer = world.line();
      assert.equal(answer.reason, 'adapter_refused');
      if (cause === 'unconfirmed' || cause === 'unconfirmed-helper') {
        assert.equal(answer.detail.cause, 'end_unconfirmed');
        assert.equal(
          answer.detail.helper,
          cause === 'unconfirmed-helper' ? 'helper_start_failed' : undefined,
        );
        assert.match(answer.detail.hint, /could not confirm/i);
        assert.doesNotMatch(answer.detail.hint, /try again|run the command again/i);
      } else assert.equal(answer.detail.cause, cause === 'timeout' ? 'helper_start_failed' : cause);
      assert.ok(answer.detail.hint?.length);
      if (cause === 'timeout') {
        assert.match(answer.detail.hint, /time/i);
        assert.doesNotMatch(answer.detail.hint, /owner|permission/i);
      }
      assert.doesNotMatch(JSON.stringify(answer), /private fixture text|a\.test\.mjs/);
      if (cause === 'transport_failed')
        assert.equal(await run(['verify', 'plan', ...world.shared()], world.host), EXIT.passed);
    },
  );
}
