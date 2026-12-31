// Invented runs, registry replies and ZIPs. No GitHub, registry, checkout or
// installed package is needed to exercise a refusal and its passing twin.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { writeZip } from '../../packages/ci-github-actions/test/support/zip.ts';
import { checkRefs, observe, parseCheck, sameBuild } from '../release-check.ts';
import { checkArtifact } from '../release-check/artifact.ts';
import {
  checkLanding,
  checkDeployment,
  checkHistory,
  checkJobs,
  pages,
  proof,
  protections,
} from '../release-check/actions.ts';
import { checkPins, preflight, reconcile } from '../release-check/registry.ts';
import type { WorkspacePackage } from '../release.ts';

const version = '1.3.0';
const sha = 'a'.repeat(40);
const tag = 'v1.3.0-rc.1';
const args = ['42', sha, tag, '13', '14'];
const cut = parseCheck(['compare', ...args]).cut;
const set: WorkspacePackage[] = [
  { folder: 'router', directory: '', manifest: { name: '@temrax/router', version } },
  {
    folder: 'cli',
    directory: '',
    manifest: { name: 'temrax', version, dependencies: { '@temrax/router': 'workspace:1.3.0' } },
  },
];
const sha512 = (bytes: Uint8Array) =>
  'sha512-' + createHash('sha512').update(bytes).digest('base64');
const digest = (bytes: Uint8Array) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const tarballs = ['temrax-router-1.3.0.tgz', 'temrax-1.3.0.tgz'];
const entries = tarballs.map((name) => ({
  name: 'tarballs/' + name,
  bytes: Buffer.from('contents of ' + name),
  flags: 8,
}));
const packages = set.map(({ folder, manifest }, i) => ({
  folder,
  name: manifest.name,
  version,
  tarball: tarballs[i],
  sha512: sha512(entries[i]!.bytes),
  private: false,
}));
const json = (items = packages) => ({
  name: 'release.json',
  bytes: Buffer.from(JSON.stringify({ format: 1, packages: items })),
});
const pack = (items: Parameters<typeof writeZip>[0]) => Buffer.from(writeZip(items));
const zip = pack([json(), ...entries]);
const checked = checkArtifact(zip, digest(zip), set);
const artifact = checked.manifest;

test('the same release can have different ZIP digests but a changed map or manifest stops comparison', () => {
  const second = pack([...entries, json()]);
  assert.notEqual(digest(zip), digest(second));
  sameBuild(checked, checkArtifact(second, digest(second), set));
  assert.throws(
    () => sameBuild(checked, { ...checked, manifestSha256: '0'.repeat(64) }),
    /manifest mismatch/,
  );
  assert.throws(() => sameBuild(checked, { ...checked, digests: [] }), /package digests/);
  assert.throws(() => checkArtifact(second, digest(zip), set), /archive digest/);
});

test('even a matching ZIP digest cannot bless wrong contents, duplicate names or unsafe members', () => {
  const [first, last] = entries;
  const bad = (
    entry: Partial<(typeof entries)[number]> & {
      mode?: number;
      localName?: string;
      centralSize?: number;
    },
  ) => [json(), { ...first!, ...entry }, last!];
  for (const items of [
    bad({ bytes: Buffer.from('changed') }),
    bad({ name: '../escape' }),
    bad({ localName: '../escape' }),
    bad({ mode: 0o120777 }),
    bad({ name: last!.name }),
    bad({ centralSize: 0xfffffff }),
    [json(), first!],
    [json(), ...entries, first!],
    [json([packages[0]!, packages[0]!]), ...entries],
    [json([{ ...packages[0]!, version: '2.0.0' }, packages[1]!]), ...entries],
    [json([{ ...packages[0]!, tarball: 'other.tgz' }, packages[1]!]), ...entries],
  ]) {
    const bytes = pack(items);
    assert.throws(() => checkArtifact(bytes, digest(bytes), set));
  }
});

const repository = { id: 71, full_name: 'temrax/temrax' };
const success = { status: 'completed', conclusion: 'success' };
const reviewer = { type: 'User', reviewer: { id: 7 } };
const env = { name: 'npm-release', id: 9 };
const access = { owner: 7, environmentId: 9 };
const active = { target: 'tag', enforcement: 'active' };
const list = (key: string, items: unknown[]) => ({ total_count: items.length, [key]: items });
const preceding = {
  ...success,
  repository,
  path: '.github/workflows/release.yml',
  head_branch: 'v1.2.2',
  id: 11,
};
function sample(id: number) {
  const candidate = id === 13;
  const filename = candidate ? 'release-candidate.yml' : 'release.yml';
  const branch = candidate ? tag : 'v1.3.0';
  const workflow = { id: id + 30, path: '.github/workflows/' + filename, state: 'active' };
  const outcome = candidate ? success : { status: 'waiting', conclusion: null };
  const run = {
    ...outcome,
    id,
    workflow_id: workflow.id,
    repository,
    head_repository: repository,
    html_url: 'https://github.com/temrax/temrax/actions/runs/' + id,
    path: workflow.path,
    event: 'push',
    head_sha: sha,
    head_branch: branch,
    run_attempt: 1,
  };
  const names = [
    'build',
    'suite (26, part 1 of 4)',
    'suite (24.12, part 1 of 4)',
    'windows-install (24.12)',
    'windows-install (26)',
  ];
  if (!candidate) names.push('publish');
  // The other parts of the suite follow, so that the positions above stay as the tests name them.
  for (const part of [2, 3, 4])
    names.push(`suite (26, part ${part} of 4)`, `suite (24.12, part ${part} of 4)`);
  const jobs = names.map((name, i) => ({
    ...(name === 'publish' ? outcome : success),
    name,
    id: 100 + i,
    run_id: id,
    head_sha: sha,
    head_branch: branch,
    run_attempt: 1,
    completed_at: '2030-01-01T00:00:00Z',
  }));
  const file = {
    id: 500 + id,
    name: 'release',
    expired: false,
    expires_at: '2031-01-01T00:00:00Z',
    digest: digest(zip),
    size_in_bytes: zip.length,
    workflow_run: {
      id,
      head_sha: sha,
      head_branch: branch,
      repository_id: 71,
      head_repository_id: 71,
    },
  };
  return { run, workflow, jobs, file, filename };
}
const now = () => Date.parse('2030-01-01T00:00:00Z');
function examples() {
  const records = new Map<string, unknown>();
  records.set('user', { id: 7 });
  records.set('environments/npm-release', {
    ...env,
    can_admins_bypass: false,
    deployment_branch_policy: { custom_branch_policies: true, protected_branches: false },
    protection_rules: [
      { type: 'required_reviewers', reviewers: [reviewer], prevent_self_review: false },
    ],
  });
  records.set(
    'environments/npm-release/deployment-branch-policies',
    list('branch_policies', [{ type: 'tag', name: 'v*' }]),
  );
  records.set('rulesets', [{ id: 3, ...active }]);
  records.set('rulesets/3', {
    ...active,
    bypass_actors: [],
    conditions: { ref_name: { include: ['refs/tags/v*'], exclude: [] } },
    rules: [{ type: 'update' }, { type: 'deletion' }],
  });
  records.set('pulls/42', {
    merged: true,
    number: 42,
    merge_commit_sha: sha,
    base: { ref: 'main', repo: repository },
    head: { sha },
  });
  records.set(
    'commits/' + sha + '/check-runs',
    list(
      'check_runs',
      ['ci-gate', 'queue-gate'].map((name) => ({
        ...success,
        name,
        head_sha: sha,
        app: { slug: 'github-actions' },
      })),
    ),
  );
  records.set(
    'actions/workflows/main-audit.yml/runs?event=push&head_sha=' + sha,
    list('workflow_runs', [
      {
        ...success,
        repository,
        path: '.github/workflows/main-audit.yml',
        event: 'push',
        head_branch: 'main',
        head_sha: sha,
      },
    ]),
  );
  const daily = {
    ...success,
    path: '.github/workflows/ci.yml',
    repository,
    head_repository: repository,
    event: 'workflow_dispatch',
    id: 80,
    run_attempt: 1,
    head_branch: 'main',
    head_sha: sha,
  };
  records.set(
    'actions/workflows/ci.yml/runs?branch=main&head_sha=' + sha,
    list('workflow_runs', [daily]),
  );
  records.set(
    'actions/runs/80/attempts/1/jobs',
    list(
      'jobs',
      [
        'plan',
        'ci-gate',
        'windows-proof',
        'windows-test (part 1 of 2)',
        'windows-test (part 2 of 2)',
      ].map((name) => ({ ...success, name, run_id: 80, run_attempt: 1, head_sha: sha })),
    ),
  );
  const rc = sample(13),
    final = sample(14);
  for (const item of [rc, final]) {
    const base = 'actions/workflows/' + item.filename;
    const runs = base + '/runs?event=push';
    const path = 'actions/runs/' + item.run.id;
    records.set(base, item.workflow);
    records.set(runs, list('workflow_runs', item === rc ? [item.run] : [item.run, preceding]));
    records.set(runs + '&branch=' + item.run.head_branch, list('workflow_runs', [item.run]));
    records.set(path + '/attempts/1', item.run);
    records.set(path + '/attempts/1/jobs', list('jobs', item.jobs));
    records.set(path + '/artifacts', list('artifacts', [item.file]));
  }
  records.set('actions/runs/14/pending_deployments', [{ environment: env, reviewers: [reviewer] }]);
  const api = (path: string) => {
    const key = path.replace(/[?&]per_page=100(?:&page=1)?$/, '');
    assert(records.has(key), 'unexpected read ' + key);
    return records.get(key);
  };
  return { api, records, rc, final };
}
test('only the current first attempt with all five proofs and one waiting deployment qualifies', () => {
  const { api, final, rc } = examples();
  assert.equal(proof(api, cut, 'candidate', now()).artifact.id, 513);
  assert.equal(proof(api, cut, 'waiting', now()).artifact.id, 514);
  const invalid = [
    { event: 'pull_request' },
    { id: 12 },
    { head_branch: 'v1.3.0-rc.2' },
    { head_sha: '0'.repeat(40) },
    { path: final.run.path },
    { workflow_id: 0 },
    { repository: { ...repository, full_name: 'another/repo' } },
    { run_attempt: 2 },
    { conclusion: 'failure' },
  ];
  for (const change of invalid) {
    const altered = (path: string) =>
      path.endsWith('attempts/1') ? { ...rc.run, ...change } : api(path);
    assert.throws(() => proof(altered, cut, 'candidate', now()));
  }
  assert.throws(() => proof(api, cut, 'waiting', Date.parse(final.file.expires_at)), /expired/);
  final.file.workflow_run.id = rc.run.id;
  assert.throws(() => proof(api, cut, 'waiting', now()), /artifact/);
  for (const change of [
    { conclusion: 'skipped' },
    { name: 'other' },
    { run_attempt: 2 },
    { id: 101 },
  ]) {
    const jobs = [{ ...rc.jobs[0]!, ...change }, ...rc.jobs.slice(1)];
    assert.throws(() => checkJobs(jobs, rc.run, 'candidate'));
  }
  // A run that lacks one part of the suite is refused for its job set, whichever part it is,
  // and so is one with a part twice in place of another.
  const suiteJobs = final.jobs.filter((job) => job.name.startsWith('suite ('));
  assert.equal(suiteJobs.length, 8);
  for (const lost of suiteJobs) {
    const without = final.jobs.filter((job) => job !== lost);
    assert.throws(() => checkJobs(without, final.run, 'waiting'), /unexpected job set/, lost.name);
    const candidate = rc.jobs.filter((job) => job.name !== lost.name);
    assert.throws(() => checkJobs(candidate, rc.run, 'candidate'), /unexpected job set/, lost.name);
  }
  assert.doesNotThrow(() => checkJobs(final.jobs, final.run, 'waiting'));
  assert.doesNotThrow(() => checkJobs(rc.jobs, rc.run, 'candidate'));
  assert.throws(() => checkJobs(final.jobs.slice(0, -1), final.run, 'waiting'));
});

