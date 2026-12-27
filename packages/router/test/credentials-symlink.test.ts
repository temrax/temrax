// V1.86 boundary: a job's key-file reader still follows a symlink to keys.env, while
// `temrax keys set` / `remove` refuse links. Every value is invented.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { keyFileCredentials } from '../src/credentials.ts';

const OPENAI_KEY_NAME = 'TEMRAX_EXAMPLE_OPENAI_KEY';
const VALUE = ['otter', 'lantern', 'maple', '73'].join('-');

test(
  'a router job still follows a symlink to the key file',
  { skip: process.platform === 'win32' ? 'file symlinks need privilege on Windows' : false },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), 'router-keys-link-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const targetDir = join(root, 'vault');
    const linkDir = join(root, 'home');
    mkdirSync(targetDir);
    mkdirSync(linkDir);
    const target = join(targetDir, 'keys.env');
    const link = join(linkDir, 'keys.env');
    writeFileSync(target, `${OPENAI_KEY_NAME}=${VALUE}\nTEMRAX_OTHER_PROJECT=ignored\n`);
    symlinkSync(target, link);
    const source = keyFileCredentials([link], [OPENAI_KEY_NAME]);
    assert.equal(source.read(OPENAI_KEY_NAME), VALUE);
    assert.equal(source.read('TEMRAX_OTHER_PROJECT'), undefined);
  },
);
