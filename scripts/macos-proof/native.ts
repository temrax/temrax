// Component checks only. The independent host probe and ps decide what is still alive.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openChannel } from '../../packages/supervisor/src/darwin/channel.ts';
import { darwinKeeperSource } from '../../packages/supervisor/src/darwin/keeper-source.ts';
import { darwinKeepers } from '../../packages/supervisor/src/darwin/pins.ts';
import { buildDarwinKeepers } from '../macos-keeper.ts';
import { info, plist, probe, system, until } from './facts.ts';
import { checkHost } from './host.ts';
import { fixture, observe } from './process-table.ts';

export async function checkNative(
  compiler: string,
  parent: string,
  helper: string,
  arch: 'arm64' | 'x64',
) {
  const dir = join(parent, 'native');
  mkdirSync(dir);
  const keeper = buildDarwinKeepers(compiler, dir, darwinKeeperSource, darwinKeepers)[arch];
  assert.equal(system('/usr/bin/codesign', ['--verify', '--strict', keeper]).status, 0);
  await checkHost(dir, keeper, helper);
  const current = info(helper, process.pid);
  const boot = String(probe(helper, ['boot'])[0]!.bootSession).toLowerCase();
  const client = String(current.coalition![0]);
  const identity = system(keeper, ['identity', String(process.pid)]);
  assert.equal(identity.status, 0);
  assert.equal(identity.stdout, boot + ':' + current.uniqueid);
  const check = system(keeper, ['check']);
  assert.equal(check.status, 0, 'native coalition self-check failed');
  assert.equal(check.stdout.split('\n')[1], client);
  assert.notEqual(system(keeper, ['empty', boot, client]).status, 0);
  assert.notEqual(system(keeper, ['identity', '0']).status, 0);
  // A direct child shares our coalition. Refuse before attempting to read a command.
  const direct = system(keeper, ['run', dir, randomUUID(), '5000', client, join(dir, 'absent')]);
  assert.equal(direct.status, 5);
  assert.ok(!existsSync(join(dir, 'keeper')));

  async function exercise(kind: 'streams' | 'sealed' | 'daemon') {
    const folder = join(dir, kind);
    mkdirSync(folder);
    const write = (name: string, value = '') => writeFileSync(join(folder, name), value);
    const has = (name: string) => existsSync(join(folder, name));
    const read = (name: string) => readFileSync(join(folder, name), 'utf8');
    const token = randomUUID();
    const run = randomUUID();
    const domain = 'gui/' + process.getuid!();
    const label = 'temrax.native-check.' + run;
    const file = join(folder, 'job.plist');
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let closed = 0;
    const command =
      kind === 'streams'
        ? {
            executable: process.execPath,
            cwd: folder,
            args: [
              '-e',
              "process.stdout.write(require('fs').readFileSync(0));process.stderr.write(process.env.PROOF+process.argv[1]);process.exitCode=27",
              '!',
            ],
            input: 'stream input\n',
            capture: {
              output(channel: 'stdout' | 'stderr', bytes: Buffer) {
                (channel === 'stdout' ? stdout : stderr).push(bytes);
              },
              closed() {
                closed++;
              },
            },
          }
        : {
            executable: process.execPath,
            cwd: folder,
            args: [fixture, folder, run, kind === 'sealed' ? 'marker' : 'daemon-root'],
          };
    const io = await openChannel(token, command, { PROOF: 'private-value' });
    try {
      if (kind === 'sealed') write('keeper', token + '\nretired');
      const args = [
        keeper,
        'run',
        folder,
        token,
        (kind === 'streams' ? 'stream:' : '') + '30000',
        client,
        io.path,
      ];
      const description = plist(label, args, folder, join(folder, 'launch.log'));
      assert.doesNotMatch(description, /private-value|stream input/);
      write('job.plist', description);
      const launch = system('/bin/launchctl', ['bootstrap', domain, file]);
      assert.equal(launch.status, 0, launch.stderr);
      await until(() => has('coalition'), 'no native binding for ' + kind);
      const [bound, owner, id] = read('coalition').split('\n');
      assert.equal(bound, token);
      assert.notEqual(id, client);
      if (kind === 'sealed') {
        await until(
          () => system(keeper, ['empty', boot, id!]).status === 0,
          'sealed keeper did not leave',
        );
        assert.equal(read('keeper'), token + '\nretired');
        assert.ok(!has('root') && !has('replacement-runs') && !has('receipt'));
        return;
      }
      await until(() => has('root'), 'native root never appeared');
      assert.equal(read('keeper').split('\n')[2], owner);
      const root = read('root');
      assert.equal(root.split('\n')[0], token);
      if (kind === 'daemon') {
        await until(() => observe(run).size === 3, 'missing detached fixture');
        write('orphanize');
        write('root-exit');
        await until(
          () => observe(run).size === 1 && observe(run).has('daemon'),
          'daemon not alone',
        );
        const daemon = observe(run).get('daemon')!;
        assert.notEqual(daemon.group, Number(root.split('\n')[1]));
        assert.equal(String(info(helper, daemon.pid).coalition![0]), id);
        assert.equal(system(keeper, ['empty', boot, id!]).status, 4);
        await delay(250);
        assert.ok(
          observe(run).has('daemon') && !has('receipt'),
          'false end with detached descendant',
        );
        write('cancel', token);
      }
      await until(() => has('receipt'), 'missing native receipt for ' + kind);
      assert.equal(observe(run).size, 0, 'receipt preceded process end');
      assert.equal(read('receipt'), root + '\n' + (kind === 'streams' ? 27 : 0) + '\ncomplete\n0');
      await until(() => system(keeper, ['empty', boot, id!]).status === 0, 'job remained live');
      if (kind === 'streams') {
        await until(() => closed === 1, 'missing stream end');
        assert.equal(Buffer.concat(stdout).toString(), command.input);
        assert.equal(Buffer.concat(stderr).toString(), 'private-value!');
      } else assert.equal(read('output'), '');
    } finally {
      write('stop');
      io.abort();
      system('/bin/launchctl', ['bootout', domain + '/' + label]);
    }
  }
  await exercise('streams');
  await exercise('sealed');
  await exercise('daemon');
  return { host: true, jobs: true, identity: true, streams: true, sealed: true, daemon: true };
}