// The names the check expects must be the names GitHub gives the jobs: the `name` of job `suite`
// in the committed release.yml, expanded over its matrix.
test('the suite job names of the committed release workflow are the eight the check accepts', () => {
  const text = readFileSync(
    new URL('../../.github/workflows/release.yml', import.meta.url),
    'utf8',
  ).replaceAll('\r\n', '\n');
  const start = text.indexOf('\n  suite:\n');
  const block = text.slice(start, text.indexOf('\n    steps:\n', start));
  const template = /\n {4}name: (.+)\n/.exec(block)![1]!;
  const entries = [...block.matchAll(/- line: '([^']+)'\n +node: \S+\n +part: (\S+)/g)];
  const expanded = entries.map((entry) =>
    template
      .replaceAll('${{ matrix.line }}', entry[1]!)
      .replaceAll('${{ matrix.part }}', entry[2]!),
  );
  assert.equal(expanded.length, 8);
  assert.equal(new Set(expanded).size, 8);
  for (const line of ['24.12', '26'])
    assert.equal(entries.filter((entry) => entry[1] === line).length, 4, line);
  const { rc, final } = examples();
  const suiteJobs = (jobs: readonly { name: string }[]) =>
    jobs.map((job) => job.name).filter((name) => name.startsWith('suite'));
  for (const item of [rc, final])
    assert.deepEqual(suiteJobs(item.jobs).sort(), [...expanded].sort());
  // A run with exactly the expanded names is accepted, and one name GitHub would not give is not.
  const first = rc.jobs.find((job) => job.name.startsWith('suite'))!;
  const run = (names: readonly string[]) => [
    ...rc.jobs.filter((job) => !job.name.startsWith('suite')),
    ...names.map((name, i) => ({ ...first, name, id: 900 + i })),
  ];
  assert.doesNotThrow(() => checkJobs(run(expanded), rc.run, 'candidate'));
  const other = [expanded[0]!.replace('of 4', 'of 8'), ...expanded.slice(1)];
  assert.throws(() => checkJobs(run(other), rc.run, 'candidate'));
});

test('an incomplete second page cannot hide a duplicate job', () => {
  const first = Array.from({ length: 100 }, (_, i) => i);
  const read = (path: string) => ({
    total_count: 101,
    jobs: path.endsWith('page=1') ? first : [100],
  });
  assert.equal(pages(read, 'jobs', 'jobs').length, 101);
  assert.throws(() => pages(() => read('page=1'), 'jobs', 'jobs'), /incomplete/);
});

test('the shared account must be the required reviewer without a bypass or branch deployment', () => {
  const { api, records } = examples();
  assert.deepEqual(protections(api), access);
  checkDeployment(api, cut, 'waiting', access);
  for (const [key, value] of [
    ['user', { id: 8 }],
    ['rulesets', []],
    [
      'environments/npm-release',
      { ...(api('environments/npm-release') as object), can_admins_bypass: true },
    ],
    [
      'environments/npm-release/deployment-branch-policies',
      list('branch_policies', [{ type: 'branch', name: 'v*' }]),
    ],
    ['rulesets/3', { ...(api('rulesets/3') as object), bypass_actors: [{}] }],
  ] as const) {
    const valid = records.get(key);
    records.set(key, value);
    assert.throws(() => protections(api), key);
    records.set(key, valid);
  }
  records.set('actions/runs/14/pending_deployments', []);
  assert.throws(() => checkDeployment(api, cut, 'waiting', access), /pending deployment/);
});

test('a competing cut, lost push response or remote tag mismatch blocks another instruction', () => {
  const main = sha + '\trefs/heads/main';
  const rc = main + '\n' + sha + '\trefs/tags/' + tag;
  const pair = rc + '\n' + sha + '\trefs/tags/v1.3.0';
  const before = parseCheck(['inspect', ...args.slice(0, 3)]).cut;
  assert.equal(checkRefs(before, main), sha);
  assert.throws(() => checkRefs(before, rc));
  assert.equal(checkRefs(cut, pair), sha);
  assert.throws(() => checkRefs(cut, rc));
  assert.throws(() =>
    checkRefs(
      cut,
      pair.replace(sha + '\trefs/tags/v1.3.0-rc.1', 'b'.repeat(40) + '\trefs/tags/v1.3.0-rc.1'),
    ),
  );
  const { api, records, rc: candidate } = examples();
  assert.equal(checkHistory(api, cut), '1.2.2');
  records.set(
    'actions/workflows/release-candidate.yml/runs?event=push',
    list('workflow_runs', [
      candidate.run,
      { ...candidate.run, id: 16, status: 'in_progress', head_branch: 'v2.0.0-rc.1' },
    ]),
  );
  assert.throws(() => checkHistory(api, cut), /active/);
  assert.throws(() => parseCheck(['publish', ...args]));
});

