// Independent job and step order oracle. No release tool reads or builds these expectations.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflow = (file: string) =>
  readFileSync(
    new URL('../../.github/workflows/' + file + '.yml', import.meta.url),
    'utf8',
  ).replaceAll('\r', '');
function jobs(file: string) {
  const parts = workflow(file)
    .split('\njobs:\n')[1]!
    .split(/^  ([a-z-]+):\n/m);
  const entries = new Map<string, string>();
  for (let i = 1; i < parts.length; i += 2) entries.set(parts[i]!, parts[i + 1]!);
  return entries;
}

test('the patch workflow packs once and the same manifest reaches all three consumers before use', () => {
  const all = workflow('release');
  assert.doesNotMatch(all, /workflow_dispatch|continue-on-error|^ +if:|secrets\./m);
  const plan = jobs('release');
  assert.deepEqual([...plan.keys()], ['build', 'suite', 'windows-install', 'publish', 'registry']);
  assert.equal(all.split('release.ts pack --out').length, 2);
  assert.equal(all.split('actions/upload-artifact@').length, 2);
  assert.match(plan.get('build')!, /manifest=\$\(sha256sum "\$RUNNER_TEMP\/release\/release.json"/);
  for (const [job, command] of [
    ['suite', 'release.ts suite'],
    ['windows-install', 'release-install.ts --from'],
    ['publish', 'release.ts publish'],
  ] as const) {
    const body = plan.get(job)!;
    assert.equal(
      body.match(/^    needs: (.+)$/m)?.[1],
      job === 'publish' ? '[build, suite, windows-install]' : 'build',
    );
    const load = body.indexOf('actions/download-artifact@');
    const expected = body.indexOf('MANIFEST: ${{ needs.build.outputs.manifest }}');
    const check = body.indexOf(
      job === 'windows-install' ? '$digest -ne $env:MANIFEST' : 'sha256sum --check --strict',
    );
    assert.ok(
      load >= 0 && load < expected && expected < check && check < body.indexOf(command),
      job,
    );
  }
  for (const [job, body] of plan) {
    assert.equal(body.includes('id-token: write'), job === 'publish');
    assert.equal(body.includes('environment: npm-release'), job === 'publish');
  }
  const result = plan.get('registry')!;
  assert.match(result, /needs: \[build, publish\]/);
  assert.match(result, /runs-on: windows-latest/);
  assert.doesNotMatch(
    result,
    /actions\/download-artifact|release\.ts (?:pack|suite|publish)|release-install\.ts|write|environment:/,
  );
});

test('only the checked PR scope can suppress a disposable candidate build', () => {
  const plan = jobs('release-candidate');
  assert.match(plan.get('scope')!, /version-only: \$\{\{ steps.scope.outputs.version-only \}\}/);
  assert.match(plan.get('scope')!, /run: node scripts\/ci\/version.ts/);
  const build = plan.get('build')!;
  assert.match(build, /needs: scope/);
  assert.match(
    build,
    /github.event_name == 'push' \|\| \(needs.scope.result == 'success' && needs.scope.outputs.version-only == 'false'\)/,
  );
  assert.match(build, /node scripts\/release.ts version "\$GITHUB_RUN_ID.0.0"/);
});
