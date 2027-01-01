import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function installFixturePytest(prefix: string, platform: NodeJS.Platform = process.platform) {
  const lib = platform === 'win32' ? 'Lib' : 'lib/python3.13';
  const folder = join(prefix, lib, 'site-packages', 'pytest');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, '__main__.py'), '');
}
