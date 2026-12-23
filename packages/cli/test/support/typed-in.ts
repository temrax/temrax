// A command typed in a folder of the project. It looks for gh at its usual place, and the test host
// need not have it: another program outside the project stands there. Tests answer as the platform.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import type { TestContext } from 'node:test';

export function typedIn(t: TestContext, folder: string): void {
  const original = fs.realpathSync;
  const gh = process.platform === 'win32' ? 'C:\\Program Files\\GitHub CLI\\gh.exe' : '/usr/bin/gh';
  fs.realpathSync = new Proxy(original, {
    apply(fn, self, args) {
      return args[0] === gh ? process.execPath : Reflect.apply(fn, self, args);
    },
  });
  syncBuiltinESMExports();
  t.mock.method(process, 'cwd', () => folder);
  t.after(() => {
    fs.realpathSync = original;
    syncBuiltinESMExports();
  });
}