const trusted = { _npmUser: { trustedPublisher: { id: 'github' } } };
function npmRecord(i: number, release = true) {
  const pkg = packages[i]!;
  const record = (value: string) => ({
    name: pkg.name,
    version: value,
    ...trusted,
    dependencies: i === 0 ? {} : { '@temrax/router': value },
    dist: {
      integrity: pkg.sha512,
      tarball:
        'https://registry.npmjs.org/' +
        pkg.name +
        '/-/' +
        pkg.name.split('/').at(-1) +
        '-' +
        value +
        '.tgz',
      attestations: {
        url:
          'https://registry.npmjs.org/-/npm/v1/attestations/' +
          pkg.name.replace('/', '%2f') +
          '@' +
          value,
        provenance: { predicateType: 'https://slsa.dev/provenance/v1' },
      },
    },
  });
  const previous = record('1.2.2');
  return {
    name: pkg.name,
    versions: { '1.2.2': previous, ...(release ? { [version]: record(version) } : {}) },
    'dist-tags': { latest: release ? version : '1.2.2' },
  };
}
const indexOf = (url: string) => (url.endsWith('/temrax') || url.includes('/temrax/-/') ? 1 : 0);
async function npm(url: string) {
  const i = indexOf(url);
  if (url.includes('/attestations/'))
    return Response.json({
      attestations: [
        {
          predicateType: 'https://slsa.dev/provenance/v1',
          bundle: { dsseEnvelope: { payload: 'proof' } },
        },
      ],
    });
  if (url.endsWith('.tgz')) return new Response(null);
  return Response.json(npmRecord(i));
}

test('compare only reports a matching waiting pair, never a completed or superseded run', async () => {
  const { api, records } = examples();
  const reads = {
    api,
    archive: () => zip,
    npm,
    refs: () => {},
    now,
  };
  const compare = () => observe(parseCheck(['compare', ...args]), { set, notes: '' }, reads);
  const match = await compare();
  assert.equal(match.status, 'MATCHED');
  records.set('actions/runs/14/pending_deployments', []);
  await assert.rejects(compare(), /pending deployment/);
});

test('the preceding release must cover every name and exact versions cannot conflict', async () => {
  const prior = async (url: string) => Response.json(npmRecord(indexOf(url), false));
  assert.deepEqual(await preflight(set, '1.2.2', undefined, prior), {
    setup: [],
    newNames: [],
    pending: 2,
    present: 0,
  });
  await assert.rejects(preflight(set, '1.2.2', undefined, npm), /already present/);
  await assert.rejects(preflight(set, '1.2.1', undefined, prior), /onboarding/);
  const altered = async (url: string) => {
    const record = npmRecord(indexOf(url));
    record.versions[version]!.dist.integrity = 'wrong';
    return Response.json(record);
  };
  await assert.rejects(preflight(set, '1.2.2', artifact, altered), /registry differs/);
  const optional = {
    name: 'x',
    version,
    optionalDependencies: { '@temrax/router': 'workspace:' + version },
  };
  assert.equal(
    checkPins(optional, { ...optional, optionalDependencies: { '@temrax/router': version } }),
    1,
  );
  assert.throws(
    () => checkPins(optional, { ...optional, optionalDependencies: {} }),
    /optionalDependencies/,
  );
});

test('only reads repeat after delayed tarballs, failed connections or rate limiting', async () => {
  const delays: number[] = [];
  let attempts = 0;
  const read = async (url: string) => {
    if (url.endsWith('.tgz') && indexOf(url) === 0) {
      attempts++;
      if (attempts === 1) return new Response(null, { status: 404 });
      if (attempts === 2) throw new Error('transport');
      if (attempts === 3)
        return new Response(null, { status: 429, headers: { 'retry-after': '50' } });
    }
    return npm(url);
  };
  await reconcile(artifact.packages, Infinity, read, async (ms) => delays.push(ms));
  assert.equal(attempts, 4);
  assert.equal(delays.length, 3);
  assert(delays[2]! >= 49_000);
});

test('npm propagation accepts a verified answer just before twenty minutes', async (t) => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  let attempts = 0;
  await reconcile(
    artifact.packages,
    undefined,
    async (url) => {
      if (++attempts === 1)
        return new Response(null, { status: 429, headers: { 'retry-after': '1199' } });
      return npm(url);
    },
    async (ms) => {
      now += ms;
    },
  );
  assert.equal(now, 1_199_000);
});

test('a stalled registry gets only the time left on the last request', async (t) => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const limits: number[] = [];
  await assert.rejects(
    reconcile(
      [artifact.packages[0]!],
      undefined,
      async (_url, _method, timeout = 0) => {
        limits.push(timeout);
        now += timeout;
        throw new Error('request timed out');
      },
      async (ms) => {
        // The first timer wakes 30 seconds late, leaving five seconds for the last read.
        now += ms + (limits.length === 1 ? 30_000 : 0);
      },
    ),
    /npm propagation incomplete/,
  );
  assert.deepEqual(limits, [...Array(17).fill(15_000), 5000]);
  assert.equal(now, 1_200_000);
});

test('a tarball confirmed at the deadline is too late', async (t) => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  await assert.rejects(
    reconcile([artifact.packages[0]!], undefined, async (url, method) => {
      if (method === 'HEAD') now = 1_200_000;
      return npm(url);
    }),
    /npm propagation incomplete/,
  );
  assert.equal(now, 1_200_000);
});

test('registry checks metadata and proof availability without downloading tarballs', async () => {
  await reconcile(artifact.packages, Infinity, async (url, method) => {
    if (url.endsWith('.tgz')) assert.equal(method, 'HEAD');
    return npm(url);
  });
  for (const bad of [
    async () => new Response(null, { status: 302 }),
    async () => new Response(null, { status: 404 }),
    async () => Response.json(npmRecord(0, false)),
    async () => Response.json({ ...npmRecord(0), 'dist-tags': { latest: '4.0.0' } }),
    async () => {
      const r = npmRecord(0);
      r.versions[version]!.dist.integrity = 'different';
      return Response.json(r);
    },
  ])
    await assert.rejects(reconcile(artifact.packages, Date.now() + 1000, bad));
  let late = 0;
  const expired = () => {
    late++;
    return Promise.reject(new Error('expired'));
  };
  await assert.rejects(
    reconcile(artifact.packages, Date.now(), expired, expired),
    /propagation incomplete.*temrax/,
  );
  assert.equal(late, 0);
  let pending = 0;
  await reconcile(
    artifact.packages,
    Infinity,
    async (url) => {
      if (url.endsWith('/temrax') && pending++ === 0) return Response.json(npmRecord(1, false));
      return npm(url);
    },
    async () => {},
  );
  assert.equal(pending, 2);
  let reads = 0;
  await assert.rejects(
    reconcile(
      artifact.packages,
      Infinity,
      async (url) => {
        if (url.includes('attestations')) {
          reads++;
          return Response.json({ attestations: [] });
        }
        return npm(url);
      },
      async () => {},
    ),
    /propagation/,
  );
  assert.equal(reads, 24 * artifact.packages.length);
});

test('inspection binds the unused pair, then the proven candidate before the final tag', async () => {
  const { api, records, rc } = examples();
  const reads = {
    api,
    archive: () => zip,
    npm: async (url: string) => Response.json(npmRecord(indexOf(url), false)),
    refs: () => {},
    now,
  };
  const inspect = (n: number) =>
    observe(parseCheck(['inspect', ...args.slice(0, n)]), { set, notes: 'release notes' }, reads);
  const candidate = 'actions/workflows/release-candidate.yml/runs?event=push';
  records.set('actions/workflows/release.yml/runs?event=push', list('workflow_runs', [preceding]));
  records.set(candidate, list('workflow_runs', []));
  assert.equal((await inspect(3)).status, 'INSPECTED');
  records.set(candidate, list('workflow_runs', [rc.run]));
  await assert.rejects(inspect(3), /already used/);
  assert.equal((await inspect(4)).status, 'CANDIDATE_PASSED');
  rc.jobs[0]!.conclusion = 'failure';
  await assert.rejects(inspect(4), /missing proof/);
});

test('only a spent patch whose deployment never ran can precede a new version', () => {
  const { records, api, final } = examples();
  const failed = {
    ...final.run,
    head_branch: 'v1.2.3',
    status: 'completed',
    conclusion: 'failure',
  };
  const jobs = final.jobs.map((job) => ({
    ...job,
    head_branch: failed.head_branch,
    status: 'completed',
    conclusion:
      job.name === 'publish'
        ? 'skipped'
        : job.name === 'suite (26, part 1 of 4)'
          ? 'failure'
          : 'success',
    steps: [],
  }));
  records.set(
    'actions/workflows/release.yml/runs?event=push',
    list('workflow_runs', [failed, preceding]),
  );
  records.set('actions/workflows/release-candidate.yml/runs?event=push', list('workflow_runs', []));
  records.set('actions/runs/14/attempts/1/jobs', list('jobs', jobs));
  const inspect = (tag: string) => checkHistory(api, parseCheck(['inspect', '42', sha, tag]).cut);
  assert.equal(inspect('v1.2.4'), '1.2.2');
  assert.throws(() => inspect('v1.2.3'), /already used/);
  jobs.find((job) => job.name === 'publish')!.conclusion = 'failure';
  assert.throws(() => inspect('v1.2.4'), /publication may have started/);
  failed.run_attempt = 2;
  assert.throws(() => inspect('v1.2.4'), /publication may have started/);
  jobs.find((job) => job.name === 'publish')!.conclusion = 'skipped';
  const again = jobs.map((job) => ({ ...job, run_attempt: 2 }));
  records.set('actions/runs/14/attempts/2/jobs', list('jobs', again));
  assert.equal(inspect('v1.2.4'), '1.2.2');
  again.find((job) => job.name === 'publish')!.conclusion = 'failure';
  assert.throws(() => inspect('v1.2.4'), /publication may have started/);
  failed.run_attempt = 3;
  assert.throws(() => inspect('v1.2.4'), /unresolved prior release/);
});

