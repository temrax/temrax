// V1.83, F7: a runner loads the test files to list them. What a test file writes then may hide as
// little as what a step writes: a listing that adds, changes or takes away an ignore file of nobody's
// commit says nothing. The project, its runner and its reports are invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { EXIT } from '../src/outcome.ts';
import { verifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';

// A stand-in for Vitest: `list` and `run` both load the test file, as Vitest does.
const launcher = String.raw`import { writeFileSync } from 'node:fs';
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

const HIDING = '.gitignore\nhelper.mjs\n';
const HIDING_TEXT = JSON.stringify(HIDING);
const write = (file: string, text: string) => `writeFileSync('${file}', ${JSON.stringify(text)});`;

const helper = write('src/helper.mjs', 'export const price = 1;\n');
const own = '.gitignore\n';
const unlinked = `rmSync('src/.gitignore');${write('src/.gitignore', HIDING)}`;
// What the test file does while it is listed or run, the ignore file that is there before, and the stop.
for (const [what, when, code, before, expected] of [
  ['adds one that hides a file', 'list', write('src/.gitignore', HIDING) + helper, null, 'list'],
  ['adds one that hides nothing but itself', 'list', write('src/.gitignore', own), null, 'list'],
  ['changes the one that is there', 'list', write('src/.gitignore', HIDING), own, 'list'],
  ['takes it away', 'list', "rmSync('src/.gitignore');", own, 'list'],
  ['writes it again as it was', 'list', write('src/.gitignore', own), own, null],
  [
    'writes one where the commit ignores the folder',
    'list',
    write('out/.gitignore', '*\n'),
    null,
    null,
  ],
  ['writes nothing', 'never', '', own, null],
  // Git reads no rules through a link, so the file with the same bytes hides what the link did not.
  ['puts a file in place of a link to its bytes', 'list', unlinked + helper, 'link', 'list'],
  ['leaves the link and adds a file', 'list', helper, 'link', 'dirty_tree'],
  ['adds a file alone', 'list', helper, null, 'dirty_tree'],
  ['adds one that everybody sees', 'list', write('src/.gitignore', 'x\n'), null, 'dirty_tree'],
  ['adds one to the root', 'list', write('.gitignore', HIDING) + helper, null, 'list'],
  ['changes the one of the root', 'list', write('.gitignore', HIDING), own, 'list'],
  ['takes away the one of the root', 'list', "rmSync('.gitignore');", own, 'list'],
  ['writes the one of the root as it was', 'list', write('.gitignore', own), own, null],
  ['leaves the one of the root', 'never', '', own, null],
  ['adds one only as a step', 'run', write('src/.gitignore', HIDING) + helper, null, 'stale_plan'],
] as const)
  test(`listing and ignore files: a test file ${what}`, async (t) => {
    if (before === 'link' && process.platform === 'win32')
      return t.skip('a link to a file needs a right of its own there');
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
    // The stand-in did what the row says.
    assert.equal(
      existsSync(join(w.repository, 'src/helper.mjs')),
      code.includes("'src/helper.mjs'"),
    );
    if (what.startsWith('takes ')) assert.ok(!existsSync(ignoring));
    if (code.includes(HIDING_TEXT)) assert.equal(readFileSync(ignoring, 'utf8'), HIDING);
  });
