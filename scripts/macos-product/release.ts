// Read only data from the release tag. Never load its modules into the proof.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

export const registry = 'https://registry.npmjs.org/';

export function tagged(
  version: string,
  arch: string,
  git = (args: string[]) => execFileSync('git', args, { encoding: 'utf8', timeout: 10000 }).trim(),
) {
  assert.match(version, /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/u, 'Expected an exact version');
  assert(arch === 'arm64' || arch === 'x64', 'Unexpected Mac architecture');
  const commit = git(['rev-parse', '--verify', 'refs/tags/v' + version + '^{commit}']);
  assert.match(commit, /^[a-f0-9]{40}$/u);
  const read = (path: string) => git(['show', commit + ':packages/' + path]);
  const pins = read('supervisor/src/darwin/pins.ts');
  const keeper = new RegExp('^  ' + arch + ": '([a-f0-9]{64})',", 'm').exec(pins)?.[1];
  assert(keeper, 'Missing tagged Darwin keeper digest');
  const schema = /const configuration = \{\s+schemaVersion: (\d+),/u.exec(read('cli/src/init.ts'));
  assert(schema, 'Missing tagged Node configuration');

  // Follow the public runtime graph, including optional dependencies, as in releaseSet.
  const names = new Set(['temrax', '@temrax/router']);
  for (const name of names) {
    assert.match(name, /^(?:temrax|@temrax\/[a-z0-9-]+)$/u);
    const folder = name === 'temrax' ? 'cli' : name.slice('@temrax/'.length);
    const manifest = JSON.parse(read(folder + '/package.json'));
    assert.equal(manifest.name, name);
    assert.equal(manifest.version, version);
    assert(!manifest.private);
    for (const deps of [manifest.dependencies, manifest.optionalDependencies]) {
      for (const [dependency, spec] of Object.entries(deps ?? {})) {
        assert.equal(spec, 'workspace:' + version, dependency);
        names.add(dependency);
      }
    }
  }
  assert(names.has('@temrax/keeper-darwin-' + arch));
  return { version, commit, keeper, schemaVersion: Number(schema[1]), names: [...names].sort() };
}

export async function published(tag: ReturnType<typeof tagged>, request = fetch) {
  const { version } = tag;
  const signal = AbortSignal.timeout(30000);
  const packages = await Promise.all(
    tag.names.map(async (name) => {
      const response = await request(registry + name.replace('/', '%2f') + '/' + version, {
        signal,
        redirect: 'error',
      });
      assert(response.ok, 'Registry metadata unavailable for ' + name);
      const metadata = (await response.json()) as {
        name: string;
        version: string;
        dist: { tarball: string; integrity: string; unpackedSize: number };
      };
      assert.equal(metadata.name, name);
      assert.equal(metadata.version, version);
      const { tarball, integrity, unpackedSize } = metadata.dist;
      assert.equal(
        tarball,
        registry + name + '/-/' + name.split('/').at(-1) + '-' + version + '.tgz',
      );
      assert.match(integrity, /^sha512-[A-Za-z0-9+/]{86}==$/u);
      assert(Number.isSafeInteger(unpackedSize) && unpackedSize > 0, 'Missing size for ' + name);
      return { name, version, resolved: tarball, integrity, unpackedSize };
    }),
  );
  return { ...tag, packages };
}

export type Release = Awaited<ReturnType<typeof published>>;
