import assert from 'node:assert/strict';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

// Keep the target outside the workspace so its own cleanup cannot mask a change.
export function plantLink(t: TestContext, kind: 'missing' | 'populated', entry: string): void {
  const root = mkdtempSync(join(tmpdir(), 'temrax-link-'));
  const target = join(root, 'target');
  t.after(() => {
    try {
      if (kind === 'missing') {
        assert.deepEqual(readdirSync(root), []);
      } else {
        assert.ok(lstatSync(target).isDirectory());
        assert.deepEqual(readdirSync(target), ['keep']);
        assert.equal(readFileSync(join(target, 'keep'), 'utf8'), 'unchanged');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  if (kind === 'populated') {
    mkdirSync(target);
    writeFileSync(join(target, 'keep'), 'unchanged');
  }
  symlinkSync(target, entry, 'junction');
  assert.ok(lstatSync(entry).isSymbolicLink());
}