function published(pair: ReturnType<typeof examples>) {
  const { records, final } = pair;
  Object.assign(final.run, success);
  const publish = final.jobs.find((job) => job.name === 'publish')!;
  Object.assign(publish, success);
  const result = { ...publish, id: 707, name: 'registry' };
  records.set('actions/runs/14/attempts/1/jobs', list('jobs', [...final.jobs, result]));
  records.set('actions/runs/14/pending_deployments', []);
  records.set('actions/runs/14/approvals', [
    { environments: [env], state: 'approved', user: { id: 7 } },
  ]);
  return result;
}

test('a patch binds the pure PR and actual audit, uses one tag and never reads an archive', async () => {
  const pair = examples();
  const { records, api, final } = pair;
  const release = 'v1.2.3';
  final.run.head_branch = release;
  for (const job of final.jobs) job.head_branch = release;
  records.set(
    'actions/workflows/release.yml/runs?event=push&branch=' + release,
    list('workflow_runs', [final.run]),
  );
  const history = 'actions/workflows/release.yml/runs?event=push';
  records.set(history, list('workflow_runs', [preceding]));
  records.set('actions/workflows/release-candidate.yml/runs?event=push', list('workflow_runs', []));
  const no = (): never => assert.fail('unexpected archive or registry read');
  const direct = ['42', sha, 'v1.2.3'];
  const reads = {
    api,
    archive: no,
    refs: () => {},
    now,
    npm: async (url: string) => Response.json(npmRecord(indexOf(url), false)),
    version: async () => ({ version: '1.2.3', parent: 'd'.repeat(40) }),
  };
  const inputs = {
    set: set.map((p) => ({ ...p, manifest: { ...p.manifest, version: '1.2.3' } })),
    notes: '',
  };
  const inspect = parseCheck(['inspect', ...direct]);
  assert.equal((await observe(inspect, inputs, reads)).status, 'INSPECTED');
  const altered = (path: string) =>
    path.includes('main-audit.yml') ? list('workflow_runs', []) : api(path);
  await assert.rejects(observe(inspect, inputs, { ...reads, api: altered }), /main audit/);
  const wrong = (path: string) =>
    path === 'pulls/42'
      ? { ...(api(path) as object), merge_commit_sha: '0'.repeat(40) }
      : api(path);
  await assert.rejects(observe(inspect, inputs, { ...reads, api: wrong }), /merged release/);
  const conflict = async () => Response.json(npmRecord(0, true));
  await assert.rejects(observe(inspect, inputs, { ...reads, npm: conflict }));
  await assert.rejects(
    observe(parseCheck(['inspect', '42', sha, 'v1.3.1']), inputs, reads),
    /pure patch/,
  );
  await assert.rejects(
    observe(inspect, inputs, { ...reads, version: async () => null }),
    /pure patch/,
  );
  await assert.rejects(
    observe(parseCheck(['inspect', '42', sha, 'v1.2.3-rc.1']), inputs, reads),
    /single final tag/,
  );
  assert.throws(() => parseCheck(['inspect', '42', sha, 'v2.0.0']));
  assert.throws(() => parseCheck(['compare', ...direct, '13', '14']));
  assert.throws(() =>
    checkRefs(inspect.cut, sha + '\trefs/heads/main\n' + sha + '\trefs/tags/v1.2.3-rc.1'),
  );
  records.set(history, list('workflow_runs', [final.run, preceding]));
  const read = (action: string) =>
    observe(parseCheck([action, ...direct, '14']), inputs, { ...reads, npm: no });
  const wrongPatch = async (action: string) => {
    const command = parseCheck([action, ...direct, '14']);
    for (const version of [null, '1.2.4']) {
      await assert.rejects(
        observe(command, inputs, {
          ...reads,
          npm: no,
          version: async () => (version ? { version, parent: 'd'.repeat(40) } : null),
        }),
        /pure patch/,
      );
    }
    for (const prior of ['v1.1.2', 'v0.2.2', 'v1.2.4']) {
      const different = (path: string) =>
        path.startsWith(history + '&per_page=')
          ? list('workflow_runs', [final.run, { ...preceding, head_branch: prior }])
          : api(path);
      await assert.rejects(
        observe(command, inputs, { ...reads, api: different, npm: no }),
        /pure patch|advance/,
      );
    }
  };
  await wrongPatch('waiting');
  assert.equal((await read('waiting')).status, 'WAITING');
  final.run.run_attempt = 2;
  await assert.rejects(read('waiting'), /attempts\/2/);
  final.run.run_attempt = 1;
  const registry = published(pair);
  assert.equal((await read('verify')).status, 'VERIFIED');
  await wrongPatch('verify');
  for (const change of [
    { conclusion: 'failure' },
    { name: 'other' },
    { run_id: 12 },
    { head_sha: 'c'.repeat(40) },
  ]) {
    const before = { ...registry };
    Object.assign(registry, change);
    await assert.rejects(read('verify'));
    Object.assign(registry, before);
  }
  records.set('actions/runs/14/approvals', []);
  await assert.rejects(read('verify'), /deployment review/);
});

// The rule in docs/delivery/releasing.md: with unchanged names, a later patch or the next
// minor takes one final tag. The published line here is 1.2.2.
test('the next minor takes one final tag, a skipped minor, a major or changed names do not', async () => {
  const { api, records } = examples();
  records.set('actions/workflows/release.yml/runs?event=push', list('workflow_runs', [preceding]));
  records.set('actions/workflows/release-candidate.yml/runs?event=push', list('workflow_runs', []));
  const inspect = (tag: string, packages = set) =>
    observe(
      parseCheck(['inspect', '42', sha, tag]),
      { set: packages, notes: 'release notes' },
      {
        api,
        archive: () => assert.fail('unexpected archive read'),
        refs: () => {},
        now,
        npm: async (url) =>
          url.endsWith('added')
            ? Response.json({ error: 'Not found' }, { status: 404 })
            : Response.json(npmRecord(indexOf(url), false)),
      },
    );
  const next = await inspect('v1.3.0');
  assert.equal(next.status, 'INSPECTED');
  assert.equal(next.candidate, '');
  for (const tag of ['v1.4.0', 'v1.3.1', 'v1.2.0', 'v1.1.0'])
    await assert.rejects(inspect(tag), /next minor/, tag);
  for (const tag of ['v2.0.0', 'v2.1.0', 'v01.3.0', 'v1.03.0'])
    await assert.rejects(async () => inspect(tag), /next minor|candidate procedure/, tag);
  const added = { folder: 'added', directory: '', manifest: { name: '@temrax/added', version } };
  await assert.rejects(inspect('v1.3.0', [...set, added]), /HTTP 404/);
  await assert.rejects(inspect('v1.3.0', [set[1]!]), /removed package/);
});

test('a failed minor proof spends the version and the next patch follows it', () => {
  const { api, records, final } = examples();
  const spent = { ...final.run, status: 'completed', conclusion: 'failure' };
  const jobs = final.jobs.map((job) => ({
    ...job,
    status: 'completed',
    conclusion:
      job.name === 'publish'
        ? 'skipped'
        : job.name === 'suite (26, part 1 of 4)'
          ? 'failure'
          : 'success',
    steps: [],
  }));
  records.set(
    'actions/workflows/release.yml/runs?event=push',
    list('workflow_runs', [spent, preceding]),
  );
  records.set('actions/workflows/release-candidate.yml/runs?event=push', list('workflow_runs', []));
  records.set('actions/runs/14/attempts/1/jobs', list('jobs', jobs));
  const inspect = (tag: string) => checkHistory(api, parseCheck(['inspect', '42', sha, tag]).cut);
  assert.equal(inspect('v1.3.1'), '1.2.2');
  assert.throws(() => inspect('v1.3.0'), /already used/);
  assert.throws(() => inspect('v1.4.0'), /unresolved prior release/);
  jobs.find((job) => job.name === 'publish')!.conclusion = 'failure';
  assert.throws(() => inspect('v1.3.1'), /publication may have started/);
});

