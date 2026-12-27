import assert from 'node:assert/strict';
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { qaBaseMoved, qaResults } from '../src/index.ts';
import { gateRepository } from './support/repository.ts';
import { configOf, projectText, received, roleResult } from './support/world.ts';

const options = {
  version: 8,
  extra: { qa: { required: [{ role: 'qa', paths: ['src/'] }] } },
} as const;
const config = configOf(options);
const original = (base: string) => received(roleResult({ base, head: base }));

for (const [label, paths, stale] of [
  ['unprotected', ['other.ts'], false],
  ['other role', ['lib/body.ts'], true],
  ['directory', ['LIB/'], true],
  ['whole repository', 'repository', true],
] as const) {
  test('QA import boundary: ' + label, async (t) => {
    const rules = {
      ...options,
      required: [
        { role: 'review', paths: ['elsewhere/'] },
        { role: 'second-review', paths },
      ],
    };
    const repo = gateRepository(t, {
      config: rules,
      baseFiles: { 'lib/body.ts': 'export function value(){return 1;}' },
      delivery: { 'src/a.ts': "import '../lib/body.ts';" },
    });
    const plan = original(repo.base);
    for (const [file, value, expected] of [
      ['lib/body.ts', 'export function value(){return 2;}', stale],
      [
        'temrax.config.json',
        projectText({
          ...rules,
          required: [...rules.required, { role: 'qa', paths: ['unused.ts'] }],
        }),
        true,
      ],
    ] as const) {
      const base = repo.commitOn(repo.base, { [file]: value });
      const subject = { base, head: repo.head };
      const now = resolveConfig({
        project: file === 'temrax.config.json' ? value : projectText(rules),
      });
      const [entry] = await qaResults(repo.git, subject, now, plan.record.binding.request, [plan]);
      assert.equal(entry?.validity.status, expected ? 'stale' : 'effective', file);
      assert.equal(await qaBaseMoved(repo.git, subject, repo.base, now), expected, file);
    }
  });
}

test('QA distinguishes inherited and authored import changes after integration', async (t) => {
  const rules = { ...options, required: [{ role: 'review', paths: ['src/a.ts'] }] };
  const path = 'src/helper.ts';
  const repo = gateRepository(t, {
    config: rules,
    baseFiles: { [path]: 'first' },
    delivery: { 'src/a.ts': "import './helper.ts';" },
  });
  const plan = original(repo.base);
  const base = repo.commitOn(repo.base, { [path]: 'upstream' });
  const merged = repo.mergeOf(base, repo.head);
  const authored = repo.commitOn(merged, { [path]: 'author' });
  for (const [head, expected] of [
    [merged, 'effective'],
    [authored, 'stale'],
  ] as const) {
    const [entry] = await qaResults(
      repo.git,
      { base, head },
      configOf(rules),
      plan.record.binding.request,
      [plan],
    );
    assert.equal(entry?.validity.status, expected);
  }
});

test('unprotected imports leave the fallback scope intact even with repository QA', async (t) => {
  for (const paths of [['src/'], 'repository'] as const) {
    const rules = {
      version: 8 as const,
      required: [{ role: 'review', paths: ['src/a.ts'] }],
      extra: { qa: { required: [{ role: 'qa', paths }] } },
    };
    const repo = gateRepository(t, {
      config: rules,
      baseFiles: { 'src/helper.ts': 'first' },
      delivery: { 'src/a.ts': "import './helper.ts';" },
    });
    const plan = original(repo.base);
    const computed = repo.commitOn(repo.head, { 'src/a.ts': 'require(target);' });
    for (const [head, file, expected] of [
      [repo.head, 'src/helper.ts', false],
      [repo.head, 'src/neighbour.ts', false],
      [computed, 'src/neighbour.ts', true],
      [computed, 'docs/note.md', paths === 'repository'],
    ] as const) {
      const base = repo.commitOn(repo.base, { [file]: 'upstream' });
      const now = configOf(rules);
      const [entry] = await qaResults(repo.git, { base, head }, now, plan.record.binding.request, [
        plan,
      ]);
      assert.equal(entry?.validity.status, expected ? 'stale' : 'effective', file);
      assert.equal(await qaBaseMoved(repo.git, { base, head }, repo.base, now), expected, file);
    }
  }
});

test('adding or removing an unused QA path invalidates credit and preflight', async (t) => {
  const wider = {
    ...options,
    extra: { qa: { required: [{ role: 'qa', paths: ['src/', 'unused/'] }] } },
  };
  for (const [before, after] of [
    [options, wider],
    [wider, options],
  ] as const) {
    const repo = gateRepository(t, { config: before, delivery: { 'src/a.ts': 'changed' } });
    const plan = original(repo.base);
    const base = repo.commitOn(repo.base, { 'temrax.config.json': projectText(after) });
    const subject = { base, head: repo.head };
    const now = configOf(after);
    const [entry] = await qaResults(repo.git, subject, now, plan.record.binding.request, [plan]);
    assert.equal(entry?.validity.status, 'stale');
    assert.equal(await qaBaseMoved(repo.git, subject, repo.base, now), true);
  }
});

