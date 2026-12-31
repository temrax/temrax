import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { setup, withProtectedImport, withDirectCaller } from './support/qa-world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

for (const movedFile of [
  'src/a.ts',
  '.temrax/test-concept.md',
  'src/direct.ts',
  'unprotected-direct',
  'qa-only-direct',
  'temrax.config.json',
  'temrax.config.json-effort',
] as const)
  test(
    'QA preflight when main changed ' + movedFile + ' since the merge base',
    compiledToyOptions(),
    async (t) => {
      const w =
        movedFile === 'src/direct.ts'
          ? await withProtectedImport(t, true)
          : movedFile === 'unprotected-direct' || movedFile === 'qa-only-direct'
            ? await withDirectCaller(
                t,
                movedFile === 'unprotected-direct' ? 'reviewed' : 'qa-only',
                true,
              )
            : await setup(t, true);
      const direct =
        movedFile === 'src/direct.ts' ||
        movedFile === 'unprotected-direct' ||
        movedFile === 'qa-only-direct';
      w.row.draft = false;
      if (direct) {
        w.row.head = w.commit('src/new.ts', "import './direct.ts';\n");
      }
      w.local('switch', '-qc', 'upstream', w.row.base);
      w.row.base =
        movedFile === 'temrax.config.json'
          ? w.commit(
              'temrax.config.json',
              JSON.stringify({
                ...w.config,
                qa: { required: [{ role: 'qa', paths: ['docs/', 'src/'] }] },
              }),
            )
          : movedFile === 'temrax.config.json-effort'
            ? w.commit(
                'temrax.config.json',
                JSON.stringify({
                  ...w.config,
                  models: w.config.models.map((m) =>
                    m.id === 'claude-review' ? { ...m, effort: 'low' } : m,
                  ),
                }),
              )
            : w.commit(direct ? 'src/direct.ts' : movedFile, 'UPSTREAM-CHANGE');
      w.local('switch', '-q', 'feature');
      if (movedFile === 'unprotected-direct') {
        await w.finish();
        assert.equal(w.calls().length, 1);
        return;
      }
      const blocked = await w.invoke('qa');
      assert.equal(blocked.exit, 3, JSON.stringify(blocked.line));
      assert.equal(blocked.line.refusal, 'base_moved_in_view');
      assert.match(blocked.line.message, /merge it first/iu);
      assert.deepEqual(w.stub.calls(), []);
      assert.deepEqual(await w.records(), []);
      const checkDelivery = movedFile === 'src/direct.ts' || movedFile === 'qa-only-direct';
      if (checkDelivery) {
        const behind = await w.invoke('deliver');
        assert.equal(behind.exit, 3);
        assert.deepEqual(behind.line, {
          command: 'deliver',
          exit: 3,
          refusal: 'base_changed',
          message:
            'The branch is behind main on changes that affect verification. Run "git fetch origin", then "git merge origin/main", push the branch, and run "temrax deliver" again.',
        });
        assert.deepEqual(w.service.advances(), []);
      }
      // Only after integration can delivery reach the gate with the QA plan still missing.
      w.local('merge', '-X', 'ours', '--no-edit', 'upstream');
      w.row.head = w.local('rev-parse', 'HEAD');
      if (checkDelivery) {
        const delivery = await w.invoke('deliver');
        assert.notEqual(delivery.exit, 0);
        assert.match(JSON.stringify(delivery.line), /merge the default branch first/iu);
        assert.match(JSON.stringify(delivery.line), /temrax qa/iu);
        assert.equal(delivery.exit, 1);
        assert.equal(delivery.line.outcome, 'blocked');
        assert.deepEqual(
          delivery.line.decision.reasons.filter((reason: { role: string }) => reason.role === 'qa'),
          [{ code: 'assignment_missing', role: 'qa', surface: null, record: null }],
        );
        assert.deepEqual(w.service.advances(), []);
        assert.deepEqual(w.stub.calls(), []);
        assert.deepEqual(await w.records(), []);
      }
      await w.finish();
      assert.equal(w.calls().length, 1);
    },
  );
