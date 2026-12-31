// V1.83, F7: a runner loads the test files to list them. What a test file writes then may hide as
// little as what a step writes: a listing that adds, changes or takes away an ignore file of nobody's
// commit says nothing. The project, its runner and its reports are invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { hidingIgnoreFiles, isWorkingTreeClean } from '@temrax/verify';
import { run } from '../../src/cli.ts';
import { cures } from '../../src/cures.ts';
import { EXIT } from '../../src/outcome.ts';
import { linksToFiles } from '../../../verify/test/support/links.ts';
import { verifyWorld } from './verify.ts';
import { gitPath } from './world.ts';

// A stand-in for Vitest: `list` and `run` both load the test file, as Vitest does.
export const launcher = String.raw`import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const file='src/view.test.mjs';
const absolute=resolve(file).replaceAll('\\','/');
const args=process.argv.slice(2);
process.env.MODE=args[0];
await import(pathToFileURL(resolve(file)).href);
if(args[0]==='list'){
 console.log(JSON.stringify([{name:'view',file:absolute,location:{line:1,column:1}}]));
}else if(args[0]==='run'){
 for(const format of ['junit','json']){
 const flag='--outputFile.'+format+'=';
 const path=resolve(args.find(arg=>arg.startsWith(flag)).slice(flag.length));
 const junit='<testsuites><testsuite name="src/view.test.mjs" hostname="host" tests="1" failures="0" errors="0" skipped="0"><testcase classname="src/view.test.mjs" name="view"></testcase></testsuite></testsuites>';
 const results={numTotalTests:1,success:true,testResults:[{name:absolute,status:'passed',assertionResults:[{ancestorTitles:[],fullName:'view',title:'view',status:'passed',failureMessages:[]}]}]};
 writeFileSync(path,format==='junit'?junit:JSON.stringify(results));
 }
}else process.exit(1);`;

export const HIDING = '.gitignore\nhelper.mjs\n';
const HIDING_TEXT = JSON.stringify(HIDING);
export const write = (file: string, text: string) =>
  `writeFileSync('${file}', ${JSON.stringify(text)});`;

export const helper = write('src/helper.mjs', 'export const price = 1;\n');
export const own = '.gitignore\n';

// The invented project: what its test file does while listed or run, and the ignore file there before.
function project(
  t: TestContext,
  what: string,
  when: 'list' | 'run' | 'never',
  code: string,
  before: string | null,
) {
  const root = what.includes('the root');
  // Without rules of the commit in the root the packages are tracked files.
  const rules = `node_modules/\nout/\n${before === 'link' ? 'src/.gitignore\n' : ''}`;
  const w = verifyWorld(
    t,
    { schemaVersion: 7, evidence: { verify: { effectLevel: 'required' } } },
    {
      // The commit ignores the link itself, or its presence would be a change.
      ...(root ? {} : { '.gitignore': rules }),
      'src/rules.txt': HIDING,
      'package.json': JSON.stringify({ private: true, devDependencies: { vitest: '5.1.2' } }),
      'src/view.test.mjs': `import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
mkdirSync('out', { recursive: true });
if (process.env.MODE === '${when}') { ${code} }
`,
      'node_modules/vitest/package.json': JSON.stringify({
        name: 'vitest',
        version: '5.1.2',
        bin: { vitest: './vitest.mjs' },
      }),
      'node_modules/vitest/vitest.mjs': launcher,
    },
  );
  // A tracked file in the ignored folder makes Git name what lies beside it one by one.
  const git = (...args: string[]) => execFileSync(gitPath(), ['-C', w.repository, ...args]);
  mkdirSync(join(w.repository, 'out'));
  writeFileSync(join(w.repository, 'out/keep'), '');
  git('add', '--force', 'out/keep');
  const author = ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid'];
  git(...author, '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Toy folder');
  const ignoring = join(w.repository, root ? '.gitignore' : 'src/.gitignore');
  if (before === 'link') symlinkSync('rules.txt', ignoring);
  else if (before !== null) writeFileSync(ignoring, before);
  return { w, ignoring };
}

// The stand-in did what the row says.
function assertDone(w: { repository: string }, what: string, code: string, ignoring: string) {
  assert.equal(existsSync(join(w.repository, 'src/helper.mjs')), code.includes("'src/helper.mjs'"));
  if (what.startsWith('takes ')) assert.ok(!existsSync(ignoring));
  if (code.includes(HIDING_TEXT)) assert.equal(readFileSync(ignoring, 'utf8'), HIDING);
}

// The listing alone: the ignore files before and after it, and what everybody sees of the tree.
export function comparison(what: string, code: string, before: string | null) {
  return async (t: TestContext) => {
    if (before === 'link' && !linksToFiles(t)) return;
    const { w, ignoring } = project(t, what, 'list', code, before);
    const checkout = { repository: w.repository, git: gitPath() };
    const commit = execFileSync(gitPath(), ['-C', w.repository, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    const hiding = () => hidingIgnoreFiles(checkout, commit);
    const seen = await hiding();
    execFileSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'list'], {
      cwd: w.repository,
      stdio: 'pipe',
    });
    assert.notEqual(await hiding(), seen);
    assert.equal(await isWorkingTreeClean(checkout, commit), true);
    assertDone(w, what, code, ignoring);
  };
}

// What the test file does while it is listed or run, the ignore file that is there before, and the stop.
export function listing(
  what: string,
  when: 'list' | 'run' | 'never',
  code: string,
  before: string | null,
  expected: 'list' | 'dirty_tree' | 'stale_plan' | null,
) {
  return async (t: TestContext) => {
    if (before === 'link' && !linksToFiles(t)) return;
    const { w, ignoring } = project(t, what, when, code, before);
    const command = ['verify', 'run', '--repository', w.repository, '--base', w.base];
    const exit = await run([...command, '--git', gitPath()], w.host);
    const { reason, hint } = w.line();
    if (expected === null) assert.equal(exit, EXIT.passed, w.lines.at(-1));
    else if (expected === 'list')
      assert.deepEqual(
        [exit, reason, hint],
        [EXIT.domainBlocked, 'inventory_missing', cures.notListed],
      );
    else assert.deepEqual([exit, reason], [EXIT.domainBlocked, expected]);
    assertDone(w, what, code, ignoring);
  };
}
