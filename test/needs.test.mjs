// docs/delivery/needs.md says which programs Temrax starts and which addresses it connects to. The
// page is written by hand. This test keeps it near the code: it holds the list of the source files
// in the published packages that can start a program or open a connection. A new file means that
// somebody reads the page again. The test does not prove what a listed file starts.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const PAGE = 'docs/delivery/needs.md';
const STARTS = /['"]node:child_process['"]/u;
const CONNECTS =
  /['"]node:(?:net|tls|https?|http2|dgram)['"]|(?<![.\w$])fetch\(|\bnew WebSocket\(/u;

const starts = [
  'packages/cli/src/agents/apply.ts',
  'packages/cli/src/collection.ts',
  'packages/cli/src/commands/leftovers.ts',
  'packages/cli/src/commands/run-command.ts',
  'packages/cli/src/commands/team-git.ts',
  'packages/cli/src/deliver.ts',
  'packages/cli/src/doctor.ts',
  'packages/cli/src/gate-queue-run.ts',
  'packages/cli/src/git-objects.ts',
  'packages/cli/src/git-version.ts',
  'packages/cli/src/host.ts',
  'packages/cli/src/init-advice.ts',
  'packages/cli/src/observe-git.ts',
  'packages/cli/src/observe-store-reader.ts',
  'packages/cli/src/observe.ts',
  'packages/cli/src/places.ts',
  'packages/cli/src/project-owner.ts',
  'packages/cli/src/records-fetch.ts',
  'packages/cli/src/ui/browser.ts',
  'packages/cli/src/verify-confirm.ts',
  'packages/cli/src/verify.ts',
  'packages/core/src/config-source.ts',
  'packages/core/src/gh.ts',
  'packages/observer/src/git-ref-destination.ts',
  'packages/observer/src/local-git.ts',
  'packages/supervisor/src/darwin/launch.ts',
  'packages/supervisor/src/darwin/provision.ts',
  'packages/supervisor/src/host.ts',
  'packages/supervisor/src/io.ts',
  'packages/supervisor/src/posix/compiler.ts',
  'packages/supervisor/src/posix/index.ts',
  'packages/supervisor/src/windows/folders.ts',
  'packages/supervisor/src/windows/index.ts',
  'packages/supervisor/src/windows/policy.ts',
  'packages/supervisor/src/windows/provision.ts',
  'packages/supervisor/src/wsl.ts',
  'packages/vcs-github/src/git.ts',
  'packages/vcs-local/src/git.ts',
  'packages/verify/src/git.ts',
];
const connects = ['packages/cli/src/host.ts', 'packages/supervisor/src/darwin/channel.ts'];

/** The TypeScript sources of every package that is published, with their text. */
function* sources() {
  for (const name of readdirSync(new URL('packages/', root))) {
    const manifest = readFileSync(new URL(`packages/${name}/package.json`, root), 'utf8');
    const folder = `packages/${name}/src`;
    if (JSON.parse(manifest).private === true || !existsSync(new URL(folder, root))) continue;
    for (const entry of readdirSync(new URL(`${folder}/`, root), { recursive: true })) {
      const file = `${folder}/${entry.replaceAll('\\', '/')}`;
      if (file.endsWith('.ts')) yield [file, readFileSync(new URL(file, root), 'utf8')];
    }
  }
}

function compare(found, listed, does) {
  for (const file of found)
    assert.ok(
      listed.includes(file),
      `New: ${file} ${does}. Is the program or the address on ${PAGE}? Then add the file to the list in this test.`,
    );
  for (const file of listed)
    assert.ok(found.includes(file), `${file} no longer ${does}: take it from the list.`);
}

test('every source file that starts a program or opens a connection is known to the page', () => {
  assert.ok(existsSync(new URL(PAGE, root)), PAGE + ' is missing');
  const all = [...sources()];
  const matching = (pattern) => all.filter(([, text]) => pattern.test(text)).map(([file]) => file);
  compare(matching(STARTS), starts, 'starts a program');
  compare(matching(CONNECTS), connects, 'opens a connection');
});