const darwin = ['@temrax/keeper-darwin-arm64', '@temrax/keeper-darwin-x64'];
const old = [
  'temrax',
  '@temrax/router',
  '@temrax/supervisor',
  ...Array.from({ length: 20 }, (_, i) => '@temrax/part-' + i),
];

function transition() {
  const v = '0.10.0';
  const names = [...old, ...darwin];
  const workspace = names.map((name): WorkspacePackage => ({
    folder: name.split('/').at(-1)!,
    directory: '',
    manifest: { name, version: v, ...edges(name, 'workspace:' + v) },
  }));
  function edges(name: string, pin: string) {
    if (name === 'temrax')
      return { dependencies: Object.fromEntries(old.slice(1).map((dep) => [dep, pin])) };
    if (name === '@temrax/supervisor' && pin !== '0.9.0')
      return { optionalDependencies: Object.fromEntries(darwin.map((dep) => [dep, pin])) };
    return {};
  }
  const files = workspace.map(({ manifest: { name } }) => ({
    name: 'tarballs/' + name.replace('@', '').replace('/', '-') + '-' + v + '.tgz',
    bytes: Buffer.from('packed ' + name),
  }));
  const items = workspace.map(({ folder, manifest: { name } }, i) => ({
    folder,
    name,
    version: v,
    private: false,
    tarball: files[i]!.name.slice(9),
    sha512: sha512(files[i]!.bytes),
  }));
  const archive = pack([
    { name: 'release.json', bytes: Buffer.from(JSON.stringify({ format: 1, packages: items })) },
    ...files,
  ]);
  const manifest = checkArtifact(archive, digest(archive), workspace).manifest;
  const tarball = (name: string) =>
    'https://registry.npmjs.org/' + name + '/-/' + name.split('/').at(-1) + '-' + v + '.tgz';
  const published = new Set<string>();
  const unproven = new Set(darwin);
  const npm = async (url: string) => {
    const i = names.findIndex(
      (name) => url.endsWith('/' + encodeURIComponent(name)) || url === tarball(name),
    );
    assert(i >= 0, 'unexpected registry URL ' + url);
    const name = names[i]!;
    if (url.endsWith('.tgz')) return new Response(files[i]!.bytes);
    const entry = (value: string) => ({
      name,
      version: value,
      ...edges(name, value),
      ...(unproven.has(name) ? {} : { _npmUser: { trustedPublisher: { id: 'github' } } }),
      dist: {
        integrity: items[i]!.sha512,
        tarball: tarball(name),
        ...(unproven.has(name)
          ? {}
          : { attestations: { provenance: { predicateType: 'https://slsa.dev/provenance/v1' } } }),
      },
    });
    if (darwin.includes(name) && !published.has(name))
      return Response.json({ error: 'Not found' }, { status: 404 });
    return Response.json({
      name,
      'dist-tags': { latest: published.has(name) ? v : '0.9.0' },
      versions: {
        ...(old.includes(name) ? { '0.9.0': entry('0.9.0') } : {}),
        ...(published.has(name) ? { [v]: entry(v) } : {}),
      },
    });
  };
  const { api, records, rc, final } = examples();
  for (const run of [rc, final]) {
    const branch = 'v' + v + (run === rc ? '-rc.1' : '');
    run.run.head_branch = branch;
    run.file.workflow_run.head_branch = branch;
    run.file.digest = digest(archive);
    run.file.size_in_bytes = archive.length;
    for (const job of run.jobs) job.head_branch = branch;
    records.set(
      'actions/workflows/' + run.filename + '/runs?event=push&branch=' + branch,
      list('workflow_runs', [run.run]),
    );
  }
  records.set(
    'actions/workflows/release.yml/runs?event=push',
    list('workflow_runs', [final.run, { ...preceding, head_branch: 'v0.9.0' }]),
  );
  const check = (operation: string, registry = npm) =>
    observe(
      parseCheck([operation, '42', sha, 'v0.10.0-rc.1', '13', '14']),
      { set: workspace, notes: '' },
      {
        api,
        archive: () => archive,
        npm: registry,
        refs: () => {},
        now,
      },
    );
  function completed() {
    Object.assign(final.run, success);
    const deployment = final.jobs.find((job) => job.name === 'publish')!;
    Object.assign(deployment, success);
    records.set(
      'actions/runs/14/attempts/1/jobs',
      list('jobs', [...final.jobs, { ...deployment, id: 707, name: 'registry' }]),
    );
    records.set('actions/runs/14/pending_deployments', []);
    records.set('actions/runs/14/approvals', [
      { environments: [env], state: 'approved', user: { id: 7 } },
    ]);
    for (const name of names) published.add(name);
  }
  return { workspace, npm, manifest, published, unproven, check, completed, final };
}

test('first publication requires a matched pair and both exact manual versions before deployment', async () => {
  const { workspace, npm, manifest, published, check, final } = transition();
  const inspection = await preflight(workspace, '0.9.0', undefined, npm);
  assert.deepEqual(inspection, { setup: [], pending: 25, present: 0, newNames: darwin });
  const first = await check('compare');
  assert.equal(first.status, 'ONBOARDING_REQUIRED');
  assert.deepEqual('newNames' in first && first.newNames, darwin);
  published.add(darwin[0]!);
  await assert.rejects(preflight(workspace, '0.9.0', manifest, npm), /already present/);
  const partial = await check('compare');
  assert.equal(partial.status, 'ONBOARDING_REQUIRED');
  assert.deepEqual('newNames' in partial && partial.newNames, [darwin[1]]);
  published.add(darwin[1]!);
  const matched = await check('compare');
  assert.equal(matched.status, 'MATCHED');
  assert.equal('pending' in matched && matched.pending, 23);
  assert.equal('present' in matched && matched.present, 2);
  final.jobs[0]!.conclusion = 'failure';
  await assert.rejects(check('compare'), /missing proof/);
});

test('only the two approved first publications can finish without provenance', async () => {
  const { completed, check, manifest, npm, unproven } = transition();
  completed();
  const first = manifest.packages.filter((pkg) => darwin.includes(pkg.name));
  const observed: string[] = [];
  const read = (url: string, method?: 'HEAD') => {
    if (method === 'HEAD') observed.push(url);
    return npm(url);
  };
  assert.deepEqual(await reconcile(first, Infinity, read), darwin);
  assert.equal(observed.length, 2);
  assert.equal((await check('verify')).status, 'VERIFIED');
  const cli = manifest.packages.find((p) => p.name === 'temrax')!;
  unproven.add(cli.name);
  await assert.rejects(
    reconcile([cli], Infinity, npm, async () => {}),
    /incomplete.*temrax/,
  );
  const extra = async (url: string) => {
    const data = await (await npm(url)).json();
    data.versions['0.9.1'] = {};
    return Response.json(data);
  };
  await assert.rejects(
    reconcile(first, Infinity, extra, async () => {}),
    /incomplete.*keeper/,
  );
});

test('the macOS keeper at 0.10.1 still requires provenance as the only published version', async () => {
  const name = '@temrax/keeper-darwin-arm64';
  const version = '0.10.1';
  const integrity = sha512(Buffer.from('packed ' + name));
  const tarball =
    'https://registry.npmjs.org/@temrax/keeper-darwin-arm64/-/keeper-darwin-arm64-0.10.1.tgz';
  const read = async (url: string, method?: 'HEAD') => {
    if (method === 'HEAD') {
      assert.equal(url, tarball);
      return new Response(null);
    }
    return Response.json({
      name,
      'dist-tags': { latest: version },
      versions: { [version]: { name, version, dist: { integrity, tarball } } },
    });
  };
  await assert.rejects(
    reconcile([{ name, version, sha512: integrity }], Infinity, read, async () => {}),
    { message: 'npm propagation incomplete for ' + name },
  );
});

test('comparison refuses an unexpected existing version, publisher, pin or archive', async () => {
  const { workspace, npm, manifest, published, check } = transition();
  published.add(darwin[0]!);
  const altered = (change: (entry: Record<string, unknown>) => void) => async (url: string) => {
    const reply = await npm(url);
    if (!url.endsWith('darwin-arm64')) return reply;
    const record = await reply.json();
    change(record.versions['0.10.0']);
    return Response.json(record);
  };
  for (const invalid of [
    altered((e) => {
      e.version = '0.10.1';
    }),
    altered((e) => {
      e._npmUser = { trustedPublisher: { id: 'other' } };
    }),
    altered((e) => {
      e.dependencies = { temrax: '0.9.0' };
    }),
    altered((e) => {
      e.dist = { integrity: 'sha512-wrong' };
    }),
  ])
    await assert.rejects(
      preflight(workspace, '0.9.0', manifest, invalid, 'compare'),
      /unexpected first publication|unexpected dependencies|registry differs/,
    );
  published.add('temrax');
  await assert.rejects(check('compare'), /version already present/);
});

