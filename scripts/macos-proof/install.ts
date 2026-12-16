// The installed keeper, read before its first launch. Serve only our temporary tarball.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { system } from './facts.ts';

const quarantine = 'com.apple.quarantine';

function quarantined(file: string) {
  const result = system('/usr/bin/xattr', [file]);
  assert.equal(result.status, 0, 'could not list extended attributes');
  return result.stdout.split('\n').includes(quarantine);
}

export async function installedKeeper(folder: string, compiled: string) {
  const marker = join(folder, 'marker');
  writeFileSync(marker, '');
  assert.equal(quarantined(marker), false);
  assert.equal(
    system('/usr/bin/xattr', ['-w', quarantine, '0081;00000000;proof;', marker]).status,
    0,
  );
  assert.equal(quarantined(marker), true);

  const source = join(folder, 'source');
  const consumer = join(folder, 'consumer');
  mkdirSync(source);
  mkdirSync(consumer);
  const name = 'temrax-proof-keeper';
  writeFileSync(
    join(source, 'package.json'),
    JSON.stringify({ name, version: '0.0.0', private: true, bin: 'keeper' }),
  );
  const linkerSigned = system('/usr/bin/codesign', ['--verify', compiled]).status === 0;
  // The Intel linker can leave the file unsigned. Use an ad-hoc signature for both trials.
  if (!linkerSigned) {
    assert.equal(
      system('/usr/bin/codesign', ['--sign', '-', '--timestamp=none', compiled]).status,
      0,
      'could not sign the disposable keeper',
    );
  }
  copyFileSync(compiled, join(source, 'keeper'));
  writeFileSync(join(consumer, 'package.json'), '{"private":true}');
  const env = {
    PATH: process.env.PATH,
    HOME: folder,
    npm_config_cache: join(folder, 'cache'),
    npm_config_userconfig: join(folder, 'user.npmrc'),
    npm_config_globalconfig: join(folder, 'global.npmrc'),
  };
  const npm = (cwd: string, ...args: string[]) =>
    promisify(execFile)('npm', args, { cwd, env, timeout: 60000 });
  await npm(source, 'pack', '--ignore-scripts');
  const archive = readFileSync(join(source, name + '-0.0.0.tgz'));
  const flags = [
    'install',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--no-package-lock',
    '--fetch-retries=0',
  ];
  const server = createServer((_request, response) => response.end(archive));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    await npm(consumer, ...flags, 'http://127.0.0.1:' + address.port + '/keeper.tgz');
  } finally {
    server.close();
  }
  const pkg = join(consumer, 'node_modules', name);
  const keeper = join(pkg, 'keeper');
  assert.ok(readFileSync(keeper).equals(readFileSync(compiled)), 'npm changed the keeper bytes');
  const fileQuarantine = quarantined(keeper);
  const signature = system('/usr/bin/codesign', ['-dv', keeper]);
  const verified = system('/usr/bin/codesign', ['--verify', '--strict', keeper]).status === 0;

  // A loopback URL alone cannot speak for downloads from the public npm registry.
  // In hosted CI check an existing release in a separate consumer, without executing it.
  let registryQuarantine: boolean | null = null;
  if (process.env.GITHUB_ACTIONS === 'true') {
    const control = join(folder, 'registry');
    mkdirSync(control);
    writeFileSync(join(control, 'package.json'), '{"private":true}');
    await npm(control, ...flags, '@temrax/supervisor@0.9.0');
    registryQuarantine = quarantined(
      join(control, 'node_modules/@temrax/supervisor/dist/src/public-execution.js'),
    );
  }
  return {
    keeper,
    observation: {
      npm: (await npm(consumer, '--version')).stdout.trim(),
      bytes: readFileSync(keeper).length,
      identical: true,
      quarantineControl: true,
      fileQuarantine,
      packageQuarantine: quarantined(pkg),
      registryQuarantine,
      linkerSigned,
      adHoc: signature.stderr.includes('Signature=adhoc'),
      verified,
    },
  };
}
