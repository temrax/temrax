import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkDarwinKeeper } from '../macos-keeper.ts';

test('macOS keeper pins bind the extracted file to its target', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'darwin-keeper-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'keeper');
  // Fixed SHA-256 vectors for "abc" and the empty string.
  const pins = {
    arm64: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    x64: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  };
  const rejectArm = () =>
    assert.throws(
      () => checkDarwinKeeper(file, 'arm64', pins),
      /Missing or changed macOS keeper for arm64/,
    );
  rejectArm();
  writeFileSync(file, 'abc');
  checkDarwinKeeper(file, 'arm64', pins);
  assert.throws(() => checkDarwinKeeper(file, 'x64', pins), /changed macOS keeper for x64/);
  writeFileSync(file, 'abd');
  rejectArm();
  writeFileSync(file, '');
  checkDarwinKeeper(file, 'x64', pins);
  rejectArm();
  rmSync(file);
  mkdirSync(file);
  rejectArm();
});
