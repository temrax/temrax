import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, globSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { system } from './facts.ts';

export async function observeNotices(folder: string) {
  const command = join(folder, 'notices');
  execFileSync(
    'cc',
    [
      '-fobjc-arc',
      '-framework',
      'Cocoa',
      '-o',
      command,
      fileURLToPath(new URL('./notices.m', import.meta.url)),
    ],
    { timeout: 60000 },
  );
  const start = Date.now();
  const observer = spawn(command, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  const done = once(observer, 'close');
  const lines = createInterface({ input: observer.stdout })[Symbol.asyncIterator]();
  if ((await lines.next()).value !== 'ready') {
    observer.stdin.end();
    await done;
    throw new Error('Notification observer did not start');
  }
  return async () => {
    observer.stdin.end();
    const [code] = await done;
    assert.equal(code, 0);
    const result = await lines.next();
    assert.ok(!result.done, 'Notification observer did not return counts');
    const counts = JSON.parse(result.value);
    const elapsedMs = Date.now() - start;
    const jobs = globSync('cases-coalition/**/job.plist', { cwd: folder });
    const accepted = jobs.filter((path) => !existsSync(join(folder, path, '../launch-error')));
    const log = system('/usr/bin/log', [
      'show',
      '--style',
      'ndjson',
      '--last',
      Math.ceil(elapsedMs / 1000) + 's',
      '--info',
      '--predicate',
      'subsystem == "com.apple.backgroundtaskmanagement" AND eventMessage CONTAINS[c] "temrax"',
    ]);
    return {
      submitted: jobs.length,
      accepted: accepted.length,
      elapsedMs,
      ...counts,
      observedNewWindows:
        counts.panelSeen &&
        counts.onConsole &&
        counts.loginDone &&
        !counts.lockFlag &&
        !counts.unavailable &&
        counts.centerActive === counts.samples
          ? counts.newWindows
          : null,
      matchingBackgroundEvents:
        log.status === 0
          ? log.stdout.split('\n').filter((line) => line.includes('"eventMessage"')).length
          : null,
    };
  };
}
