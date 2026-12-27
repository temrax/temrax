// Release version-only changes in `temrax gate queue-plan` and `temrax verify queue-run`.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { judgePreliminary } from '@temrax/gate';
import { parseCiRecord } from '@temrax/schema/ci';
import { parseVerifyRecord } from '@temrax/schema/verify';
import { recordDigest, repositoryHead } from '@temrax/verify';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { projectText } from '../../gate/test/support/world.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import {
  cloneAt,
  commitOnto,
  git,
  groupCommit,
  groupCommitOn,
  planLine,
  REPOSITORY,
} from './support/gate-queue-plan.ts';
import { queueWorld } from './support/queue-world.ts';
import { gitPath } from './support/world.ts';

test('a version change plans only release consistency in the project queue, never in another repository or with extra code', async (t) => {
  const config = projectText({
    version: 9,
    required: [{ role: 'review', paths: ['packages/cli/'] }],
    extra: {
      operation: { mode: 'single-user' },
      qa: { required: [{ role: 'qa', paths: ['packages/cli/'] }] },
    },
  });
  const fixture = queueWorld(t, JSON.parse(config));
  const check = 'scripts/test/release-version.test.ts';
  const manifests = (version: string) => {
    const files: Record<string, string> = {};
    for (const folder of ['cli', ...Array.from({ length: 24 }, (_, i) => 'part-' + i)]) {
      const manifest =
        folder === 'cli'
          ? { name: 'temrax', version, dependencies: { '@temrax/part-0': 'workspace:' + version } }
          : { name: '@temrax/' + folder, version };
      files['packages/' + folder + '/package.json'] = JSON.stringify(manifest, null, 2) + '\n';
    }
    files['pnpm-lock.yaml'] = '        specifier: workspace:' + version + '\n';
    return files;
  };
  const base = commitOnto(fixture, fixture.candidate, {
    'package.json': JSON.stringify({
      scripts: { test: 'node --test "test/*.test.mjs" "scripts/test/*.test.ts"' },
    }),
    [check]: "import test from 'node:test'; test('release',()=>{});\n",
    'CHANGELOG.md': '## 3.0.0\n',
    ...manifests('3.0.0'),
  });
  const world = { ...fixture, base };
  const pure = commitOnto(world, base, {
    'CHANGELOG.md': '## 3.0.1\n\nFix.\n\n## 3.0.0\n',
    ...manifests('3.0.1'),
  });
  const mixed = commitOnto(world, pure, { 'example.ts': 'export const example=3;\n' });
  for (const [name, repo, head] of [
    ['patch', 'temrax/temrax', pure],
    ['mixed', 'temrax/temrax', mixed],
    ['other', REPOSITORY, pure],
  ] as const) {
    const { group } = groupCommit(world, head);
    const judged = await judgePreliminary({
      git: { repository: world.repository, git: gitPath() },
      subject: { repository: repo, pullRequest: 7, base, head, merge: group },
      contract: recordDigest(repositoryHead()),
      green: null,
      verification: null,
      viewOf: async () => assert.fail('no review records'),
    });
    assert.equal(judged.status, 'judged', JSON.stringify(judged));
    assert.deepEqual(
      judged.judgement.required.assignments.map((a) => a.role).sort(),
      name === 'patch' ? [] : ['qa', 'review'],
      name,
    );
    assert.ok(judged.judgement.reasons.some((r) => r.code === 'verify_missing'));
    const out = join(world.root, 'plan-' + name);
    const args = planLine(world, head, group, out).map((arg) => arg.replace(REPOSITORY, repo));
    args.splice(args.indexOf('--pin-tag'), 2, '--parts');
    assert.equal(await run(args, world.host), EXIT.passed, JSON.stringify(world.line()));
    const manifest = parseCiRecord(
      readFileSync(join(out, 'manifest.json'), 'utf8'),
      'ci-verify-plan',
    );
    assert.equal(manifest.schemaVersion, 2);
    const original = parseVerifyRecord(
      readFileSync(join(out, 'evidence', manifest.binding.basePlan), 'utf8'),
      'base-plan',
    );
    const members = original.steps.flatMap((step) => step.members).sort();
    assert.deepEqual(members, name === 'patch' ? [check] : [check, 'test/a.test.mjs'], name);
    if (name !== 'patch') continue;
    git(world, 'update-ref', 'refs/heads/toy-release', group);
    // V must bind the same single release test in both the partitioned and direct runner.
    const checkout = join(world.root, 'version-checkout');
    cloneAt(world, checkout, group);
    const direct = join(world.root, 'plan-direct');
    const single = planLine(world, head, group, direct).map((arg) => arg.replace(REPOSITORY, repo));
    assert.equal(await run(single, world.host), EXIT.passed, JSON.stringify(world.line()));
    assert.equal(manifest.parts.length, 1);
    const part = manifest.parts[0]!;
    const assignment = [
      '--plan-digest',
      createHash('sha256')
        .update(readFileSync(join(out, 'manifest.json')))
        .digest('hex'),
      '--part',
      String(part.index),
      '--parts',
      '1',
      ...part.tools.flatMap((tool) => [
        '--part-tool',
        tool.name + '@' + tool.version + ':' + tool.digest,
      ]),
    ];
    for (const [plan, extra] of [
      [direct, []],
      [out, assignment],
    ] as const) {
      const verify = [
        'verify',
        'queue-run',
        '--repository',
        checkout,
        '--plan',
        plan,
        '--out',
        plan + '-result',
        '--attempt',
        '1',
        '--git',
        gitPath(),
        ...extra,
      ];
      assert.equal(await run(verify, world.host), EXIT.passed, JSON.stringify(world.line()));
      assert.equal(world.line().outcome, 'ran');
    }
  }
  const teamBase = commitOnto(world, base, {
    'temrax.config.json': JSON.stringify({ ...JSON.parse(config), ...teamProject }),
  });
  const teamHead = commitOnto(world, teamBase, {
    'CHANGELOG.md': '## 3.0.1\n\nFix.\n\n## 3.0.0\n',
    ...manifests('3.0.1'),
  });
  const team = await judgePreliminary({
    git: { repository: world.repository, git: gitPath() },
    subject: {
      repository: 'temrax/temrax',
      pullRequest: 7,
      base: teamBase,
      head: teamHead,
      merge: groupCommitOn(world, teamBase, teamHead).group,
    },
    contract: recordDigest(repositoryHead()),
    green: null,
    verification: null,
    viewOf: async () => assert.fail('no review records'),
  });
  assert.equal(team.status, 'judged', JSON.stringify(team));
  assert.deepEqual(team.judgement.required.assignments.map((a) => a.role).sort(), ['qa', 'review']);
});
