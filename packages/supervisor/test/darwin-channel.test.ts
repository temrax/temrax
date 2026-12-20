import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { dirname } from 'node:path';
import { test } from 'node:test';
import { syntheticHome, workPair } from './support/work-root.ts';
import { openChannel } from '../src/darwin/channel.ts';

async function collect(socket: Socket) {
  const bytes: Buffer[] = [];
  for await (const chunk of socket) bytes.push(chunk as Buffer);
  return Buffer.concat(bytes);
}

const listen = () =>
  openChannel(randomUUID(), { executable: '/tool', cwd: '/folder', args: [] }, {});
const options = { skip: process.platform === 'win32', timeout: 10000 };
test('a socket only listens below a checked private root', options, async (t) => {
  await workPair(
    t,
    async (root) => {
      const channel = await listen();
      try {
        assert.equal(dirname(dirname(channel.path)), root);
      } finally {
        channel.abort();
      }
    },
    async () => {
      await assert.rejects(listen());
    },
  );
});

for (const size of [103, 104])
  test('socket path with ' + size + ' bytes', options, async (t) => {
    const suffix = '/.temrax/state/tmp/io-XXXXXX/io';
    const { root } = syntheticHome(t, size - Buffer.byteLength(suffix));
    if (size === 104) await assert.rejects(listen(), /private-channel-unavailable/u);
    else {
      const channel = await listen();
      try {
        assert.equal(Buffer.byteLength(channel.path), 103);
      } finally {
        channel.abort();
      }
    }
    assert.deepEqual(readdirSync(root), []);
  });

test(
  'one local connection per descriptor, split greeting, exact input and no job files',
  options,
  async (t) => {
    syntheticHome(t);
    const token = randomUUID();
    let closed = 0;
    const received = { stdout: '', stderr: '' };
    const finished = Promise.withResolvers<void>();
    const channel = await openChannel(
      token,
      {
        executable: '/tool',
        cwd: '/folder',
        args: ['a b', '', 'c'],
        input: 'stdin\n',
        capture: {
          output: (name, bytes) => {
            received[name] += bytes.toString();
          },
          closed: () => {
            closed++;
            finished.resolve();
          },
        },
      },
      { LANG: 'C' },
    );
    t.after(() => channel.abort());
    assert.deepEqual(readdirSync(dirname(channel.path)), ['io']);
    async function peer(greeting: string) {
      const socket = connect(channel.path);
      await once(socket, 'connect');
      socket.write(greeting);
      return socket;
    }
    assert.equal((await collect(await peer(randomUUID() + '0'))).length, 0);
    const partial = collect(await peer(token.slice(0, 7)));
    const input = await peer(token.slice(0, 7));
    input.write(token.slice(7) + '0');
    const bytes = await collect(input);
    const fields = 'LANG=C\0\0/folder\0/tool\0a b\0\0c\0';
    assert.equal(bytes.readUInt32BE(), Buffer.byteLength(fields));
    assert.equal(bytes.subarray(4).toString(), fields + 'stdin\n');
    assert.equal((await collect(await peer(token + '0'))).length, 0);
    const err = await peer(token + '2error');
    const out = await peer(token + '1');
    err.end();
    out.end('result');
    await finished.promise;
    assert.equal((await partial).length, 0);
    channel.abort();
    assert.equal(closed, 1);
    assert.deepEqual(received, { stdout: 'result', stderr: 'error' });
    assert.ok(!existsSync(dirname(channel.path)));
  },
);

test(
  'abort without a complete greeting releases no bytes and closes capture once',
  options,
  async (t) => {
    let closed = 0;
    syntheticHome(t);
    const token = randomUUID();
    const channel = await openChannel(
      token,
      {
        executable: '/tool',
        cwd: '/folder',
        args: [],
        input: 'private',
        capture: {
          output: () => assert.fail('output before binding'),
          closed: () => {
            closed++;
          },
        },
      },
      {},
    );
    t.after(() => channel.abort());
    const socket = connect(channel.path);
    await once(socket, 'connect');
    const pending = collect(socket);
    channel.abort();
    channel.abort();
    assert.equal((await pending).length, 0);
    assert.equal(closed, 1);
    assert.ok(!existsSync(dirname(channel.path)));
  },
);
