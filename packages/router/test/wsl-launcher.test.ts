import '../../supervisor/test/support/helper-store.ts';
import { personalHost } from './support/personal-host.ts';
import { routerJob } from './support/supervised-job.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { frame, Frames } from '../../supervisor/src/frames.ts';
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
      const pending = routerJob(binding, command).finally(() => {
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
        toolCalls: [],
        commands: [],
        inputImages: 0,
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

for (const fault of ['none', 'wrong-id', 'truncated'])
  test('WSL protocol terminal proof: ' + fault, { skip: !options }, async () => {
    const config = { ...options!, slot: posix.join(options!.slot, randomUUID()) },
      id = randomUUID();
    const child = spawn(
      config.executable,
      ['--distribution', config.distribution, '--exec', config.node, config.bridge],
      { stdio: 'pipe', windowsHide: true },
    );
    const frames = new Frames(),
      replies: unknown[] = [];
    let errors = '';
    child.stdout.on('data', (bytes: Buffer) => replies.push(...frames.push(bytes)));
    child.stderr.on('data', (bytes: Buffer) => (errors += bytes));
    const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
    child.stdin.on('error', () => {});
    const request = frame({
      id,
      type: 'request',
      operation: 'run',
      slot: config.slot,
      command: {
        executable: config.node,
        cwd: '/',
        args: ['-e', 'setInterval(()=>{},1000)'],
        env: { PATH: '/usr/bin:/bin' },
        input: '',
        deadline: Date.now() + 5000,
      },
    });
    const ending =
      fault === 'truncated'
        ? Buffer.from([0])
        : frame({ id: fault === 'wrong-id' ? randomUUID() : id, type: 'cancel' });
    child.stdin.end(Buffer.concat([request, ending]));
    try {
      const code = await closed;
      frames.end();
      assert.equal(errors, '');
      assert.equal(replies.length, 1);
      const reply = replies[0] as { error?: string; result?: { confirmedEnd: boolean } };
      if (fault === 'none') {
        assert.equal(code, 0);
        assert.equal(reply.error, undefined);
        assert.equal(reply.result?.confirmedEnd, true);
      } else {
        assert.notEqual(code, 0);
        assert.equal(reply.error, 'bridge-failed');
        assert.equal(reply.result, undefined);
      }
    } finally {
      observer(config, `require('node:fs').rmSync(process.argv[1],{recursive:true,force:true})`, [
        config.slot,
      ]);
    }
  });

test(
  'WSL evidence refuses invalid filename bytes instead of hiding a conflicting record',
  { skip: !options },
  async () => {
    const config = { ...options!, slot: posix.join(options!.slot, randomUUID()) },
      home = posix.join(config.slot, 'codex'),
      thread = randomUUID();
    const binding = wslLauncher({ ...config, codexHome: home });
    try {
      observer(
        config,
        String.raw`const fs=require('node:fs'),path=require('node:path');const root=path.join(process.argv[1],'sessions');fs.mkdirSync(root,{recursive:true});const rows=model=>[{type:'session_meta',payload:{id:process.argv[2]}},{type:'turn_context',payload:{model,effort:'high'}}].map(row=>JSON.stringify(row)).join('\n');fs.writeFileSync(path.join(root,'rollout-'+process.argv[2]+'.jsonl'),rows('fixture-model'));const invalid=Buffer.concat([Buffer.from(root+'/'),Buffer.from([255])]);fs.mkdirSync(invalid);fs.writeFileSync(Buffer.concat([invalid,Buffer.from('/rollout-'+process.argv[2]+'.jsonl')]),rows('conflicting-model'));fs.writeFileSync(path.join(root,'\uFFFD'),'ordinary file');`,
        [home, thread],
      );
      assert.equal(await binding.modelEvidence(thread), null);
    } finally {
      observer(config, `require('node:fs').rmSync(process.argv[1],{recursive:true,force:true})`, [
        config.slot,
      ]);
    }
  },
);

test(
  'WSL Codex consumes a released checkout only after its probe and translates deny paths',
  { skip: !options },
  async () => {
    const { mkdirSync } = await import('node:fs');
    const { codexCliProvider, dispatch, ProviderRegistry } = await import('../src/index.ts');
    const { bound } = await import('./support/view.ts');
    const {
      config: providerConfig,
      catalog,
      openaiPrimary,
    } = await import('./support/fixtures.ts');
    const host = mkdtempSync(join(tmpdir(), 'temrax-wsl-release-\u03bb-'));
    const checkoutRoot = join(host, 'checkouts'),
      denied = join(host, 'private');
    mkdirSync(checkoutRoot);
    mkdirSync(denied);
    const config = { ...options!, slot: posix.join(options!.slot, randomUUID()) };
    const home = posix.join(config.slot, 'codex'),
      executable = posix.join(config.slot, 'stub-cli');
    const binding = wslLauncher({ ...config, codexHome: home }),
      thread = randomUUID();
    const source = [
      '#!' + config.node,
      "const fs=require('node:fs'),path=require('node:path');",
      'const args=process.argv.slice(2);',
      "if(args[0]==='login'){console.log('Logged in using ChatGPT');process.exit(0);}",
      "const model=args[args.indexOf('-m')+1];",
      "fs.writeFileSync(path.join(__dirname,'observed.json'),JSON.stringify({cwd:process.cwd(),args}));",
      "const sessions=path.join(process.env.CODEX_HOME,'sessions');fs.mkdirSync(sessions,{recursive:true});",
      'const thread=' + JSON.stringify(thread) + ';',
      // The record holds the one command the stub ran, in its checkout: the reviewer read it.
      "const ran={type:'event_msg',payload:{type:'item_completed',item:{type:'CommandExecution',exit_code:0,cwd:require('node:url').pathToFileURL(args[args.indexOf('-C')+1]).href,aggregated_output:''}}};",
      "fs.writeFileSync(path.join(sessions,thread+'.jsonl'),JSON.stringify({type:'session_meta',payload:{id:thread}})+'\n'+JSON.stringify({type:'turn_context',payload:{model,effort:'high'}})+'\n'+JSON.stringify(ran));".replaceAll(
        "+'\n'+",
        "+'\\n'+",
      ),
      "console.log(JSON.stringify({type:'thread.started',thread_id:thread}));",
      "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'VERDICT: APPROVE'}}));",
      "console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));",
    ].join('\n');
    observer(
      config,
      "const fs=require('node:fs');fs.mkdirSync(process.argv[1],{recursive:true});fs.writeFileSync(process.argv[2],process.argv[3],{mode:0o700});",
      [config.slot, executable, source],
    );
    const registry = new ProviderRegistry([
      codexCliProvider({
        personalHost: personalHost(),
        executable,
        environment: { PATH: '/usr/bin:/bin' },
        launch: binding.launch,
        modelEvidence: binding.modelEvidence,
      }),
    ]);
    let allow = false,
      probes = 0;
    const context = {
      registry,
      credentials: { read: () => undefined },
      catalog,
      config: {
        ...providerConfig,
        security: {
          ...providerConfig.security,
          readProfile: { denyPaths: [denied], allowedTools: [] },
        },
      },
      cli: {
        checkoutRoot,
        probe: async () => {
          probes++;
          return allow;
        },
      },
    };
    const request = {
      operation: 'review' as const,
      configuredRoute: 'subscription-only' as const,
      callerProvider: null,
      profiles: [openaiPrimary],
      bound: bound('review'),
    };
    try {
      const refused = await dispatch(request, context);
      assert.equal(refused.cause, 'probe_failed');
      assert.equal(
        observer(
          config,
          "console.log(require('node:fs').existsSync(process.argv[1]+'/observed.json'))",
          [config.slot],
        ).trim(),
        'false',
      );
      allow = true;
      const completed = await dispatch(request, context);
      assert.equal(completed.status, 'finished');
      assert.equal(probes, 2);
      const observed = JSON.parse(
        observer(
          config,
          "console.log(require('node:fs').readFileSync(process.argv[1]+'/observed.json','utf8'))",
          [config.slot],
        ),
      ) as { cwd: string; args: string[] };
      assert.ok(observed.cwd.startsWith(await binding.resolvePath(checkoutRoot)));
      assert.ok(observed.cwd.includes('\u03bb'));
      assert.equal(observed.args[observed.args.indexOf('-C') + 1], observed.cwd);
      const permission = observed.args.find((arg) => arg.startsWith('permissions.temrax_review='))!;
      assert.ok(permission.includes(JSON.stringify(await binding.resolvePath(denied)) + '="deny"'));
      assert.ok(!permission.includes(JSON.stringify(denied)));
    } finally {
      rmSync(host, { recursive: true, force: true });
      observer(config, "require('node:fs').rmSync(process.argv[1],{recursive:true,force:true})", [
        config.slot,
      ]);
    }
  },
);

test(
  'WSL all UNC separator combinations resolve to the same Linux target',
  { skip: !options },
  async () => {
    const config = { ...options!, slot: posix.join(options!.slot, randomUUID()) };
    const binding = wslLauncher({ ...config, codexHome: posix.join(config.slot, 'codex') });
    observer(config, "require('node:fs').mkdirSync(process.argv[1],{recursive:true})", [
      config.slot,
    ]);
    try {
      const backslash = String.fromCharCode(92);
      const tail = 'wsl.localhost/' + config.distribution + config.slot;
      for (const prefix of ['//', '/' + backslash, backslash + '/', backslash + backslash])
        for (const suffix of [tail, tail.replaceAll('/', backslash)])
          assert.equal(
            await binding.resolvePath(prefix + suffix, { deadline: Date.now() + 15000 }),
            config.slot,
          );
    } finally {
      observer(config, "require('node:fs').rmSync(process.argv[1],{recursive:true,force:true})", [
        config.slot,
      ]);
    }
  },
);
