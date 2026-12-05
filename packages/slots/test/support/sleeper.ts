// The protected process of the claim-10 oracle tests: it writes its own PID, then its own start
// time as the operating system counts it, and sleeps until it is ended (five minutes outlast any
// bounded check of a test; only an end that did not happen leaves it alive). Run as
// `node sleeper.ts <pid file>`; the start time goes to `<pid file>.start`.
import { writeFileSync } from 'node:fs';
import { processStart } from './process-stamp.ts';

const pidFile = process.argv[2];
if (pidFile === undefined) throw new Error('no pid file');
writeFileSync(pidFile, String(process.pid));
const start = processStart(process.pid);
if (start === null) throw new Error('the operating system does not know this process');
writeFileSync(`${pidFile}.start`, start);
setTimeout(() => {}, 300000);
