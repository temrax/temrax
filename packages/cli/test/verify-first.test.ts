import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { verifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';

// No mkdir in the launcher. Both output parents must already exist.
const launcher = String.raw`import { appendFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
const file='src/view.test.ts';
const absolute=resolve(file).replaceAll('\\','/');
const args=process.argv.slice(2);
const destinations=[];
if(args[0]==='list'){
 console.log(JSON.stringify([{name:'view',file:absolute,location:{line:1,column:1}}]));
}else if(args[0]==='run'){
 for(const format of ['junit','json']){
 const flag='--outputFile.'+format+'=';
 const path=resolve(args.find(arg=>arg.startsWith(flag)).slice(flag.length));
 destinations.push({path,mode:statSync(dirname(dirname(dirname(dirname(dirname(path)))))).mode});
 const junit='<testsuites><testsuite name="src/view.test.ts" hostname="host" tests="1" failures="0" errors="0" skipped="0"><testcase classname="src/view.test.ts" name="view"></testcase></testsuite></testsuites>';
 const results={numTotalTests:1,success:true,testResults:[{name:absolute,status:'passed',assertionResults:[{ancestorTitles:[],fullName:'view',title:'view',status:'passed',failureMessages:[]}]}]};
 writeFileSync(path,format==='junit'?junit:JSON.stringify(results));
 }
}else process.exit(1);
appendFileSync(resolve('../../..','observed.jsonl'),JSON.stringify({args,cwd:process.cwd(),destinations})+'\n');`;

test('the workspace launcher stays in its member and gets distinct private report destinations', async (t) => {
  const w = verifyWorld(
    t,
    { schemaVersion: 7, evidence: { verify: { effectLevel: 'required' } } },
    {
      '.gitignore': 'node_modules/\n',
      'package.json': '{"private":true}',
      'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
      'apps/web/package.json': JSON.stringify({ devDependencies: { vitest: '5.1.2' } }),
      'apps/web/src/view.test.ts': '',
      'apps/web/node_modules/vitest/package.json': JSON.stringify({
        name: 'vitest',
        version: '5.1.2',
        bin: { vitest: './vitest.mjs' },
      }),
      'apps/web/node_modules/vitest/vitest.mjs': launcher,
    },
  );
  const member = realpathSync.native(join(w.repository, 'apps/web'));
  const snapshot = () => {
    const exclude = join(w.repository, '.git/info/exclude');
    return [
      execFileSync(gitPath(), [
        '-C',
        w.repository,
        'status',
        '--porcelain',
        '--untracked-files=all',
        '--ignored',
      ]),
      readFileSync(join(w.repository, '.gitignore')),
      existsSync(exclude) ? readFileSync(exclude) : null,
    ];
  };
  const before = snapshot();
  for (let i = 0; i < 2; i++) {
    assert.equal(
      await run(
        ['verify', 'run', '--repository', w.repository, '--base', w.base, '--git', gitPath()],
        w.host,
      ),
      0,
      w.lines.at(-1),
    );
    assert.equal(w.line().counts.cases, 1);
    assert.equal(w.line().outcome, 'passed');
    assert.match(w.line().green, /^[a-f0-9]{64}$/u);
    assert.deepEqual(snapshot(), before);
    for (const base of [w.repository, member])
      assert.equal(existsSync(join(base, '.temrax')), false);
  }
  const calls = readFileSync(join(dirname(w.repository), 'observed.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(
      (line) =>
        JSON.parse(line) as {
          cwd: string;
          args: string[];
          destinations: { path: string; mode: number }[];
        },
    );
  assert.deepEqual(
    calls.map((call) => call.args[0]),
    ['list', 'run', 'list', 'run'],
  );
  const seen = new Set<string>();
  for (const call of calls) {
    assert.equal(call.cwd, member);
    for (const { path, mode } of call.destinations) {
      assert.ok(relative(w.repository, path).startsWith('..' + sep));
      if (process.platform !== 'win32') assert.equal(mode & 0o077, 0);
      assert.equal(existsSync(path), false);
      seen.add(path);
    }
  }
  assert.equal(seen.size, 4);
});
