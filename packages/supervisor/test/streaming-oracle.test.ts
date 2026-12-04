import './support/helper-store.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { keeperSource } from '../src/posix/keeper-source.ts';
import { witness, survives, holdsOutput, cleanup } from './posix-oracle.ts';

// The unchanged independent OS observer is extended to streaming output. The planted
// defect replaces all-descendants-reaped with root-reaped, which must fail this oracle.
for (const planted of [false, true])
  test(
    'streaming independent oracle ' +
      (planted ? 'catches a false end proof' : 'accepts the real end proof'),
    { skip: process.platform !== 'linux' },
    async () => {
      const folder = mkdtempSync(join(tmpdir(), 'temrax-stream-oracle-')),
        token = randomUUID(),
        exe = join(folder, 'keeper-binary');
      const source = planted
        ? keeperSource.replace(
            'empty = reap_children(root, &root_exit, &root_reaped);',
            'reap_children(root, &root_exit, &root_reaped); empty = root_reaped;',
          )
        : keeperSource;
      const build = spawnSync(
        'cc',
        ['-x', 'c', '-', '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-o', exe],
        { input: source, encoding: 'utf8' },
      );
      assert.equal(build.status, 0, build.stderr);
      const fixture = fileURLToPath(new URL('./fixtures/process-tree.mjs', import.meta.url));
      const child = spawn(
        exe,
        [folder, token, 'stream:5000', folder, process.execPath, fixture, folder, 'closed-pipe'],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      child.stdin.end();
      child.stdout.resume();
      child.stderr.resume();
      const ended = new Promise<void>((resolve) => child.once('close', () => resolve()));
      const until = async (check: () => boolean) => {
        const end = Date.now() + 5000;
        while (!check()) {
          assert.ok(Date.now() < end);
          await delay(10);
        }
      };
      try {
        await until(() => existsSync(join(folder, 'leaf.json')));
        const leaf = witness(folder, 'leaf');
        await until(() => !survives(witness(folder, 'root')) && !holdsOutput(leaf));
        assert.equal(survives(leaf), true);
        if (planted) {
          await until(() => existsSync(join(folder, 'receipt')));
          assert.equal(
            survives(leaf),
            true,
            'independent oracle rejects the planted terminal receipt',
          );
        } else {
          await delay(80);
          assert.equal(existsSync(join(folder, 'receipt')), false);
          writeFileSync(join(folder, 'cancel'), token);
          await ended;
          assert.equal(survives(leaf), false);
          assert.equal(existsSync(join(folder, 'receipt')), true);
        }
      } finally {
        writeFileSync(join(folder, 'cancel'), token);
        for (const role of ['root', 'branch', 'leaf'])
          if (existsSync(join(folder, role + '.json'))) cleanup(witness(folder, role));
        await ended;
        rmSync(folder, { recursive: true, force: true });
      }
    },
  );
