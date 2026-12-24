// The result, the answer and the mark of a work command. Repairs are in work-route-repair.test.ts,
// the bounds of a continued conversation in work-route-continuation.test.ts.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test, { after, describe } from 'node:test';
import { run } from '../src/cli.ts';
import { createPrivateFolder, placesOf } from '../src/places.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { removeWorkFixtures, workCommand } from './support/work.ts';

after(removeWorkFixtures);

describe('Work command results and continuation', { concurrency: 2 }, () => {
  test(
    'one commit through both hooks binds a result and the last private answer',
    compiledToyOptions(),
    async (t) => {
      const c = workCommand(t);
      const { f } = c;
      const output = join(f.root, 'result.json');
      const answer = join(f.root, 'answer');
      const summary = await c.invoke({ '--result': output, '--answer': answer });
      assert.equal(summary.result, output, JSON.stringify(summary));
      assert.equal(summary.probeRecord, join(f.root, 'job-record.json'));
      assert.equal(summary.exit, 0);
      const result = c.result(summary);
      assert.deepEqual(result.binding, {
        delivery: 'D1',
        base: f.base,
        head: f.git('rev-parse', 'HEAD'),
      });
      assert.equal(f.git('rev-parse', 'HEAD^'), f.base);
      assert.equal(f.git('show', 'HEAD:original'), 'changed');
      assert.equal(result.worktreeClean, true);
      assert.deepEqual(
        readFileSync(join(f.main, '.githooks', 'trace'), 'utf8')
          .trim()
          .split(/\r?\n/u),
        ['pre-commit', 'commit-msg', 'pre-commit', 'commit-msg'],
      );
      assert.equal(readFileSync(answer, 'utf8'), 'finished\nprivate last message');
      // The result names no configured role, so a mark of the job does.
      const marks = join(c.jobDirectory(summary.job), '..', '..', '..', '..', 'session-marks');
      const [mark, ...others] = readdirSync(marks);
      assert.deepEqual(others, []);
      const { kind, role, job } = JSON.parse(readFileSync(join(marks, mark!), 'utf8'));
      const own = createHash('sha256').update(`work-job\n${summary.job}`).digest('hex');
      assert.deepEqual([kind, role, job], ['job-mark', 'build', own]);
      // The worker's own commands leave none beside it.
      assert.equal(c.client.calls().at(-1)!.routed, '1');
      // Once the change has landed, its work stands under that role.
      const tree = f.git('rev-parse', 'HEAD^{tree}');
      const landed = f.git('commit-tree', tree, '-p', f.base, '-m', 'D1 Land the work (#7)');
      f.git('update-ref', 'refs/remotes/origin/main', landed);
      const root = join(f.root, 'observations');
      mkdirSync(root);
      const lines: string[] = [];
      const observer = { ...c.host, write: (line: string) => lines.push(line) };
      assert.equal(
        await run(
          ['observe', '--repository', f.main, '--root', root, '--delivery-pattern', '^D1$'],
          observer,
        ),
        0,
      );
      const report = JSON.parse(readFileSync(join(root, JSON.parse(lines[0]!).reportJson), 'utf8'));
      assert.deepEqual(
        report.deliveries.map(
          (item: { delivery: string; process: { roles: { role: string }[] } }) => [
            item.delivery,
            item.process.roles.map((entry) => entry.role),
          ],
        ),
        [['D1', ['build']]],
      );
      for (const name of ['started', 'ended'])
        assert.equal(statSync(join(c.jobDirectory(summary.job), name)).size, 0);
      assert.equal((await c.invoke({ '--result': output })).refusal, 'output_exists');
      assert.equal(c.client.calls().length, 2);
    },
  );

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
