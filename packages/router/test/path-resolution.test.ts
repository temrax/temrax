import '../../supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import childProcess from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { Frames, frame } from '../../supervisor/src/frames.ts';
import type { ProcessCommand } from '../src/providers/process.ts';
import { wslLauncher, registerLauncher } from '../src/launchers/index.ts';
import { codexCliProvider } from '../src/providers/codex-cli.ts';
import { UnconfirmedEnd } from '@temrax/supervisor/execution';
import { personalHost } from './support/personal-host.ts';
import { launcher, EXECUTABLE, WORKDIR, ran, codexStream, readLast } from './support/fixtures.ts';
import { readProfiles } from '../src/view/read-profile.ts';
import { releaseFor } from './support/view.ts';
import type { AttemptRequest } from '../src/types.ts';

const wsl = wslLauncher({
  executable: 'relative-invalid-transport',
  distribution: 'Fixture',
  node: '/node',
  bridge: '/bridge',
  slot: '/slot',
  codexHome: '/home',
});

test('slash UNC paths require conversion while Linux paths remain unchanged', async () => {
  assert.equal(await wsl.resolvePath('/fixture/private'), '/fixture/private');
  const backslash = String.fromCharCode(92);
  for (const prefix of ['//', '/' + backslash, backslash + '/', backslash + backslash]) {
    const path = prefix + 'wsl.localhost/Fixture/fixture/private';
    const profiles = readProfiles({ denyPaths: [path], allowedTools: [] }, []);
    assert.ok(profiles.codex?.deny.includes(path));
    await assert.rejects(wsl.resolvePath(profiles.denyPaths[0]!), /invalid-wsl-configuration/);
  }
});

for (const stop of ['abort', 'deadline'] as const) {
  test('stopped provider starts no path resolution: ' + stop, async () => {
    const abort = new AbortController();
    if (stop === 'abort') abort.abort();
    let paths = 0;
    const queue = launcher([]);
    const binding = registerLauncher({
      launch: queue.launch,
      location: 'wsl',
      resolvePath: async () => {
        paths++;
        throw new Error('unexpected-resolution');
      },
      modelEvidence: async () => null,
    });
    const adapter = codexCliProvider({
      personalHost: personalHost(),
      executable: EXECUTABLE,
      environment: {},
      ...binding,
    });
    const result = await adapter.attempt({
      operation: 'review',
      model: 'example-gpt-large',
      effort: 'high',
      prompt: '',
      credential: null,
      release: releaseFor(WORKDIR),
      signal: abort.signal,
      deadline: stop === 'deadline' ? Date.now() - 1 : undefined,
    });
    assert.equal(result.outcome, stop === 'abort' ? 'interrupted' : 'limit_exceeded');
    assert.equal(paths, 0);
    assert.equal(queue.commands.length, 0);
  });
}

for (const scenario of ['live', 'abort', 'deadline', 'unconfirmed'] as const) {
  test(
    'path resolution preserves job controls and stops before another path: ' + scenario,
    async (t) => {
      // A deny path that exists: the adapter refuses an attempt with a missing one
      // (codex-deny-paths.test.ts).
      const denied = mkdtempSync(join(tmpdir(), 'temrax-path-resolution-'));
      t.after(() => rmSync(denied, { recursive: true, force: true }));
      const abort = new AbortController();
      const request: AttemptRequest = {
        operation: 'review',
        model: 'example-gpt-large',
        effort: 'high',
        prompt: '',
        credential: null,
        release: releaseFor(WORKDIR),
        signal: abort.signal,
        deadline: Date.now() + 20000,
      };
      const release = request.release;
      const requestWithDeadline = {
        ...request,
        release: {
          ...release,
          profiles: {
            ...release.profiles,
            codex: {
              ...release.profiles.codex!,
              deny: [denied],
            },
          },
        },
      };
      let paths = 0;
      const queue = launcher([ran('Logged in using ChatGPT'), ran(codexStream('success'))]);
      const binding = registerLauncher({
        launch: queue.launch,
        location: 'wsl',
        resolvePath: async (path, controls) => {
          paths++;
          assert.equal(controls?.signal, abort.signal);
          assert.equal(controls?.deadline, request.deadline);
          if (scenario === 'abort' || scenario === 'unconfirmed') abort.abort();
          if (scenario === 'deadline') requestWithDeadline.deadline = Date.now() - 1;
          if (scenario === 'unconfirmed') throw new UnconfirmedEnd();
          return path;
        },
        modelEvidence: async () => ({
          model: request.model,
          effort: request.effort,
          commands: readLast(queue.commands),
        }),
      });
      const adapter = codexCliProvider({
        executable: EXECUTABLE,
        environment: {},
        personalHost: personalHost(),
        ...binding,
      });
      if (scenario === 'unconfirmed')
        await assert.rejects(adapter.attempt(requestWithDeadline), UnconfirmedEnd);
      else {
        const result = await adapter.attempt(requestWithDeadline);
        assert.equal(
          result.outcome,
          scenario === 'live'
            ? 'completed'
            : scenario === 'abort'
              ? 'interrupted'
              : 'limit_exceeded',
        );
      }
      assert.equal(paths, scenario === 'live' ? 2 : 1);
      assert.equal(queue.commands.length, scenario === 'live' ? 2 : 0);
    },
  );
}