test('an unavailable registry or changed set cannot identify new names', async () => {
  const { workspace, npm, unproven } = transition();
  for (const bad of [
    new Response(null, { status: 404 }),
    Response.json({ error: 'Not found' }, { status: 503 }),
    Response.json({ error: 'Not found', other: true }, { status: 404 }),
    new Response('{"error":"denied","error":"Not found"}', { status: 404 }),
  ]) {
    await assert.rejects(
      preflight(workspace, '0.9.0', undefined, async (url) =>
        url.endsWith('darwin-arm64') ? bad : npm(url),
      ),
    );
  }
  await assert.rejects(
    preflight(workspace, '0.9.0', undefined, async (url) =>
      url.endsWith('/temrax') ? Response.json({ error: 'Not found' }, { status: 404 }) : npm(url),
    ),
  );
  const missingEdge = workspace.map((p) =>
    p.folder === 'supervisor' ? { ...p, manifest: { ...p.manifest, optionalDependencies: {} } } : p,
  );
  await assert.rejects(preflight(missingEdge, '0.9.0', undefined, npm), /missing optional keeper/);
  const other = workspace.map((p) =>
    p.manifest.name === darwin[0]
      ? { ...p, manifest: { ...p.manifest, name: '@temrax/other' } }
      : p,
  );
  await assert.rejects(preflight(other, '0.9.0', undefined, npm), /missing optional keeper/);
  await assert.rejects(preflight(workspace.slice(0, -1), '0.9.0', undefined, npm));
  await assert.rejects(preflight(workspace.slice(1), '0.9.0', undefined, npm));
  await assert.rejects(preflight([...workspace, workspace[0]!], '0.9.0', undefined, npm));
  await assert.rejects(preflight(workspace, '0.8.0', undefined, npm));
  unproven.add('temrax');
  await assert.rejects(preflight(workspace, '0.9.0', undefined, npm), /unproven publisher/);
});

test('the two manual names require setup on the following release', async () => {
  const { workspace, npm, completed, unproven } = transition();
  completed();
  const next = workspace.map((p) => ({ ...p, manifest: { ...p.manifest, version: '1.0.0' } }));
  assert.deepEqual((await preflight(next, '0.10.0', undefined, npm)).setup, darwin);
  unproven.add('temrax');
  await assert.rejects(preflight(next, '0.10.0', undefined, npm), /unproven publisher/);
});

// Independent workflow traces. The allowed interruption positions below
// come from the order of the release jobs, never from the checker.
const runnerSetup = 'Set up job';
const clone = 'Run actions/checkout@' + '2'.repeat(40);
const nodeSetup = 'Run actions/setup-node@' + '3'.repeat(40);
const pnpmSetup = 'Run pnpm/action-setup@' + '4'.repeat(40);
const verifyCommit = 'Verify the checked-out commit';
const fetchZip = 'Run actions/download-artifact@' + '5'.repeat(40);
const hashList = 'Verify the release manifest';
const installSteps = [
  runnerSetup,
  clone,
  nodeSetup,
  verifyCommit,
  fetchZip,
  hashList,
  'Install the tarballs cleanly and start the keeper',
];
const suiteSteps = [
  runnerSetup,
  clone,
  verifyCommit,
  pnpmSetup,
  nodeSetup,
  'Install dependencies',
  fetchZip,
  hashList,
  'Run the suite against the packed packages',
];

function trace(labels: string[], stop = -1) {
  return labels.map((name, i) => ({
    name,
    number: i + 1,
    status: 'completed',
    conclusion: i === stop ? 'cancelled' : stop < 0 || i < stop ? 'success' : 'skipped',
  }));
}

function repeated(
  kind: 'candidate' | 'waiting' = 'waiting',
  index = 4,
  stop = 2,
  pair = examples(),
) {
  const { api, records, final, rc } = pair;
  const sample = kind === 'candidate' ? rc : final;
  const base = 'actions/runs/' + sample.run.id;
  const original = structuredClone({ ...sample.run, status: 'completed', conclusion: 'cancelled' });
  sample.run.run_attempt = 2;
  records.set(base + '/attempts/1', original);
  records.set(base + '/attempts/2', sample.run);
  const first = sample.jobs.map((job, i) => {
    const names =
      i === 0
        ? [
            runnerSetup,
            'Build, pack and check every shipped file',
            'Run actions/upload-artifact@' + '7'.repeat(40),
          ]
        : job.name.startsWith('suite (')
          ? suiteSteps
          : job.name.startsWith('windows-install (')
            ? installSteps
            : [];
    return {
      ...job,
      status: 'completed',
      conclusion: i === index ? 'cancelled' : job.name === 'publish' ? 'skipped' : 'success',
      started_at: '2029-12-31T23:57:00Z',
      steps: trace(names, i === index ? stop : -1),
    };
  });
  const second = structuredClone(first);
  for (const [i, job] of second.entries()) {
    job.id += 200;
    job.run_attempt = 2;
    if (i === index || job.name === 'publish') {
      const { status, conclusion } = sample.jobs[i]!;
      Object.assign(job, { status, conclusion });
      job.started_at = '2030-01-01T00:02:00Z';
      job.completed_at = '2030-01-01T00:04:00Z';
      job.steps = trace(job.steps.map((s) => s.name));
    }
  }
  records.set(base + '/attempts/1/jobs', list('jobs', first));
  records.set(base + '/attempts/2/jobs', list('jobs', second));
  const receipt = 'actions/jobs/' + first[0]!.id + '/logs';
  const lines = [
    '2029-12-31T23:59:58Z SHA256 digest of uploaded artifact is ' + digest(zip).slice(7),
    '2029-12-31T23:59:59Z Artifact release successfully finalized. Artifact ID ' + sample.file.id,
  ].join('\n');
  records.set(receipt, lines);
  return {
    first,
    second,
    api,
    records,
    original,
    receipt,
    lines,
    sample,
    check: () => proof(api, cut, kind, now()),
  };
}

function suiteRetry() {
  const pair = examples();
  const { final, records, api } = pair;
  const direct = ['42', sha, 'v1.2.3', '14'];
  const history = 'actions/workflows/release.yml/runs?event=push';
  final.run.head_branch = 'v1.2.3';
  final.file.workflow_run.head_branch = 'v1.2.3';
  for (const job of final.jobs) job.head_branch = 'v1.2.3';
  records.set(history, list('workflow_runs', [final.run, preceding]));
  records.set(history + '&branch=v1.2.3', list('workflow_runs', [final.run]));
  records.set('actions/workflows/release-candidate.yml/runs?event=push', list('workflow_runs', []));
  const repeat = repeated('waiting', 1, suiteSteps.length - 1, pair);
  const { original, first, second } = repeat;
  original.conclusion = 'failure';
  first[1]!.conclusion = 'failure';
  first[1]!.steps.at(-1)!.conclusion = 'failure';
  function read(operation = 'waiting') {
    return observe(
      parseCheck([operation, ...direct]),
      { set, notes: '' },
      {
        api,
        refs: () => {},
        archive: () => assert.fail('no second download'),
        now,
        version: async () => ({ version: '1.2.3', parent: 'd'.repeat(40) }),
      },
    );
  }
  function finish() {
    published(pair);
    records.set('actions/runs/14/attempts/1/jobs', list('jobs', first));
    const publish = second[5]!;
    Object.assign(publish, success);
    records.set(
      'actions/runs/14/attempts/2/jobs',
      list('jobs', [...second, { ...publish, id: 707, name: 'registry' }]),
    );
  }
  return { ...repeat, read, finish };
}

test('waiting and verification record the one repeated packed test of the same build', async () => {
  const { read, finish, sample } = suiteRetry();
  const waiting = await read();
  assert.equal(waiting.status, 'WAITING');
  assert.ok('deployment' in waiting);
  assert.deepEqual(waiting.deployment, {
    run: sample.run.html_url,
    attempt: 2,
    completed: '2030-01-01T00:04:00Z',
    recovered: 'suite (26, part 1 of 4)',
  });
  finish();
  const verified = await read('verify');
  assert.equal(verified.status, 'VERIFIED');
  assert.ok('deployment' in verified);
  assert.deepEqual(verified.deployment, waiting.deployment);
});

