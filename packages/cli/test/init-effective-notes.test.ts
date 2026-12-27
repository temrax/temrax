import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig, reviewSettings } from '@temrax/core/config';
import { run } from '../src/cli.ts';
import { project } from './support/init-project.ts';
import { git } from './support/gate-world.ts';
import { commitAll } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const config = 'temrax.config.json';
const go = {
  'go.mod': 'module example.com/cart\n',
  'cart_test.go': 'package cart\nimport "testing"\nfunc TestCart(t *testing.T) {}\n',
};
const options = [
  '--test-command',
  'go test -json ./...',
  '--test-format',
  'go-json',
  '--test-reports',
  'stdout',
];

test('adding Go to a Node project with mandatory reviews never suggests discarding them', async (t) => {
  const p = project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}\n',
    'cart.test.js': 'require("node:test")("cart",()=>{});\n',
  });
  assert.equal((await p.init()).exit, 0);
  const read = () => readFileSync(join(p.folder, config), 'utf8');
  const original = JSON.parse(read());
  original.schemaVersion = 9;
  original.review = { required: [{ role: 'code-review', paths: 'repository' }] };
  const text = JSON.stringify(original, null, 2) + '\n';
  commitAll(p.folder, { [config]: text, ...go });
  p.shown();
  const again = await p.init();
  assert.equal(again.exit, 0, JSON.stringify(again.answer));
  const shown = p.shown();
  assert.match(shown, /Go.*evidence.stack/isu);
  assert.doesNotMatch(shown, /delete temrax.config.json/iu);
  const explicit = await p.init(...options);
  assert.equal(explicit.answer.refusal, 'init_conflict');
  assert.match(explicit.answer.message, /evidence.stack/u);
  assert.doesNotMatch(explicit.answer.message, /delete/iu);
  assert.equal(read(), text);
  assert.equal(reviewSettings(resolveConfig({ project: read() })).required.length, 1);
});

test('Go asset hints follow effective commands across repeat and explicit setup', async (t) => {
  const files = {
    'server/go.mod': go['go.mod'],
    'server/cart_test.go': go['cart_test.go'],
    'server/build.go':
      '//go:build ignore\npackage main\nimport "os"\nfunc main(){\n switch os.Args[1] {\n case "assets": assets()\n case "test": assets(); test()\n }\n}\nfunc assets() {}\nfunc test() {}\n',
  };
  const p = project(t, files);
  for (const target of [p, p, project(t, files)]) {
    assert.equal(
      (await target.init(...(target === p ? [] : [...options, '--test-folder', 'server']))).exit,
      0,
    );
    assert.match(target.shown(), /go -C .\/server run build\.go assets/u);
  }
  const other = project(t, files);
  assert.equal(
    (await other.init('--test-command', 'make test', '--test-reports', 'out.xml')).exit,
    0,
  );
  assert.doesNotMatch(other.shown(), /build\.go assets/u);
});

test('an unsupported observation configuration names the explicit branch read from Git', async (t) => {
  const p = project(t, { [config]: '{"schemaVersion":11}\n' });
  git(p.folder, ['branch', 'preview']);
  const { host, lines } = makeHost(t);
  const ref = 'refs/heads/preview';
  const exit = await run(['observe', '--repository', p.folder, '--main', ref], host);
  const answer = JSON.parse(lines.at(-1)!);
  assert.equal(exit, 3, JSON.stringify(answer));
  assert.equal(answer.refusal, 'config_refused');
  assert.match(answer.message, /unsupported_version.*refs\/heads\/preview/u);
  assert.doesNotMatch(answer.message, /default branch/u);
});
