// Close the real listener as soon as the first worker starts. The browser cannot start another one.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { ui } from '../src/ui.ts';
import { lastPage } from '../src/ui/last-page.ts';
import { startLivePage, type LivePage } from '../src/ui/live-service.ts';
import { runLivePage } from '../src/ui/live-session.ts';
import { writeStartFile } from '../src/ui/start-file.ts';
import { MAIN, PATTERN, observed } from './support/observed.ts';
import { dataOf } from './support/page.ts';
import { makeWorld } from './support/world.ts';

const resources = () =>
  process
    .getActiveResourcesInfo()
    .filter((name) => /^(?:MessagePort|FSEventWrap|TCPServerWrap|Timeout|ProcessWrap)$/u.test(name))
    .sort();

for (const saved of [true, false]) {
  test(
    saved
      ? 'closing the live tab uses the complete file without a second collection'
      : 'closing the live tab finishes the first collection once without reopening',
    async (t) => {
      const world = makeWorld(t);
      const { host, home, lines } = world;
      const { repository, store } = observed(world, { schemaVersion: 2 });
      const args = [
        '--repository',
        repository,
        '--root',
        store,
        '--main',
        MAIN,
        '--delivery-pattern',
        PATTERN,
      ];
      const variable = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
      const previous = process.env[variable];
      process.env[variable] = home;
      t.after(() => {
        if (previous === undefined) delete process.env[variable];
        else process.env[variable] = previous;
      });
      let prior = null;
      if (saved) {
        assert.equal(await ui([...args, '--no-open'], host), 0);
        const { page } = JSON.parse(lines.pop()!);
        const source = {
          repository,
          folder: basename(page, '.html'),
          account: async () => undefined,
        };
        prior = await lastPage(host, source, args);
        assert.ok(prior);
      }
      const before = resources();
      const interrupts = process.listenerCount('SIGINT');
      let service: LivePage;
      let file = '';
      let origin = '';
      let opens = 0;
      const started = Promise.withResolvers<void>();
      const result = runLivePage(
        {
          ...host,
          output(channel, bytes) {
            host.output(channel, bytes);
            if (world.output.stderr.includes('Live page open.')) started.resolve();
          },
        },
        args,
        repository,
        async (address, consumed) => {
          opens++;
          file = writeStartFile(home, address, consumed);
          const url = new URL(address);
          origin = url.origin;
          const headers: Record<string, string> = { origin, 'content-type': 'application/json' };
          const post = async (route: string, data: object) => {
            const response = await fetch(origin + route, {
              method: 'POST',
              headers,
              body: JSON.stringify(data),
            });
            assert.equal(response.status, 200);
            return response.json();
          };
          const { right } = await post('/open', { code: url.hash.slice(6) });
          headers.authorization = 'Bearer ' + right;
          await post('/state', { since: 0 });
          await started.promise;
          await service.stop();
          return true;
        },
        async () => prior,
        async (shell) => {
          service = await startLivePage(shell);
          t.after(() => service.stop());
          return service;
        },
      );
      assert.equal(await result, 'live');
      assert.equal(opens, 1);
      assert.equal(lines.length, 1);
      const record = JSON.parse(lines[0]!);
      assert.equal(record.exit, 0);
      assert.equal(record.opened, true);
      assert.equal(record.journal, saved ? 'stored' : 'collected');
      if (saved) assert.equal(record.page, prior!.page);
      assert.equal(dataOf(readFileSync(record.page, 'utf8')).journal.state, 'collected');
      const reports = join(store, '.temrax', 'observation', 'operational', 'reports');
      assert.equal(readdirSync(reports).filter((name) => name.endsWith('.json')).length, 1);
      assert.equal(
        world.output.stderr.split('Finishing the first collection').length - 1,
        saved ? 0 : 1,
      );
      assert.equal(existsSync(file), false);
      assert.equal(process.listenerCount('SIGINT'), interrupts);
      await assert.rejects(fetch(origin));
      await setImmediate();
      assert.deepEqual(resources(), before);
    },
  );
}
