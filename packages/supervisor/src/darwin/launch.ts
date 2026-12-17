import { spawnSync } from 'node:child_process';
import { lstatSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkedHelper } from '../artifact.ts';
import { callCause, classifyHelper } from '../helper.ts';
import type { Ticket } from '../posix/state.ts';
import { darwinBuilder } from './provision.ts';
import type { prepareDarwin } from './provision.ts';

const launcher = '/bin/launchctl';
const label = (token: string) => 'org.temrax.job.' + token;
const environment = { PATH: '/usr/bin:/bin', LC_ALL: 'C' };

function field(value: string) {
  // XML normalizes literal carriage returns. Never silently redirect a path.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/u.test(value))
    throw new Error('invalid-launch-path');
  return (
    '<string>' +
    value
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('\r', '&#13;') +
    '</string>'
  );
}

/** Only keeper metadata goes to launchd. The command travels over the channel. */
export function service(token: string, args: readonly string[]) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    '<key>Label</key>' + field(label(token)),
    '<key>ProgramArguments</key><array>' + args.map(field).join('') + '</array>',
    '<key>RunAtLoad</key><true/>',
    '<key>KeepAlive</key><false/>',
    '<key>AbandonProcessGroup</key><true/>',
    '</dict></plist>',
  ].join('\n');
}

export function bootstrap(
  host: ReturnType<typeof prepareDarwin>,
  folder: string,
  ticket: Ticket,
  timeout: string,
  socket: string,
) {
  const file = join(folder, 'service.plist');
  const args = [
    checkedHelper(host.artifact, darwinBuilder),
    'run',
    folder,
    ticket.token,
    timeout,
    host.coalition,
    socket,
  ];
  writeFileSync(file, service(ticket.token, args), { flag: 'wx', mode: 0o600 });
  const since = Date.now();
  const result = spawnSync(launcher, ['bootstrap', host.domain, file], {
    timeout: 10000,
    env: environment,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  if (result.error || result.status !== 0)
    throw classifyHelper(callCause('bootstrap', launcher, result), since);
}

// Only after terminal evidence. Removing the service never supplies that evidence.
// Leave the file for the next inspection if the desktop is unavailable.
export function retireService(folder: string, token: string) {
  const file = join(folder, 'service.plist');
  try {
    if (!lstatSync(file).isFile()) return;
    const result = spawnSync(
      launcher,
      ['bootout', 'gui/' + process.getuid!() + '/' + label(token)],
      {
        timeout: 5000,
        stdio: 'ignore',
        env: environment,
      },
    );
    if (!result.error && result.status === 0) unlinkSync(file);
  } catch {
    // A concurrent inspector may already have removed it.
  }
}
