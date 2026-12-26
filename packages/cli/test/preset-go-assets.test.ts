import assert from 'node:assert/strict';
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
