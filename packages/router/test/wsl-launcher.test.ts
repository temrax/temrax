import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join, posix } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { wslLauncher, wslPath } from '../src/launchers/index.ts';
import type { WslOptions } from '@temrax/supervisor/execution';

// Opt-in host proof; no distribution name or machine path is stored in the test.
const configured = process.env.TEMRAX_TEST_WSL;
const options = configured ? (JSON.parse(configured) as WslOptions) : undefined;
function observer(options: WslOptions, source: string, args: string[] = []): string {
  return execFileSync(
    options.executable,
    ['--distribution', options.distribution, '--exec', options.node, '-e', source, ...args],
    { encoding: 'utf8', timeout: 15000, windowsHide: true },
  );
}
for (const scenario of ['grandchild', 'orphan'])
  test(
    'WSL router claim 9: ' + scenario + ' requires Linux end proof',
    { skip: !options },
    async () => {
      const config = { ...options!, slot: posix.join(options!.slot, randomUUID()) },
        home = posix.join(config.slot, 'codex');
      const binding = wslLauncher({ ...config, codexHome: home }),
        abort = new AbortController();
      const fixture = await wslPath(
        config,
        fileURLToPath(new URL('../../supervisor/test/fixtures/process-tree.mjs', import.meta.url)),
      );
      let finished = false;
      const command = {
        executable: config.node,
        cwd: config.slot,
        args: [fixture, config.slot, scenario],
        env: { PATH: '/usr/bin:/bin' },
        input: '',
        deadline: Date.now() + 20000,
        signal: abort.signal,
      };
      const pending = binding.launch(command).finally(() => {
        finished = true;
      });
      const inspect = `const fs=require('node:fs');const f=process.argv[1]+'/leaf.json';if(!fs.existsSync(f)){console.log('waiting');process.exit(0);}const w=JSON.parse(fs.readFileSync(f));try{const s=fs.readFileSync('/proc/'+w.pid+'/stat','utf8');const fields=x=>x.slice(x.lastIndexOf(')')+2).split(' ');console.log(fields(s)[19]===fields(w.stat)[19]&&!['Z','X'].includes(fields(s)[0])?'alive':'gone');}catch{console.log('gone');}`;
      try {
        const end = Date.now() + 15000;
        while (observer(config, inspect, [config.slot]).trim() === 'waiting') {
          assert.ok(Date.now() < end);
          await delay(30);
        }
        assert.equal(observer(config, inspect, [config.slot]).trim(), 'alive');
        assert.equal(finished, false);
        await assert.rejects(
          wslLauncher({ ...config, codexHome: home }).launch({ ...command, args: ['-e', ''] }),
          /unconfirmed/,
        );
        assert.equal(observer(config, inspect, [config.slot]).trim(), 'alive');
        abort.abort();
        const result = await pending;
        assert.equal(result.confirmedEnd, true);
        assert.equal(result.aborted, true);
        assert.equal(observer(config, inspect, [config.slot]).trim(), 'gone');
        assert.equal(
          (
            await binding.launch({
              ...command,
              args: ['-e', 'process.stdout.write("replacement")'],
              signal: undefined,
            })
          ).stdout,
          'replacement',
        );
      } finally {
        abort.abort();
        await pending.catch(() => {});
        observer(config, `require('node:fs').rmSync(process.argv[1],{recursive:true,force:true})`, [
          config.slot,
        ]);
      }
    },
  );
test(
  'WSL paths round-trip losslessly and model evidence belongs to the configured Linux home',
  { skip: !options },
  async () => {
    const config = { ...options!, slot: posix.join(options!.slot, randomUUID()) },
      home = posix.join(config.slot, 'codex');
    const binding = wslLauncher({ ...config, codexHome: home }),
      thread = randomUUID();
    const folder = mkdtempSync(join(tmpdir(), 'temrax-unicode-�-'));
    try {
      assert.ok((await wslPath(config, folder)).includes('�'));
      await assert.rejects(wslPath(config, folder + '\ud800'), /invalid-path/);
      observer(
        config,
        String.raw`const fs=require('node:fs');fs.mkdirSync(process.argv[1]+'/sessions',{recursive:true});fs.writeFileSync(process.argv[1]+'/sessions/rollout-'+process.argv[2]+'.jsonl',JSON.stringify({type:'session_meta',payload:{id:process.argv[2]}})+'\n'+JSON.stringify({type:'turn_context',payload:{model:'fixture-model',effort:'high'}}));`,
        [home, thread],
      );
      assert.deepEqual(await binding.modelEvidence(thread), {
        model: 'fixture-model',
        effort: 'high',
      });
      assert.equal(await binding.modelEvidence(randomUUID()), null);
      // Interop is actually unusable, not merely absent from the environment.
      const windowsExe = await wslPath(
        config,
        join(process.env.SystemRoot!, 'System32', 'whoami.exe'),
      );
      const result = await binding.launch({
        executable: windowsExe,
        cwd: config.slot,
        args: [],
        env: { PATH: '/usr/bin:/bin' },
        input: '',
        deadline: Date.now() + 10000,
      });
      assert.notEqual(result.code, 0);
    } finally {
      rmSync(folder, { recursive: true, force: true });
      observer(config, `require('node:fs').rmSync(process.argv[1],{recursive:true,force:true})`, [
        config.slot,
      ]);
    }
  },
);
