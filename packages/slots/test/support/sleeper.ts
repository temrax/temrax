// The protected process of the claim-10 oracle tests: it writes its own PID, then its own process
// identity (PID and start time as the operating system counts it, from the host's identity probe)
// to `<pid file>.identity`, and sleeps until it is ended (five minutes outlast any bounded check of
// a test; only an end that did not happen leaves it alive). Run as `node sleeper.ts <pid file>`.
// An identity it cannot get goes to `<pid file>.error`, so that the test fails at once with the
// cause.
import '../../../supervisor/test/support/helper-store.ts';
import { writeFileSync } from 'node:fs';
import { realProbe } from './probe.ts';

const pidFile = process.argv[2];
if (pidFile === undefined) throw new Error('no pid file');
writeFileSync(pidFile, String(process.pid));
try {
  writeFileSync(`${pidFile}.identity`, JSON.stringify(realProbe().current()));
} catch (error) {
  writeFileSync(`${pidFile}.error`, String(error));
  throw error;
}
setTimeout(() => {}, 300000);