test('a repeat cannot replace a build, a manifest check, another failure or a publication', async () => {
  for (const edit of [
    (x) => {
      x.sample.run.run_attempt = 3;
    },
    (x) => {
      x.first[5]!.steps = trace(['Publish']);
    },
    (x) => {
      x.first[5]!.conclusion = 'failure';
    },
    (x) => {
      x.first[2]!.conclusion = 'failure';
    },
    (x) => {
      x.first[1]!.steps[7]!.conclusion = 'failure';
    },
    (x) => {
      x.first[1]!.steps.at(-1)!.conclusion = 'cancelled';
    },
    (x) => {
      x.second[1]!.conclusion = 'failure';
    },
    (x) => {
      x.second[1]!.steps[7]!.conclusion = 'skipped';
    },
    (x) => {
      x.second[0]!.completed_at = '2030-01-01T00:01:00Z';
    },
    (x) => {
      x.sample.file.id++;
    },
    (x) => {
      x.sample.file.digest = 'sha256:' + '1'.repeat(64);
    },
    (x) => {
      x.first[1]!.conclusion = 'success';
      x.first[3]!.conclusion = 'failure';
    },
  ] satisfies ((x: ReturnType<typeof suiteRetry>) => void)[]) {
    const x = suiteRetry();
    edit(x);
    await assert.rejects(x.read());
    x.finish();
    await assert.rejects(x.read('verify'));
  }
});

test('only the enumerated setup positions can interrupt a proof before any product work', () => {
  for (const [index, labels, allowed] of [
    [1, suiteSteps, [0, 1, 3, 4]],
    [2, suiteSteps, [0, 1, 3, 4]],
    [3, installSteps, [0, 1, 2]],
    [4, installSteps, [0, 1, 2]],
  ] as const) {
    for (const [i, step] of labels.entries()) {
      const { check } = repeated('waiting', index, i);
      if (allowed.some((position) => position === i))
        assert.equal(check().run.run_attempt, 2, step);
      else assert.throws(check, /setup-only/, step);
    }
  }
  for (const reason of ['failure', 'timed_out']) {
    const { first, check } = repeated();
    first[4]!.conclusion = reason;
    first[4]!.steps[2]!.conclusion = reason;
    assert.equal(check().recovered, 'windows-install (26)');
  }
  assert.equal(repeated('candidate', 1, 4).check().recovered, 'suite (26, part 1 of 4)');
  assert.throws(repeated('waiting', 0, 0).check, /build cannot repeat/);
});

test('a successful repeat retains the original build, proof jobs and waiting deployment', async () => {
  const { first, api, sample, second } = repeated();
  first[4]!.steps.push(
    ...[
      { name: 'Post ' + nodeSetup, number: 13, status: 'completed', conclusion: 'skipped' },
      { name: 'Post ' + clone, number: 14, status: 'completed', conclusion: 'success' },
      { name: 'Complete job', number: 15, status: 'completed', conclusion: 'success' },
    ],
  );
  const result = await observe(
    parseCheck(['compare', ...args]),
    { set, notes: '' },
    { api, archive: () => zip, refs: () => {}, now, npm },
  );
  assert.equal(result.status, 'MATCHED');
  assert.equal(result.finalProof?.recovered, 'windows-install (26)');
  assert.equal(result.finalProof?.attempt, 2);
  Object.assign(sample.run, success);
  Object.assign(second[5]!, success);
  assert.equal(proof(api, cut, 'published', now()).publish?.conclusion, 'success');
});

test('a job label or a green replacement cannot excuse even one missing or executed original step', () => {
  for (const edit of [
    (rows) => {
      rows.splice(5, 1);
    },
    (rows) => {
      rows.length = 0;
    },
    (rows) => {
      rows[1]!.status = 'queued';
    },
    (rows) => {
      rows[2]!.name = 'Run another command';
    },
    (rows) => {
      rows[3]!.conclusion = 'success';
    },
    (rows) => {
      rows[5]!.number = 5;
    },
    (rows) => {
      rows[6]!.conclusion = 'failure';
    },
    (rows) => {
      rows.push({ ...rows[0]!, number: 8, name: 'Unexpected' });
    },
    (rows) => {
      rows[2]!.conclusion = 'skipped';
    },
  ] satisfies ((steps: ReturnType<typeof trace>) => void)[]) {
    const { first, check } = repeated();
    edit(first[4]!.steps);
    assert.throws(check);
  }
});

test('a changed original, second execution of another proof or bad replacement stops recovery', () => {
  for (const change of [
    (x) => {
      x.original.head_sha = '0'.repeat(40);
    },
    (x) => {
      x.original.run_attempt = 2;
    },
    (x) => {
      x.original.conclusion = 'success';
    },
    (x) => {
      x.sample.run.run_attempt = 3;
    },
    (x) => {
      x.first[2]!.conclusion = 'failure';
    },
    (x) => {
      x.first[2]!.run_id = 444;
    },
    (x) => {
      x.first[5]!.conclusion = 'success';
    },
    (x) => {
      x.first[5]!.steps = trace(['Publish']);
    },
    (x) => {
      x.second[0]!.started_at = '2029-12-31T23:58:00Z';
    },
    (x) => {
      x.second[0]!.steps[1]!.name = 'Changed build';
    },
    (x) => {
      x.second[1]!.completed_at = '2030-01-01T00:00:01Z';
    },
    (x) => {
      x.second[2]!.steps = [];
    },
    (x) => {
      x.second[3]!.steps[5]!.conclusion = 'skipped';
    },
    (x) => {
      x.second[4]!.conclusion = 'failure';
    },
    (x) => {
      x.second[4]!.steps[6]!.conclusion = 'skipped';
    },
    (x) => {
      x.second[4]!.steps[1]!.name = 'Run actions/checkout@' + 'a'.repeat(40);
    },
    (x) => {
      x.second[4]!.id = x.first[4]!.id;
    },
    (x) => {
      x.second[4]!.run_attempt = 1;
    },
    (x) => {
      x.second[4]!.started_at = x.first[4]!.started_at;
    },
    (x) => {
      x.sample.file.id++;
    },
    (x) => {
      x.sample.file.digest = 'sha256:' + '1'.repeat(64);
    },
    (x) => {
      x.records.set(x.receipt, x.lines + '\n' + x.lines);
    },
    (x) => {
      x.records.set(x.receipt, '');
    },
  ] satisfies ((x: ReturnType<typeof repeated>) => void)[]) {
    const fixture = repeated();
    change(fixture);
    assert.throws(fixture.check, change.toString());
  }
});

test('the push history permits at most one second attempt in the pair', () => {
  const { api, rc, final } = examples();
  final.run.run_attempt = 2;
  assert.equal(checkHistory(api, cut), '1.2.2');
  rc.run.run_attempt = 2;
  assert.throws(() => checkHistory(api, cut), /more than one/);
  final.run.run_attempt = 1;
  rc.run.run_attempt = 3;
  assert.throws(() => checkHistory(api, cut), /superseded/);
});

test('completion still needs the original upload on either recovered tag run', async () => {
  for (const stage of ['candidate', 'waiting'] as const) {
    const pair = examples();
    const repeatedRun = repeated(stage, 4, 2, pair);
    if (stage === 'candidate') {
      published(pair);
    } else {
      Object.assign(pair.final.run, success);
      const publish = repeatedRun.second[5]!;
      Object.assign(publish, success);
      pair.records.set(
        'actions/runs/14/attempts/2/jobs',
        list('jobs', [...repeatedRun.second, { ...publish, id: 707, name: 'registry' }]),
      );
      pair.records.set('actions/runs/14/pending_deployments', []);
      pair.records.set('actions/runs/14/approvals', [
        { environments: [env], state: 'approved', user: { id: 7 } },
      ]);
    }
    const verify = () =>
      observe(
        parseCheck(['verify', ...args]),
        { set, notes: '' },
        { api: pair.api, archive: () => assert.fail('no second download'), refs: () => {}, now },
      );
    assert.equal((await verify()).status, 'VERIFIED');
    pair.records.set(repeatedRun.receipt, 'missing upload');
    await assert.rejects(verify(), { actual: [], expected: [digest(zip)] });
  }
});

test('the completion read also bounds attempts across both runs', async () => {
  const pair = examples();
  published(pair);
  const verify = () =>
    observe(
      parseCheck(['verify', ...args]),
      { set, notes: '' },
      {
        api: pair.api,
        archive: () => assert.fail('no second download'),
        refs: () => {},
        now,
      },
    );
  assert.equal((await verify()).status, 'VERIFIED');
  pair.rc.jobs[0]!.conclusion = 'failure';
  await assert.rejects(verify(), /missing proof/);
  pair.rc.jobs[0]!.conclusion = 'success';
  for (const sample of [pair.rc, pair.final]) {
    sample.run.run_attempt = 2;
    await assert.rejects(verify(), /attempts\/2/);
    sample.run.run_attempt = 1;
  }
  pair.rc.run.run_attempt = 2;
  pair.final.run.run_attempt = 2;
  assert.throws(() => checkHistory(pair.api, cut), /more than one repeated release proof/);
  await assert.rejects(verify());
});