test('QA still binds a direct import the author changes when its upstream version moves', async (t) => {
  const rules = { ...options, required: [{ role: 'review', paths: ['src/'] }] };
  const repo = gateRepository(t, {
    config: rules,
    baseFiles: { 'lib/body.ts': 'first' },
    delivery: { 'src/a.ts': "import '../lib/body.ts';", 'lib/body.ts': 'author' },
  });
  const plan = original(repo.base);
  const now = configOf(rules);
  const subject = {
    head: repo.head,
    base: repo.commitOn(repo.base, { 'lib/body.ts': 'upstream' }),
  };
  const [entry] = await qaResults(repo.git, subject, now, plan.record.binding.request, [plan]);
  assert.equal(entry?.validity.status, 'stale');
  assert.equal(await qaBaseMoved(repo.git, subject, repo.base, now), true);
});

// The arrows in the fixture are A -> D -> T and A -> outside. U has no edges.
// Expected answers are fixed here, independently of path and reference matching.
test('one original QA plan follows the package and one reference hop across clean merges', async (t) => {
  const a = "import './d.js';\nimport '../outside.ts';\n\nexport const value = 1;\n";
  const repo = gateRepository(t, {
    config: options,
    baseFiles: {
      'src/a.ts': a,
      'src/d.ts': "import './t.ts';",
      'src/t.ts': 'old',
      'outside.ts': 'old',
      'src/u.ts': 'old',
      'docs/non-qa.md': 'line1\nline2\nline3\nline4\nline5\nline6\n',
    },
    delivery: {
      'src/a.ts': a.replace('1', '2'),
      'docs/non-qa.md': 'line1\nline2\nline3\nline4\nline5\nline6-cand\n',
    },
  });
  const plan = original(repo.base);
  const order = plan.record.binding.request;
  const cases: [string, Record<string, string | null>, string][] = [
    ['neighbours', { 'src/u.ts': 'new', 'src/next.ts': 'new' }, 'effective'],
    ['transitive', { 'src/t.ts': 'new' }, 'effective'],
    [
      'non-qa edited file',
      { 'docs/non-qa.md': 'line1-up\nline2\nline3\nline4\nline5\nline6\n' },
      'effective',
    ],
    ['own file', { 'src/a.ts': '// upstream\n' + a }, 'stale'],
    ['direct', { 'src/d.ts': 'new' }, 'stale'],
    ['direct and unrelated', { 'src/u.ts': 'new', 'src/d.ts': 'new' }, 'stale'],
    ['outside scope', { 'outside.ts': 'new' }, 'stale'],
    ['deleted target', { 'outside.ts': null }, 'stale'],
  ];
  for (const [label, upstream, expected] of cases) {
    const base = repo.commitOn(repo.base, upstream);
    const mergedHead = repo.mergeOf(base, repo.head);
    for (const [mode, head] of [
      ['merged', mergedHead],
      ['unmerged', repo.head],
    ] as const) {
      const [entry] = await qaResults(repo.git, { base, head }, config, order, [plan]);
      assert.equal(entry?.validity.status, expected, `${label} (${mode})`);
      assert.equal(entry?.digest, plan.digest);
    }
  }
  // Deleting a judged file still checks its base-side references on merged and unmerged main.
  const deletedHead = repo.commitOn(repo.base, { 'src/a.ts': null });
  const movedDirect = repo.commitOn(repo.base, { 'src/d.ts': 'edited' });
  const movedNeighbour = repo.commitOn(repo.base, { 'src/u.ts': 'edited' });
  for (const [label, base, head, expected] of [
    ['deleted judged + moved direct (unmerged)', movedDirect, deletedHead, 'stale'],
    [
      'deleted judged + moved direct (merged)',
      movedDirect,
      repo.mergeOf(movedDirect, deletedHead),
      'stale',
    ],
    ['deleted judged + moved neighbour (unmerged)', movedNeighbour, deletedHead, 'effective'],
    [
      'deleted judged + moved neighbour (merged)',
      movedNeighbour,
      repo.mergeOf(movedNeighbour, deletedHead),
      'effective',
    ],
  ] as const) {
    const [entry] = await qaResults(repo.git, { base, head }, config, order, [plan]);
    assert.equal(entry?.validity.status, expected, label);
  }
});

test('a relative Python import identifies its own sibling even when another has the same name', async (t) => {
  const repo = gateRepository(t, {
    config: options,
    baseFiles: {
      'src/a/use.py': 'pass',
      'src/a/price.py': 'price = 1',
      'src/b/price.py': 'price = 2',
    },
    delivery: { 'src/a/use.py': 'from . import price' },
  });
  const plan = original(repo.base);
  for (const [path, expected] of [
    ['src/a/price.py', 'stale'],
    ['src/b/price.py', 'effective'],
  ] as const) {
    const base = repo.commitOn(repo.base, { [path]: 'price = 3' });
    for (const head of [repo.head, repo.mergeOf(base, repo.head)]) {
      const [entry] = await qaResults(
        repo.git,
        { base, head },
        config,
        plan.record.binding.request,
        [plan],
      );
      assert.equal(entry?.validity.status, expected, path);
    }
  }
});

