// The supervisor's helper store of one test process: tests never provision into the user's own
// store. Importing this module gives the process (and the processes it starts with its
// environment) an owned folder below the temporary folder as `TEMRAX_HELPER_STORE`, removed when
// the process that made it exits. A process that already has a store keeps it.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guardCompilerOnHost } from './host-guard.ts';

// On a host where Smart App Control blocks fresh unsigned executables, a test that was not skipped
// for it still cannot start the compiler: it fails here instead (see host-guard.ts).
guardCompilerOnHost();

const VARIABLE = 'TEMRAX_HELPER_STORE';
const system = (tool: string) => join(process.env.SystemRoot!, 'System32', tool);

/** A fresh folder below the temporary folder that only the user may write, in its long form. */
export function privateTestFolder(prefix: string): string {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  if (process.platform === 'win32') {
    const sid = /"(S-1-[0-9-]+)"\s*$/i.exec(
      execFileSync(system('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
        encoding: 'utf8',
        windowsHide: true,
      }),
    )![1]!;
    execFileSync(
      system('icacls.exe'),
      [folder, '/inheritance:r', '/grant:r', '*' + sid + ':(OI)(CI)F'],
      { stdio: 'ignore', windowsHide: true },
    );
  }
  return folder;
}

// A store this support made, as a parent test process passes it on: kept. A store the environment
// names otherwise (an operator's setting) is never used by tests.
const MARK = 'TEMRAX_TEST_HELPER_STORE';
if (process.env[VARIABLE] === undefined || process.env[MARK] !== process.env[VARIABLE]) {
  const store = privateTestFolder('temrax-helper-store-');
  process.env[VARIABLE] = store;
  process.env[MARK] = store;
  process.once('exit', () => {
    try {
      rmSync(store, { recursive: true, force: true });
    } catch {
      // A helper a detached keeper still runs stays until the temporary folder is cleaned.
    }
  });
}

/** This process's helper store. */
export const testHelperStore: string = process.env[VARIABLE]!;

/**
 * A helper store of the test's own for the rest of `t` (a test that injects helper failures never
 * records them in the store its file shares); the process's store is back after the test.
 */
export function freshHelperStore(t: { after(fn: () => void): void }): string {
  const previous = process.env[VARIABLE];
  const store = privateTestFolder('temrax-helper-store-');
  process.env[VARIABLE] = store;
  process.env[MARK] = store;
  t.after(() => {
    process.env[VARIABLE] = previous;
    process.env[MARK] = previous;
    try {
      rmSync(store, { recursive: true, force: true });
    } catch {
      // A helper a detached keeper still runs stays until the temporary folder is cleaned.
    }
  });
  return store;
}
