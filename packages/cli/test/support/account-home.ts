// The home of the user's account as the operating system names it. A test has a home of its own, and
// the background run after a delivery starts from the account's home only.
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import type { TestContext } from 'node:test';

export function accountHome(t: TestContext, home: string): void {
  const original = os.userInfo;
  os.userInfo = ((...args: Parameters<typeof original>) => ({
    ...original(...args),
    homedir: home,
  })) as typeof original;
  syncBuiltinESMExports();
  t.after(() => {
    os.userInfo = original;
    syncBuiltinESMExports();
  });
}