test('QA checks both sides of a changed import and ignores unjudged sources', async (t) => {
  const repo = gateRepository(t, {
    config: options,
    baseFiles: {
      'src/a.py': 'from . import old',
      'src/old.py': 'old',
      'src/new.py': 'old',
      'src/other.py': 'old',
    },
    delivery: { 'src/a.py': 'from . import new', 'helper.py': 'import other' },
  });
  const plan = original(repo.base);
  for (const [path, expected] of [
    ['src/old.py', 'stale'],
    ['src/new.py', 'stale'],
    ['src/other.py', 'effective'],
  ] as const) {
    const base = repo.commitOn(repo.base, { [path]: 'new' });
    const head = repo.mergeOf(base, repo.head);
    const [entry] = await qaResults(repo.git, { base, head }, config, plan.record.binding.request, [
      plan,
    ]);
    assert.equal(entry?.validity.status, expected, path);
  }
});

test('QA follows the order, role paths and selected profile, independent of other settings', async (t) => {
  const repo = gateRepository(t, { config: options });
  const plan = original(repo.base);
  const order = plan.record.binding.request;
  const text = projectText(options);
  const unrelatedRoleAndProfile = text
    .replace('"xhigh"', '"high"')
    .replace('"sol",\n          "fable"', '"fable",\n          "sol"');
  const cases = [
    ['unrelated profile and role', unrelatedRoleAndProfile, 'effective'],
    ['same name, new effort', text.replace(/("id": "opus"[^}]+)"high"/u, '$1"low"'), 'stale'],
    ['same name, new model', text.replace('claude-opus-5-5', 'claude-opus-5-6'), 'stale'],
    [
      'same name, new family',
      text.replace(/("id": "opus"[^}]+)"claude"/u, '$1"other-family"'),
      'stale',
    ],
    [
      'same name, new provider',
      text.replace(/("id": "opus"[^}]+)"anthropic"/u, '$1"openai"'),
      'stale',
    ],
    ['new assignment', text.replace('"opus"', '"fable"'), 'stale'],
    ['new paths', text.replace('"src/"', '"more/", "src/"'), 'stale'],
    [
      'paths changed to repository',
      text.replace('"paths": [\n          "src/"\n        ]', '"paths": "repository"'),
      'stale',
    ],
  ] as const;
  for (const [label, project, expected] of cases) {
    assert.notEqual(project, text, label);
    const base = repo.commitOn(repo.base, { 'temrax.config.json': project });
    const head = repo.mergeOf(base, repo.head);
    const [entry] = await qaResults(repo.git, { base, head }, resolveConfig({ project }), order, [
      plan,
    ]);
    assert.equal(entry?.validity.status, expected, label);
  }
  // Mismatched recorded profile.used field (effort) is stale even when binding.base === subject.base.
  const wrongEffort = received({
    ...plan.record,
    profile: {
      ...plan.record.profile,
      used: { ...plan.record.profile.used, effort: 'low' },
    },
  });
  const [wrongEffortEntry] = await qaResults(repo.git, repo, config, order, [wrongEffort]);
  assert.equal(wrongEffortEntry?.validity.status, 'stale', 'mismatched record effort on same base');
  // Existing schema v3 team QA record stays effective across an unrelated neighbour move without migration.
  const teamPlan = received({
    ...plan.record,
    schemaVersion: 3,
    team: { account: 'alice' },
  });
  const neighbourBase = repo.commitOn(repo.base, { 'src/neighbour.ts': 'export const n = 1;\n' });
  const [teamEntry] = await qaResults(
    repo.git,
    { base: neighbourBase, head: repo.mergeOf(neighbourBase, repo.head) },
    config,
    order,
    [teamPlan],
  );
  assert.equal(teamEntry?.validity.status, 'effective', 'v3 team record without migration');
  const missing = original('f'.repeat(40));
  for (const [request, record, expected] of [
    [order, missing, 'unknown'],
    [order, plan, 'effective'],
    ['0'.repeat(64), plan, 'stale'],
  ] as const) {
    const [entry] = await qaResults(repo.git, repo, config, request, [record]);
    assert.equal(entry?.validity.status, expected);
  }
});