// Exercise the real WSL framing/launcher path with a controlled transport, without a distribution.
// An unconfirmed transport is deliberately paired with an already-aborted caller.
for (const scenario of ['live', 'long-deadline', 'abort', 'deadline', 'unconfirmed'] as const) {
  test(
    'WSL conversions share cancellation and the earlier deadline: ' + scenario,
    { skip: process.platform !== 'win32' },
    async (t) => {
      const abort = new AbortController();
      const initial = Date.now();
      let now = initial;
      t.mock.method(Date, 'now', () => now);
      const deadline = initial + (scenario === 'long-deadline' ? 60000 : 10000);
      const commands: ProcessCommand[] = [];
      let cancellations = 0;
      const host = 'C:/fixture/private';
      const binding = wslLauncher({
        executable: 'C:/fixture/wsl.exe',
        distribution: 'Fixture',
        node: '/node',
        bridge: '/bridge',
        slot: '/slot',
        codexHome: '/home',
      });
      t.mock.method(childProcess, 'spawn', () => {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
        });
        const frames = new Frames();
        child.stdin.on('data', (bytes: Buffer) => {
          for (const item of frames.push(bytes)) {
            const request = item as { id: string; type: string; command: ProcessCommand };
            if (request.type === 'cancel') cancellations++;
            if (request.type !== 'request') continue;
            commands.push(request.command);
            queueMicrotask(() => {
              if (scenario === 'abort' || scenario === 'unconfirmed') abort.abort();
              if (scenario === 'deadline') now = deadline;
              if (scenario === 'unconfirmed') child.stderr.write('fixture transport failure');
              const result = {
                ticket: { slot: '/slot', generation: commands.length, token: randomUUID() },
                terminal: {
                  state: 'confirmed-end',
                  root: { pid: 1, created: randomUUID() + ':1' },
                  exitCode: 0,
                  output: 'complete',
                  lostBytes: 0,
                },
                started: true,
                code: 0,
                stdout: Buffer.from(
                  (commands.length === 1 ? '/fixture/private' : host) + '\n',
                ).toString('base64'),
                stderr: '',
                aborted: scenario === 'abort',
                expired: scenario === 'deadline',
                confirmedEnd: true,
              };
              child.stdout.write(frame({ id: request.id, type: 'terminal', result }));
              child.emit('close', 0);
            });
          }
        });
        return child;
      });
      syncBuiltinESMExports();
      try {
        const pending = binding.resolvePath(host, { signal: abort.signal, deadline });
        if (scenario === 'live' || scenario === 'long-deadline')
          assert.equal(await pending, '/fixture/private');
        else if (scenario === 'unconfirmed') await assert.rejects(pending, UnconfirmedEnd);
        else await assert.rejects(pending, /path-resolution-stopped/);
        assert.equal(commands.length, scenario === 'live' || scenario === 'long-deadline' ? 2 : 1);
        assert.equal(cancellations, scenario === 'abort' || scenario === 'unconfirmed' ? 1 : 0);
        for (const command of commands)
          assert.equal(command.deadline, Math.min(initial + 15000, deadline));
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      }
    },
  );
}
