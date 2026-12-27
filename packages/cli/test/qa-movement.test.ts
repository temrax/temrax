import assert from 'node:assert/strict';
import { test } from 'node:test';
import { orderHash, templateBody, updatedEvidence } from './support/qa-order.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { title, answer, setup, withProtectedImport, withDirectCaller } from './support/qa-world.ts';

test(
  'one QA plan survives an evidence edit at review and the preliminary gate',
  compiledToyOptions(),
  async (t) => {
    const w = await setup(t);
    w.order.body = templateBody;
    await w.finish();
    const [plan] = await w.records();
    const input = w.calls()[0]!.input;
    w.order.body = updatedEvidence;
    await w.judge();
    const review = await w.review('Check the implementation.');
    assert.equal(w.calls().length, 1);
    assert.equal(plan?.binding.request, orderHash);
    for (const marker of [title, 'ACCEPT-MARK', 'WORDS-MARK']) assert.ok(input.includes(marker));
    assert.ok(!input.includes('EVID-MARK'));
    assert.ok(review.includes(answer));
    assert.ok(!review.includes('No current QA plan.'));
  },
);

test(
  'QA survives head changes and unrelated protected base movement but follows the order',
  compiledToyOptions(),
  async (t) => {
    const w = await setup(t);
    await w.finish();
    w.row.head = w.commit('src/a.ts', 'another change');
    await w.judge();
    assert.equal(w.calls().length, 1);
    w.order.title += '-2';
    await w.judge('record_stale');
    w.order.title = title;
    w.order.body = 'BODY-MARKs';
    await w.judge('record_stale');
    w.respond('**State:** owner_needed\nOther order');
    const decorated = await w.invoke('qa');
    assert.notEqual(decorated.exit, 0);
    assert.equal(decorated.line.results[0].cause, undefined);
    assert.equal((await w.records())[0]?.state, 'owner_needed');
    await w.judge('result_owner_needed');
    w.order.body = 'BODY-MARK  \t\r\n\r\n\r\n';
    await w.judge();
    const beforeMerges = w.calls().length;
    function advance(name: string) {
      w.local('switch', '-qC', 'upstream', w.row.base);
      w.row.base = w.commit(name, 'change');
      w.local('switch', '-q', 'feature');
      w.local('merge', '--no-edit', 'upstream');
      w.row.head = w.local('rev-parse', 'HEAD');
    }
    advance('docs/note.md');
    await w.judge();
    advance('src/b.ts');
    await w.judge();
    assert.equal(w.calls().length, beforeMerges);
  },
);

for (const old of [true, false])
  test(
    'QA checks paths from the ' + (old ? 'bound' : 'current') + ' base after the policy moves',
    compiledToyOptions(),
    async (t) => {
      const both = ['docs/', 'src/'];
      const w = await setup(t, false, 2, old ? both : ['src/']);
      await w.finish();
      w.local('switch', '-qc', 'upstream', w.row.base);
      w.commit('docs/note.md', 'changed in a protected directory');
      w.row.base = w.commit(
        'temrax.config.json',
        JSON.stringify({
          ...w.config,
          qa: { required: [{ role: 'qa', paths: old ? ['src/'] : both }] },
        }),
      );
      w.local('switch', '-q', 'feature');
      w.local('merge', '-X', 'ours', '--no-edit', 'upstream');
      w.row.head = w.local('rev-parse', 'HEAD');
      await w.judge('record_stale');
    },
  );

test(
  'T12: qa command plans a draft PR to non-main default branch develop and refuses a PR to main',
  compiledToyOptions(),
  async (t) => {
    const w = await setup(
      t,
      false,
      2,
      ['src/'],
      undefined,
      undefined,
      false,
      false,
      undefined,
      false,
      undefined,
      undefined,
      'develop',
    );
    // Wrong target `main` stops before any model call or record write.
    w.row.ref = 'main';
    const refused = await w.invoke('qa');
    assert.equal(refused.exit, 3, JSON.stringify(refused.line));
    assert.equal(refused.line.refusal, 'pull_refused');
    assert.match(refused.line.message, /targets main, not the default branch develop/u);
    assert.equal(w.calls().length, 0);
    assert.equal((await w.records()).length, 0);

    // Draft PR to `develop` succeeds and stores the QA plan bound to merge base.
    w.row.ref = 'develop';
    await w.finish();
    assert.equal(w.calls().length, 1);
    const [stored] = await w.records();
    assert.equal(stored?.binding.base, w.row.base);
    assert.equal(stored?.state, 'finished');
  },
);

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

