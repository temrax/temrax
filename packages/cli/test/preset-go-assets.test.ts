import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { project } from './support/init-project.ts';

const driver = `//go:build ignore
package main
import "os"
func main() {
  switch os.Args[1] {
  case "assets":
    buildAssets()
  case "test":
    buildAssets()
    test()
  }
}
func test() {}
func buildAssets() { panic("do not run during setup") }
`;

test('init names the Go asset step beside the direct test command without running it', async (t) => {
  const suite = {
    'go.mod': 'module example.com/store\n',
    'store_test.go': 'package store\nimport "testing"\nfunc TestOrder(t *testing.T) {}\n',
  };
  for (const [folder, source, expected] of [
    ['', driver, 'go run build.go assets'],
    ['backend/', driver, 'go -C ./backend run build.go assets'],
    ['store tools/', driver, 'go -C "./store tools" run build.go assets'],
    ['store$tools/', driver, 'use the asset step in "store$tools/build.go"'],
    ['', 'package main\nvar example = `\n' + driver + '`', null],
    ['', '/*\n' + driver + '*/', null],
    ['', driver.replace('case "assets":', 'case "other":'), null],
    ['', driver.replace('case "test":', 'case "check":'), null],
    ['', driver.replace('case "assets":', '// case "assets":'), null],
    ['', driver.replace('package main', 'package store'), null],
  ] as const) {
    const p = project(
      t,
      Object.fromEntries(
        Object.entries({ ...suite, 'build.go': source }).map(([path, text]) => [
          folder + path,
          text,
        ]),
      ),
    );
    assert.equal((await p.init()).exit, 0);
    const shown = p.shown();
    if (expected) assert.ok(shown.includes(expected), shown);
    else assert.doesNotMatch(shown, /run build\.go assets/u);
    assert.deepEqual(
      p.commands().map((c) => c.tool),
      ['go'],
    );
    assert.ok(p.commands()[0]!.args?.includes('-short=false'));
  }
});

const suite = 'package cart\nimport "testing"\nfunc TestOrder(t *testing.T) {}\n';

test('two older Go modules get one tool version hint without changing the targets', async (t) => {
  const files = {
    'go.mod': 'module example.com/shop\r\n  go\t1.19 // supported target\r\n',
    'cart_test.go': suite,
    'tools/go.mod': 'module example.com/tools\ngo 1.18\n',
    'tools/cart_test.go': suite,
  };
  const p = project(t, files);
  assert.equal((await p.init()).exit, 0);
  const shown = p.shown();
  assert.equal(shown.match(/Go 1\.20 or newer/gu)?.length, 1, shown);
  assert.match(shown, /go version/u);
  for (const file of ['go.mod', 'tools/go.mod'] as const)
    assert.equal(readFileSync(join(p.folder, file), 'utf8'), files[file]);
  const args = ['test', '-json', '-count=1', '-run=.', '-skip=', '-short=false', './...'];
  assert.deepEqual(
    p.commands().map((command) => command.args),
    [args, ['-C', 'tools', ...args]],
  );
});

test('the Go tool hint follows the active workspace and ignores commented targets', async (t) => {
  for (const version of ['1.19', '1.20']) {
    const p = project(t, {
      'server/go.work': `// go 1.18\ngo ${version}\nuse ./cart\n`,
      'server/cart/go.mod': 'module example.com/cart\n// go 1.19\n',
      'server/cart/cart_test.go': suite,
      'server/unused/go.mod': 'module example.com/unused\ngo 1.17\n',
    });
    assert.equal((await p.init()).exit, 0);
    const shown = p.shown();
    if (version === '1.19') assert.match(shown, /Go 1\.20 or newer/u);
    else assert.doesNotMatch(shown, /Go 1\.20 or newer/u);
  }
});
