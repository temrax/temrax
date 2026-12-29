import './support/helper-store.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { inspect } from '../src/posix/index.ts';
import { keeperSource } from '../src/posix/keeper-source.ts';

test(
  'native wait replay retains the first root status after numeric PID reuse',
  { skip: process.platform !== 'linux' },
  () => {
    const folder = mkdtempSync(join(tmpdir(), 'temrax-wait-replay-'));
    try {
      const source =
        '#define main keeper_main\n#define waitpid scripted_waitpid\n' +
        keeperSource +
        String.raw`
#undef main
#undef waitpid
#include <assert.h>
static int step;
pid_t scripted_waitpid(pid_t requested, int *status, int options) {
    assert(requested == -1 && options == WNOHANG);
    switch (step++) {
        case 0: *status = 23 << 8; return 37;
        case 1: return 0;
        case 2: *status = 9 << 8; return 37;
        default: errno = ECHILD; return -1;
    }
}
int main(void) {
    int exit_code = 125, root_reaped = 0;
    assert(reap_children(37, &exit_code, &root_reaped) == 0);
    assert(exit_code == 23 && root_reaped == 1);
    assert(reap_children(37, &exit_code, &root_reaped) == 1);
    assert(exit_code == 23 && root_reaped == 1);
    return 0;
}
`;
      const executable = join(folder, 'replay');
      const built = spawnSync(
        'cc',
        ['-x', 'c', '-', '-std=c11', '-Wall', '-Wextra', '-Werror', '-o', executable],
        {
          input: source,
          encoding: 'utf8',
          timeout: 30000,
        },
      );
      assert.equal(built.status, 0, built.stderr);
      assert.equal(spawnSync(executable, [], { timeout: 30_000 }).status, 0);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
);
test(
  'real reaper death before seal publication leaves a retryable reservation',
  { skip: process.platform !== 'linux' },
  () => {
    const folder = mkdtempSync(join(tmpdir(), 'temrax-seal-crash-'));
    const generation = join(folder, 'generation-1');
    mkdirSync(generation);
    const ticket = { slot: folder, generation: 1, token: randomUUID() };
    try {
      writeFileSync(
        join(generation, 'request'),
        JSON.stringify({
          id: randomUUID(),
          token: ticket.token,
          command: 'fixture',
          parent: { pid: process.pid, created: randomUUID() + ':0' },
        }),
      );
      const source = `
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
fs.linkSync = () => { process.kill(process.pid, 'SIGKILL'); };
syncBuiltinESMExports();
const {inspect} = await import(${JSON.stringify(new URL('../src/posix/index.ts', import.meta.url).href)});
inspect(JSON.parse(process.argv[1]));
process.exit(99);
`;
      const failed = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', source, JSON.stringify(ticket)],
        { timeout: 30_000 },
      );
      assert.equal(failed.signal, 'SIGKILL');
      assert.equal(existsSync(join(generation, 'keeper')), false);
      assert.equal(existsSync(join(generation, 'root')), false);
      assert.equal(inspect(ticket).state, 'launch-failed');
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
);
