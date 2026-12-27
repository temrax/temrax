// Unwritable mark store resilience for a work command. The result and answer itself are in
// work-route.test.ts.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import test, { after, describe } from 'node:test';
import { createPrivateFolder, placesOf } from '../src/places.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { removeWorkFixtures, workCommand } from './support/work.ts';

after(removeWorkFixtures);

describe('Work command results and continuation', () => {
  test(
    'a store for marks that cannot be written changes no answer of a work job',
    compiledToyOptions(),
    async (t) => {
      const [healthy, broken] = [workCommand(t), workCommand(t)];
      const { sessionMarks } = placesOf(broken.host.home);
      const { platform, environment } = broken.host;
      createPrivateFolder(dirname(sessionMarks), platform, environment);
      writeFileSync(sessionMarks, 'A file in place of the folder');
      const answers = [];
      for (const c of [healthy, broken]) {
        const { job, result, probeRecord, answer, ...line } = await c.invoke();
        assert.ok(answer);
        const { attempts, worktreeClean } = c.result({ job, result, probeRecord, exit: line.exit });
        const outcomes = attempts.map(({ outcome }) => outcome);
        answers.push({ line, outcomes, worktreeClean });
      }
      assert.equal(answers[0]!.line.exit, 0);
      assert.deepEqual(answers[1], answers[0]);
      assert.equal(readdirSync(placesOf(healthy.host.home).sessionMarks).length, 1);
      assert.equal(readFileSync(sessionMarks, 'utf8'), 'A file in place of the folder');
    },
  );
});
