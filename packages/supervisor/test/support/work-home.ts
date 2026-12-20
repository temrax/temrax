// The CLI host fixture isolates its own settings. Git and the supervisor also read the OS
// home directly. Give them a separate, disposable home even when the runner has none.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const parent = process.platform === 'darwin' ? '/tmp' : tmpdir();
const home = realpathSync.native(mkdtempSync(join(parent, 'tw-')));
process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'] = home;
process.once('exit', () => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