test(
  'QA refuses an empty draft before calling the model when main changed a file in the QA scope',
  compiledToyOptions(),
  async (t) => {
    const w = await setup(t);
    const base = w.row.base;
    w.local('switch', '-qC', 'feature', base);
    w.local('commit', '--allow-empty', '-qm', 'Empty draft');
    w.row.head = w.local('rev-parse', 'HEAD');

    // Moving a file outside the QA scope still lets the empty draft plan cleanly.
    w.local('switch', '-qc', 'upstream', base);
    w.row.base = w.commit('docs/note.md', 'UPSTREAM-DOCS');
    w.local('switch', '-q', 'feature');
    await w.finish();
    assert.equal(w.calls().length, 1);

    // Moving a file inside the QA scope refuses before calling the model.
    w.local('switch', '-q', 'upstream');
    w.row.base = w.commit('src/a.ts', 'UPSTREAM-SRC');
    w.local('switch', '-q', 'feature');
    const blocked = await w.invoke('qa');
    assert.equal(blocked.exit, 3, JSON.stringify(blocked.line));
    assert.equal(blocked.line.refusal, 'base_moved_in_view');
    assert.match(blocked.line.message, /merge it first/iu);
    assert.equal(w.calls().length, 1);

    // Merging main into the empty draft clears the refusal.
    w.local('merge', '--no-edit', 'upstream');
    w.row.head = w.local('rev-parse', 'HEAD');
    await w.finish();
    assert.equal(w.calls().length, 2);
  },
);

test(
  'Major 3: QA includes IMAGE guidance only when command tests, OpenAI image-checker and attachments are configured',
  compiledToyOptions(),
  async (t) => {
    const w = await setup(t);
    await w.finish();
    const defaultSystem = w.calls()[0]!.args[w.calls()[0]!.args.indexOf('--system-prompt') + 1]!;
    assert.ok(!defaultSystem.includes('IMAGE {'));

    const withCommands = (attachments: boolean, stack: unknown) => ({
      ...w.config,
      schemaVersion: 10,
      evidence: {
        ...w.config.evidence,
        stack,
      },
      router: {
        ...w.config.router,
        assignments: [...w.config.router.assignments, { role: 'image-checker', profiles: ['sol'] }],
      },
      security: {
        ...w.config.security,
        providerData: w.config.security.providerData.map((entry) =>
          entry.provider === 'openai' ? { ...entry, attachments } : entry,
        ),
      },
    });
    const commandStack = {
      adapter: 'command',
      commands: [
        {
          name: 'tests',
          tool: 'node',
          args: ['tool.mjs', 'plan.json', '{reports}'],
          format: 'junit-xml',
          reports: [{ files: '{reports}/out.xml' }],
        },
      ],
    };
    const nextBase = (config: unknown) => {
      w.local('switch', '-qc', 'upstream-' + Math.random().toString(16).slice(2), w.row.base);
      w.row.base = w.commit('temrax.config.json', JSON.stringify(config));
      w.local('switch', '-q', 'feature');
      w.local('merge', '-X', 'theirs', '--no-edit', w.row.base);
      w.row.head = w.local('rev-parse', 'HEAD');
    };
    // Enabled: command adapter + image-checker + attachments: true -> guidance included.
    nextBase(withCommands(true, commandStack));
    await w.finish();
    const enabledSystem = w.calls().at(-1)!.args[
      w.calls().at(-1)!.args.indexOf('--system-prompt') + 1
    ]!;
    assert.ok(enabledSystem.includes('IMAGE {'));

    // Node adapter even with image-checker + attachments -> guidance omitted.
    nextBase(withCommands(true, { adapter: 'node' }));
    await w.finish();
    const nodeSystem = w.calls().at(-1)!.args[
      w.calls().at(-1)!.args.indexOf('--system-prompt') + 1
    ]!;
    assert.ok(!nodeSystem.includes('IMAGE {'));

    // Command adapter with attachments: false -> guidance omitted.
    nextBase(withCommands(false, commandStack));
    await w.finish();
    const noAttachmentsSystem = w.calls().at(-1)!.args[
      w.calls().at(-1)!.args.indexOf('--system-prompt') + 1
    ]!;
    assert.ok(!noAttachmentsSystem.includes('IMAGE {'));

    // B11: Command adapter with attachments: true but without image-checker assignment -> guidance omitted.
    const withoutRole = withCommands(true, commandStack);
    withoutRole.router.assignments = withoutRole.router.assignments.filter(
      (entry: { role: string }) => entry.role !== 'image-checker',
    );
    nextBase(withoutRole);
    await w.finish();
    const noRoleSystem = w.calls().at(-1)!.args[
      w.calls().at(-1)!.args.indexOf('--system-prompt') + 1
    ]!;
    assert.ok(!noRoleSystem.includes('IMAGE {'));
  },
);