// Independent registry examples from the two public placeholder archives.
// Neither their identities nor the expected outcomes come from the checker.
const staging = '0.0.0-stage';
function placeholder(arch: 'arm64' | 'x64') {
  const name = '@temrax/keeper-darwin-' + arch;
  return {
    name,
    version: staging,
    stub: true,
    dist: {
      integrity:
        arch === 'arm64'
          ? 'sha512-1/NB0QXE3pPpW9nvveZ34COw97Q6o6OnUnMTNNUZViOymWrIVtsksUsuat2TVWcLkQON/K18QtMd5a7s0EE65g=='
          : 'sha512-whMdPTLkq3Sm/aTOBSUTlFfAIq3r10Cvt/gpjj4XvfPCwSIK+I8T/k2bPrUOqBhgOJNvn4mUKOl9XY+C4sozOg==',
      tarball:
        'https://registry.npmjs.org/' + name + '/-/keeper-darwin-' + arch + '-0.0.0-stage.tgz',
    },
  };
}

test('only the two known npm placeholders can accompany the first keeper versions', async () => {
  for (const arch of ['arm64', 'x64'] as const) {
    const { published, check, workspace, manifest, npm } = transition();
    if (arch === 'x64') published.add(darwin[0]!);
    const stub = placeholder(arch);
    const other = placeholder(arch === 'arm64' ? 'x64' : 'arm64');
    published.add(stub.name);
    const read =
      (versions: Record<string, unknown>, latest = '0.10.0') =>
      async (url: string) => {
        const response = await npm(url);
        if (!url.endsWith(encodeURIComponent(stub.name))) return response;
        const record = await response.json();
        Object.assign(record.versions, versions);
        record['dist-tags'].latest = latest;
        return Response.json(record);
      };
    const valid = read({ [staging]: stub });
    await assert.rejects(preflight(workspace, '0.9.0', manifest, valid), /already present/);
    const result = await check('compare', valid);
    assert.equal(result.status, arch === 'arm64' ? 'ONBOARDING_REQUIRED' : 'MATCHED');
    assert.equal('present' in result && result.present, published.size);
    const target = (await (await npm('/' + encodeURIComponent(stub.name))).json()).versions[
      '0.10.0'
    ];
    const invalid = [
      read({ '0.0.1': stub }),
      read({ [staging]: stub, '0.0.1': stub }),
      read({ [staging]: { ...stub, version: '0.0.1' } }),
      read({ [staging]: { ...stub, name: other.name } }),
      read({ [staging]: { ...stub, stub: false } }),
      read({ [staging]: { ...stub, dist: { ...stub.dist, integrity: other.dist.integrity } } }),
      read({ [staging]: { ...stub, dist: { ...stub.dist, tarball: other.dist.tarball } } }),
      read({ [staging]: { ...stub, scripts: { install: 'unexpected' } } }),
      read({ [staging]: { ...stub, bin: 'unexpected' } }),
      ...['dependencies', 'optionalDependencies', 'peerDependencies'].map((field) =>
        read({ [staging]: { ...stub, [field]: { temrax: '0.9.0' } } }),
      ),
      read({ [staging]: stub, '0.10.0': { ...target, stub: true } }),
    ];
    for (const bad of [
      ...invalid,
      read({ [staging]: stub }, staging),
      read({ [staging]: stub, '0.10.0': undefined }),
    ])
      await assert.rejects(
        preflight(workspace, '0.9.0', manifest, bad, 'compare'),
        /unexpected first publication/,
      );
  }
});

test('only a complete Windows plan on the exact parent can replace version CI', async () => {
  const { api, records } = examples();
  const command = parseCheck(['inspect', '42', sha, 'v1.2.3']);
  const { cut: patch } = command;
  const parent = 'd'.repeat(40);
  const runs = 'actions/workflows/ci.yml/runs?';
  const main = runs + 'branch=main&head_sha=';
  const group = runs + 'event=merge_group&head_sha=' + parent;
  const daily = (api(main + sha) as { workflow_runs: Record<string, unknown>[] }).workflow_runs[0]!;
  const run = {
    ...daily,
    event: 'merge_group',
    head_sha: parent,
    head_branch: 'gh-readonly-queue/main/pr-41-' + 'b'.repeat(40),
  };
  const jobs = [
    'plan',
    'ci-gate',
    'windows-proof',
    ...Array.from({ length: 48 }, (_, i) => 'windows-test (part ' + (i + 1) + ' of 48)'),
  ].map((name) => ({ ...success, name, run_id: 80, run_attempt: 1, head_sha: parent }));
  const path = 'actions/runs/80/attempts/1/jobs';
  records.set(group, list('workflow_runs', [run]));
  records.set(path, list('jobs', jobs));
  records.set(main + sha, list('workflow_runs', []));
  records.set('actions/workflows/release.yml/runs?event=push', list('workflow_runs', [preceding]));
  records.set('actions/workflows/release-candidate.yml/runs?event=push', list('workflow_runs', []));
  const inspect = (pure: boolean) =>
    observe(
      command,
      {
        set: set.map((p) => ({ ...p, manifest: { ...p.manifest, version: '1.2.3' } })),
        notes: '',
      },
      {
        api,
        archive: () => assert.fail('unexpected archive'),
        refs: () => {},
        now,
        npm: async (url) => Response.json(npmRecord(indexOf(url), false)),
        version: async () => (pure ? { parent, version: '1.2.3' } : null),
      },
    );
  const result = await inspect(true);
  assert.equal(result.status, 'INSPECTED');
  assert.deepEqual(result.ci, { commit: parent, run: 80, event: 'merge_group', attempt: 1 });
  await assert.rejects(inspect(false), /successful full/);
  assert.throws(() => checkLanding(api, patch), /successful full/);
  for (const change of [
    { head_sha: sha },
    { head_branch: 'main' },
    { event: 'pull_request' },
    { conclusion: 'failure' },
    { head_repository: { id: 99 } },
  ]) {
    records.set(group, list('workflow_runs', [{ ...run, ...change }]));
    assert.throws(() => checkLanding(api, patch, parent), /successful full/);
  }
  records.set(group, list('workflow_runs', [run]));
  for (const bad of [
    jobs.slice(0, -1),
    jobs.slice(0, 3),
    jobs.filter((j) => j.name !== 'windows-proof'),
    jobs.map((j) => ({ ...j, run_attempt: 2 })),
  ]) {
    records.set(path, list('jobs', bad));
    assert.throws(() => checkLanding(api, patch, parent), /successful full/);
  }
  records.set(main + parent, list('workflow_runs', [{ ...daily, id: 81, head_sha: parent }]));
  const small = jobs.slice(0, 3).concat({ ...jobs[3]!, name: 'windows-test (part 1 of 1)' });
  records.set(
    'actions/runs/81/attempts/1/jobs',
    list(
      'jobs',
      small.map((j) => ({ ...j, run_id: 81 })),
    ),
  );
  assert.equal(checkLanding(api, patch, parent).event, 'workflow_dispatch');
});

test('a release needs the full Windows matrix on the commit being released', () => {
  const { api, records } = examples();
  checkLanding(api, cut);
  const path = 'actions/runs/80/attempts/1/jobs';
  const { jobs } = api(path) as { jobs: Record<string, unknown>[] };
  for (const bad of [
    jobs.slice(0, -1),
    jobs.slice(0, 2),
    jobs.filter((job) => job.name !== 'windows-proof'),
    [...jobs.slice(0, -1), jobs[3]],
    jobs.map((job) => ({ ...job, run_attempt: 2 })),
    jobs.map((job) => ({ ...job, run_id: 81 })),
    jobs.map((job) => ({ ...job, head_sha: 'f'.repeat(40) })),
    jobs.map((job) => ({ ...job, conclusion: 'skipped' })),
  ]) {
    records.set(path, list('jobs', bad));
    assert.throws(() => checkLanding(api, cut), /missing/);
  }
  records.set(path, list('jobs', jobs));
  const endpoint = 'actions/workflows/ci.yml/runs?branch=main&head_sha=' + sha;
  const [run] = (api(endpoint) as { workflow_runs: Record<string, unknown>[] }).workflow_runs;
  for (const change of [
    { head_sha: 'b'.repeat(40) },
    { event: 'merge_group' },
    { head_branch: 'topic' },
    { conclusion: 'cancelled' },
  ]) {
    records.set(endpoint, list('workflow_runs', [{ ...run, ...change }]));
    assert.throws(() => checkLanding(api, cut), /successful full/);
  }
});