test('a plan written on an empty draft follows the later candidate diff (R7 and R8)', async (t) => {
  const repo = gateRepository(t, {
    config: options,
    baseFiles: {
      'src/judged.ts': 'export const j = 1;\n',
      'src/neighbour.ts': 'export const n = 1;\n',
    },
    delivery: {},
  });
  const plan = original(repo.base);
  const order = plan.record.binding.request;
  const movedMain = repo.commitOn(repo.base, { 'src/neighbour.ts': 'export const n = 2;\n' });

  // R7: candidate edits src/judged.ts after main edited src/neighbour.ts -> effective.
  const r7Head = repo.mergeOf(
    movedMain,
    repo.commitOn(repo.base, { 'src/judged.ts': 'export const j = 2;\n' }),
  );
  const [r7] = await qaResults(repo.git, { base: movedMain, head: r7Head }, config, order, [plan]);
  assert.equal(r7?.validity.status, 'effective');

  // R8: candidate edits src/neighbour.ts after main edited src/neighbour.ts -> stale.
  const r8Head = repo.commitOn(movedMain, { 'src/neighbour.ts': 'export const n = 3;\n' });
  const [r8] = await qaResults(repo.git, { base: movedMain, head: r8Head }, config, order, [plan]);
  assert.equal(r8?.validity.status, 'stale');
});

