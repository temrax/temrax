import assert from 'node:assert/strict';
import test from 'node:test';
import { hostPath } from '../src/options.ts';

const on = (platform: NodeJS.Platform, path: string) => hostPath({ platform }, path, '--root');

test('macOS: a path through one of the three links of the system gets its real name', () => {
  assert.equal(on('darwin', '/tmp/project'), '/private/tmp/project');
  assert.equal(on('darwin', '/var/folders/x/T/project/'), '/private/var/folders/x/T/project/');
  assert.equal(on('darwin', '/tmp'), '/private/tmp');
  assert.equal(on('darwin', '/Users/../var/x'), '/private/var/x');
});

test('macOS: every other path stays as it was typed', () => {
  for (const path of [
    '/private/tmp/project',
    '/Users/person/tmp/project',
    '/tmpfiles/project',
    '/variable',
    '/tmp/../Users/person',
  ])
    assert.equal(on('darwin', path), path);
});

test('Linux and Windows keep the path as it was typed', () => {
  assert.equal(on('linux', '/tmp/project'), '/tmp/project');
  assert.equal(on('win32', 'C:\\tmp\\project'), 'C:\\tmp\\project');
});

test('a relative path is refused on every system', () => {
  for (const platform of ['darwin', 'linux', 'win32'] as const)
    assert.throws(() => on(platform, 'tmp/project'), /option --root needs a fully qualified path/u);
});