test('unreadable stored versions of a judged file yield unknown instead of effective (R10)', async (t) => {
  const a = "import './d.ts';\nexport const value = 1;\n";
  const repo = gateRepository(t, {
    config: options,
    baseFiles: { 'src/a.ts': a, 'src/d.ts': 'export const d = 1;\n' },
    delivery: { 'src/a.ts': a.replace('1', '2') },
  });
  const plan = original(repo.base);
  const order = plan.record.binding.request;
  const base = repo.commitOn(repo.base, { 'src/d.ts': 'export const d = 2;\n' });
  const head = repo.mergeOf(base, repo.head);

  // Twin R3: intact blobs detect the direct import change as stale.
  const [twin] = await qaResults(repo.git, { base, head }, config, order, [plan]);
  assert.equal(twin?.validity.status, 'stale');

  // Remove every loose blob object of src/a.ts so every stored version is unreadable.
  for (const rev of [base, head]) {
    const blob = repo.run('rev-parse', `${rev}:src/a.ts`);
    const file = join(repo.git.repository, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
    chmodSync(file, 0o666);
    rmSync(file, { force: true });
  }
  const [entry] = await qaResults(repo.git, { base, head }, config, order, [plan]);
  assert.equal(entry?.validity.status, 'unknown');
});

test('QA always compares .temrax/test-concept.md regardless of qa.required paths', async (t) => {
  const repo = gateRepository(t, {
    config: options,
    baseFiles: {
      'src/a.ts': 'export const a = 1;\n',
      'docs/other.md': 'old\n',
      '.temrax/test-concept.md': 'v1\n',
    },
    delivery: { 'src/a.ts': 'export const a = 2;\n' },
  });
  const plan = original(repo.base);
  const order = plan.record.binding.request;
  for (const [label, upstream, expected] of [
    ['unrelated docs change', { 'docs/other.md': 'new\n' }, 'effective'],
    ['concept edited', { '.temrax/test-concept.md': 'v2\n' }, 'stale'],
    ['concept deleted', { '.temrax/test-concept.md': null }, 'stale'],
    ['concept case variant', { '.TEMRAX/Test-Concept.md': 'v3\n' }, 'stale'],
  ] as const) {
    const base = repo.commitOn(repo.base, upstream);
    const head = repo.mergeOf(base, repo.head);
    const [entry] = await qaResults(repo.git, { base, head }, config, order, [plan]);
    assert.equal(entry?.validity.status, expected, label);
  }
  // Adding a concept file when none existed at the plan base also invalidates the plan.
  const withoutConcept = gateRepository(t, {
    config: options,
    baseFiles: { 'src/a.ts': 'export const a = 1;\n' },
    delivery: { 'src/a.ts': 'export const a = 2;\n' },
  });
  const addedPlan = original(withoutConcept.base);
  const addedBase = withoutConcept.commitOn(withoutConcept.base, {
    '.temrax/test-concept.md': 'new concept\n',
  });
  const addedHead = withoutConcept.mergeOf(addedBase, withoutConcept.head);
  const [addedEntry] = await qaResults(
    withoutConcept.git,
    { base: addedBase, head: addedHead },
    config,
    addedPlan.record.binding.request,
    [addedPlan],
  );
  assert.equal(addedEntry?.validity.status, 'stale', 'concept added');
  // Modifying .temrax/test-concept.md ONLY on candidate (main unchanged) keeps the plan effective.
  const candConceptHead = repo.commitOn(repo.head, { '.temrax/test-concept.md': 'cand-only\n' });
  const [candConceptEntry] = await qaResults(
    repo.git,
    { base: repo.base, head: candConceptHead },
    config,
    order,
    [plan],
  );
  assert.equal(candConceptEntry?.validity.status, 'effective', 'candidate-only concept edit keeps');
});

test('qaBaseMoved refuses an empty draft when main moved a file in the QA scope', async (t) => {
  const repo = gateRepository(t, {
    config: options,
    baseFiles: { 'src/a.ts': 'export const a = 1;\n', 'docs/note.md': 'old\n' },
    delivery: {},
  });
  const inScope = repo.commitOn(repo.base, { 'src/a.ts': 'export const a = 2;\n' });
  const outScope = repo.commitOn(repo.base, { 'docs/note.md': 'new\n' });
  assert.equal(
    await qaBaseMoved(repo.git, { base: inScope, head: repo.head }, repo.base, config),
    true,
  );
  assert.equal(
    await qaBaseMoved(repo.git, { base: outScope, head: repo.head }, repo.base, config),
    false,
  );
});

test('protective QA validity branches each reject their fault and pass their valid twin', async (t) => {
  // 1. Unreadable judged file (tracked symlink mode 120000) falls back to base-path rule.
  const linkRepo = gateRepository(t, {
    config: options,
    baseFiles: { 'src/u.ts': 'export const u = 1;\n', 'docs/note.md': 'old\n' },
    delivery: {},
  });
  linkRepo.run('checkout', '--quiet', '--detach', linkRepo.base);
  const targetBlob1 = linkRepo.run('hash-object', '-w', 'docs/note.md');
  const targetBlob2 = linkRepo.run('hash-object', '-w', 'src/u.ts');
  linkRepo.run('update-index', '--add', '--cacheinfo', `120000,${targetBlob1},src/link.ts`);
  linkRepo.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Add judged symlink');
  const linkBase = linkRepo.run('rev-parse', 'HEAD');
  linkRepo.run('update-index', '--add', '--cacheinfo', `120000,${targetBlob2},src/link.ts`);
  linkRepo.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Retarget judged symlink');
  const linkHead = linkRepo.run('rev-parse', 'HEAD');
  const linkPlan = original(linkBase);
  for (const [label, upstream, expected] of [
    ['unreadable symlink with in-scope move', { 'src/u.ts': 'export const u = 2;\n' }, 'stale'],
    ['unreadable symlink with out-of-scope move', { 'docs/note.md': 'new\n' }, 'effective'],
  ] as const) {
    const base = linkRepo.commitOn(linkBase, upstream);
    const [entry] = await qaResults(
      linkRepo.git,
      { base, head: linkHead },
      config,
      linkPlan.record.binding.request,
      [linkPlan],
    );
    assert.equal(entry?.validity.status, expected, label);
  }

  // 1a. Single-side 120000 symlink, 160000 gitlink, and 100755 executable twin.
  const regularBlob = linkRepo.run('hash-object', '-w', 'src/u.ts');
  const commitMode = (parent: string, mode: string, obj: string, path: string, msg: string) => {
    linkRepo.run('checkout', '--quiet', '--force', '--detach', parent);
    linkRepo.run('update-index', '--add', '--cacheinfo', `${mode},${obj},${path}`);
    linkRepo.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', msg);
    const created = linkRepo.run('rev-parse', 'HEAD');
    linkRepo.run('reset', '--quiet', '--hard', 'HEAD');
    return created;
  };
  for (const [label, baseCommit, headCommit, inScopeExpected] of [
    [
      'base-only 120000 symlink',
      linkBase,
      commitMode(linkBase, '100644', regularBlob, 'src/link.ts', 'Replace symlink with text'),
      'stale',
    ],
    [
      'head-only 120000 symlink',
      linkRepo.base,
      commitMode(linkRepo.base, '120000', targetBlob1, 'src/newlink.ts', 'Add symlink on head'),
      'stale',
    ],
    [
      '160000 gitlink judged file',
      linkRepo.base,
      commitMode(linkRepo.base, '160000', linkBase, 'src/submod', 'Add gitlink'),
      'stale',
    ],
    [
      '100755 executable regular text twin',
      linkRepo.base,
      commitMode(linkRepo.base, '100755', regularBlob, 'src/run.ts', 'Add executable text'),
      'effective',
    ],
  ] as const) {
    const modePlan = original(baseCommit);
    for (const [sub, upstream, expected] of [
      ['in-scope move', { 'src/u.ts': 'export const u = 9;\n' }, inScopeExpected],
      ['out-of-scope docs', { 'docs/note.md': 'other\n' }, 'effective'],
    ] as const) {
      const movedBase = linkRepo.commitOn(baseCommit, upstream);
      const [entry] = await qaResults(
        linkRepo.git,
        { base: movedBase, head: headCommit },
        config,
        modePlan.record.binding.request,
        [modePlan],
      );
      assert.equal(entry?.validity.status, expected, `${label} — ${sub}`);
    }
  }

  // Case-variant referenced file committed via Git plumbing (OS-independent).
  const caseOptions = {
    version: 8,
    extra: { qa: { required: [{ role: 'qa', paths: ['tests/'] }] } },
  } as const;
  const caseRepo = gateRepository(t, {
    config: caseOptions,
    baseFiles: {
      'tests/a.ts': "import './helper.ts';\nexport const a = 1;\n",
      'tests/helper.ts': 'export const h = 1;\n',
    },
    delivery: { 'tests/a.ts': "import './helper.ts';\nexport const a = 2;\n" },
  });
  const casePlan = original(caseRepo.base);
  const caseBlob = caseRepo.run('hash-object', '-w', 'tests/helper.ts');
  for (const [label, path, expected] of [
    ['case-variant referenced file Tests/Helper.ts', 'Tests/Helper.ts', 'stale'],
    ['non-matching sibling Tests-extra/Helper.ts', 'Tests-extra/Helper.ts', 'effective'],
  ] as const) {
    caseRepo.run('checkout', '--quiet', '--detach', caseRepo.base);
    caseRepo.run('update-index', '--add', '--cacheinfo', `100644,${caseBlob},${path}`);
    caseRepo.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', label);
    const movedBase = caseRepo.run('rev-parse', 'HEAD');
    const [entry] = await qaResults(
      caseRepo.git,
      { base: movedBase, head: caseRepo.head },
      configOf(caseOptions),
      casePlan.record.binding.request,
      [casePlan],
    );
    assert.equal(entry?.validity.status, expected, label);
  }

  // 1b. Binary (NUL byte) or invalid UTF-8 judged file on one side only falls back, while
  // absence on one side (newly added text file) and unrelated Python text names keep.
  const binRepo = gateRepository(t, {
    config: options,
    baseFiles: {
      'src/a.py': 'label = "price"\nprice = 1\n',
      'src/u.py': 'u = 1\n',
      'price.py': 'p = 1\n',
      'docs/note.md': 'old\n',
    },
    delivery: {},
  });
  // Mere name in unrelated Python text must not match root price.py.
  const plainHead = binRepo.commitOn(binRepo.base, {
    'src/a.py': 'label = "price"\nprice = 2\n# import price\n"""from price import p"""\n',
  });
  const plainPlan = original(binRepo.base);
  const movedRootPrice = binRepo.commitOn(binRepo.base, { 'price.py': 'p = 2\n' });
  const [plainEntry] = await qaResults(
    binRepo.git,
    { base: movedRootPrice, head: binRepo.mergeOf(movedRootPrice, plainHead) },
    config,
    plainPlan.record.binding.request,
    [plainPlan],
  );
  assert.equal(plainEntry?.validity.status, 'effective', 'mere name in Python text keeps');

  // Absence on base (newly added text file on head) is not unreadable and keeps unrelated src/u.py.
  const addedHead = binRepo.commitOn(binRepo.base, { 'src/added.py': 'value = 1\n' });
  const movedU = binRepo.commitOn(binRepo.base, { 'src/u.py': 'u = 2\n' });
  const [addedEntry] = await qaResults(
    binRepo.git,
    { base: movedU, head: binRepo.mergeOf(movedU, addedHead) },
    config,
    plainPlan.record.binding.request,
    [plainPlan],
  );
  assert.equal(addedEntry?.validity.status, 'effective', 'absent on base, text on head keeps');

  const commitRawBlob = (parent: string, path: string, bytes: Buffer) => {
    binRepo.run('checkout', '--quiet', '--detach', parent);
    writeFileSync(join(binRepo.git.repository, path), bytes);
    binRepo.run('add', path);
    binRepo.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', `Raw blob ${path}`);
    return binRepo.run('rev-parse', 'HEAD');
  };
  for (const [kind, rawBytes] of [
    ['NUL byte', Buffer.from('plain\0binary')],
    ['invalid UTF-8', Buffer.from([0xff, 0xfe, 0x61, 0x0a])],
  ] as const) {
    for (const side of ['base-unreadable', 'head-unreadable'] as const) {
      const baseCommit =
        side === 'base-unreadable'
          ? commitRawBlob(binRepo.base, 'src/a.py', rawBytes)
          : binRepo.base;
      const headCommit =
        side === 'base-unreadable'
          ? binRepo.commitOn(baseCommit, { 'src/a.py': 'value = 2\n' })
          : commitRawBlob(baseCommit, 'src/a.py', rawBytes);
      const sidePlan = original(baseCommit);
      for (const [label, upstream, expected] of [
        [`${kind} (${side}) with in-scope src/u.py`, { 'src/u.py': 'u = 3\n' }, 'stale'],
        [`${kind} (${side}) with out-of-scope docs`, { 'docs/note.md': 'new\n' }, 'effective'],
      ] as const) {
        const movedBase = binRepo.commitOn(baseCommit, upstream);
        const [entry] = await qaResults(
          binRepo.git,
          { base: movedBase, head: binRepo.mergeOf(movedBase, headCommit) },
          config,
          sidePlan.record.binding.request,
          [sidePlan],
        );
        assert.equal(entry?.validity.status, expected, label);
      }
    }
  }

  // 2. No common ancestor yields unknown even when base also moved .temrax/test-concept.md.
  const orphanRepo = gateRepository(t, {
    config: options,
    baseFiles: { 'src/a.ts': 'export const a = 1;\n', '.temrax/test-concept.md': 'v1\n' },
    delivery: { 'src/a.ts': 'export const a = 2;\n' },
  });
  const orphanPlan = original(orphanRepo.base);
  const movedConceptBase = orphanRepo.commitOn(orphanRepo.base, {
    '.temrax/test-concept.md': 'v2\n',
  });
  const orphanTree = orphanRepo.run('rev-parse', `${orphanRepo.head}^{tree}`);
  const orphanHead = orphanRepo.run('commit-tree', orphanTree, '-m', 'Orphan history');
  for (const [label, base] of [
    ['orphan head on unchanged base', orphanRepo.base],
    ['orphan head on base with moved concept', movedConceptBase],
  ] as const) {
    const [entry] = await qaResults(
      orphanRepo.git,
      { base, head: orphanHead },
      config,
      orphanPlan.record.binding.request,
      [orphanPlan],
    );
    assert.equal(entry?.validity.status, 'unknown', label);
  }
  const [connected] = await qaResults(
    orphanRepo.git,
    { base: orphanRepo.base, head: orphanRepo.head },
    config,
    orphanPlan.record.binding.request,
    [orphanPlan],
  );
  assert.equal(connected?.validity.status, 'effective', 'connected head twin');

  // 2b. binding.base on an unrelated orphan history from subject.base yields unknown
  // (even when the orphan commit holds the exact same tree as subject.base).
  const orphanBaseTree = orphanRepo.run('rev-parse', `${orphanRepo.base}^{tree}`);
  const orphanSameTreeBase = orphanRepo.run(
    'commit-tree',
    orphanBaseTree,
    '-m',
    'Orphan same tree',
  );
  for (const [label, orphanCommit] of [
    ['orphan binding.base (different tree)', orphanHead],
    ['orphan binding.base (identical tree)', orphanSameTreeBase],
  ] as const) {
    const orphanBasePlan = original(orphanCommit);
    const [orphanBaseEntry] = await qaResults(
      orphanRepo.git,
      { base: orphanRepo.base, head: orphanRepo.head },
      config,
      orphanBasePlan.record.binding.request,
      [orphanBasePlan],
    );
    assert.equal(orphanBaseEntry?.validity.status, 'unknown', label);
  }

  // 3. A stored QA record whose binding.head !== binding.base is never effective.
  const notBasePlan = received(roleResult({ base: orphanRepo.base, head: orphanRepo.head }));
  const [notBaseEntry] = await qaResults(
    orphanRepo.git,
    { base: orphanRepo.base, head: orphanRepo.head },
    config,
    notBasePlan.record.binding.request,
    [notBasePlan],
  );
  assert.equal(notBaseEntry?.validity.status, 'stale', 'binding.head !== binding.base');

  // 4. Dynamic loaders, template ${...}, string // before import(name), and data-file suffix reference.
  for (const [label, content, expectedInScope] of [
    [
      'template ${...} in import',
      'export const load = (n: string) => import(`./${n}.ts`);\n',
      'stale',
    ],
    [
      'dynamic import behind // in string',
      'const url = "http://x"; const m = import(name);\n',
      'stale',
    ],
    ['import.meta.globEager loader', 'const mods = import.meta.globEager("./*.ts");\n', 'stale'],
    [
      'createRequire loader',
      'import { createRequire } from "node:module"; const r = createRequire(import.meta.url);\n',
      'stale',
    ],
    ['static backtick import twin', 'export const load = () => import(`./d.ts`);\n', 'effective'],
    [
      'plain // URL string twin',
      'const url = "http://example.com"; export const a = url;\n',
      'effective',
    ],
  ] as const) {
    const dynRepo = gateRepository(t, {
      config: options,
      baseFiles: {
        'src/a.ts': content,
        'src/d.ts': 'export const d = 1;\n',
        'src/u.ts': 'export const u = 1;\n',
        'docs/note.md': 'old\n',
      },
      delivery: { 'src/a.ts': `${content}// edit\n` },
    });
    const dynPlan = original(dynRepo.base);
    const dynBase = dynRepo.commitOn(dynRepo.base, { 'src/u.ts': 'export const u = 2;\n' });
    const [dynEntry] = await qaResults(
      dynRepo.git,
      { base: dynBase, head: dynRepo.mergeOf(dynBase, dynRepo.head) },
      config,
      dynPlan.record.binding.request,
      [dynPlan],
    );
    assert.equal(dynEntry?.validity.status, expectedInScope, label);
    const dynOutBase = dynRepo.commitOn(dynRepo.base, { 'docs/note.md': 'new\n' });
    const [dynOutEntry] = await qaResults(
      dynRepo.git,
      { base: dynOutBase, head: dynRepo.mergeOf(dynOutBase, dynRepo.head) },
      config,
      dynPlan.record.binding.request,
      [dynPlan],
    );
    assert.equal(dynOutEntry?.validity.status, 'effective', `${label} (out-of-scope docs)`);
  }

  // 5. Point 5 outside-role import boundary: relative paths match in any language, full import
  // paths/module names match for JS/TS/Vue/Svelte and Python, and non-relative imports of other
  // languages stay scoped to the role's paths.
  for (const [label, judgedPath, content, movedPath, expected] of [
    [
      'TS full import outside role counts',
      'src/a.ts',
      "import { price } from 'money/price';\nexport const v = price;\n",
      'money/price.ts',
      'stale',
    ],
    [
      'Python full import outside role counts',
      'src/a.py',
      'import money.price\n',
      'money/price.py',
      'stale',
    ],
    [
      'C relative include outside role counts',
      'src/a.c',
      '#include "../include/money/price.h"\nint v(void) { return 1; }\n',
      'include/money/price.h',
      'stale',
    ],
    [
      'Go non-relative import outside role keeps (in-role matches by Point 2/3)',
      'src/a.go',
      'package a\nimport "example.com/shop/money"\n',
      'money/price.go',
      'effective',
    ],
    [
      'Java non-relative import outside role keeps (in-role matches by Point 2/3)',
      'src/A.java',
      'import money.Price;\nclass A {}\n',
      'lib/money/Price.java',
      'effective',
    ],
  ] as const) {
    const extRepo = gateRepository(t, {
      config: options,
      baseFiles: {
        'package.json': JSON.stringify({ name: 'app', dependencies: { money: '1.0.0' } }) + '\n',
        [judgedPath]: content,
        [movedPath]: 'v1\n',
      },
      delivery: { [judgedPath]: `${content}// edit\n` },
    });
    const extPlan = original(extRepo.base);
    const extBase = extRepo.commitOn(extRepo.base, { [movedPath]: 'v2\n' });
    const [extEntry] = await qaResults(
      extRepo.git,
      { base: extBase, head: extRepo.mergeOf(extBase, extRepo.head) },
      config,
      extPlan.record.binding.request,
      [extPlan],
    );
    assert.equal(extEntry?.validity.status, expected, label);
  }
});

test('an imported workspace appearing or disappearing invalidates the original QA on both heads', async (t) => {
  const manifest = 'packages/tax/package.json';
  const raw = '{"name":"@shop/tax"}';
  for (const present of [true, false]) {
    const repo = gateRepository(t, {
      config: options,
      baseFiles: present ? { [manifest]: raw } : {},
      delivery: { 'src/use.ts': "import '@shop/tax';" },
    });
    const plan = original(repo.base);
    const base = repo.commitOn(repo.base, { [manifest]: present ? null : raw });
    assert.equal(await qaBaseMoved(repo.git, { base, head: repo.head }, repo.base, config), true);
    for (const head of [repo.head, repo.mergeOf(base, repo.head)]) {
      const [entry] = await qaResults(
        repo.git,
        { base, head },
        config,
        plan.record.binding.request,
        [plan],
      );
      assert.equal(entry?.validity.status, 'stale');
    }
  }
});

test('relative references stay local and literal loaders keep their exact targets', async (t) => {
  for (const [file, source, target, other] of [
    ['cart.py', 'from . import VAT', 'src/shop/__init__.py', 'src/mail/__init__.py'],
    ['sub/cart.py', 'from .. import VAT', 'src/shop/__init__.py', 'src/shop/sub/__init__.py'],
    ['cart.ts', "import(\n './tax'\n)", 'src/shop/tax.ts', 'src/mail/tax.ts'],
    ['cart.js', "require(  './tax' )", 'src/shop/tax.js', 'src/mail/tax.js'],
    ['cart.c', '#include "./price.h"', 'src/shop/price.h', 'src/mail/price.h'],
    [
      'cart.py',
      '# no more importlib\nfrom .rates import VAT',
      'src/shop/rates.py',
      'src/shop/__init__.py',
    ],
  ] as const) {
    const repo = gateRepository(t, { config: options, delivery: { ['src/shop/' + file]: source } });
    const plan = original(repo.base);
    for (const [path, status] of [
      [target, 'stale'],
      [other, 'effective'],
    ] as const) {
      const base = repo.commitOn(repo.base, { [path]: 'added' });
      const [entry] = await qaResults(
        repo.git,
        { base, head: repo.head },
        config,
        plan.record.binding.request,
        [plan],
      );
      assert.equal(entry?.validity.status, status, source + ' -> ' + path);
    }
  }
});

test('Python f-string expressions can load code while comments and ordinary literals cannot', async (t) => {
  for (const [source, expected] of [
    ['f"{__import__(name)}"', 'stale'],
    ["rf'cost: {importlib.import_module(name)}'", 'stale'],
    ['__import__(name)', 'stale'],
    ['# __import__(name)', 'effective'],
    ['"__import__(name)"', 'effective'],
    ['f"__import__"', 'effective'],
  ] as const) {
    const repo = gateRepository(t, { config: options, delivery: { 'src/shop/cart.py': source } });
    const plan = original(repo.base);
    const base = repo.commitOn(repo.base, { 'src/other/prices.py': 'changed' });
    const [entry] = await qaResults(
      repo.git,
      { base, head: repo.head },
      config,
      plan.record.binding.request,
      [plan],
    );
    assert.equal(entry?.validity.status, expected, source);
  }
});
