// Invented runs, registry replies and ZIPs. No GitHub, registry, checkout or
// installed package is needed to exercise a refusal and its passing twin.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { writeZip } from '../../packages/ci-github-actions/test/support/zip.ts';
import { checkRefs, observe, parseCheck, sameBuild } from '../release-check.ts';
import { checkArtifact } from '../release-check/artifact.ts';
import {
  checkDeployment,
  checkHistory,
  checkJobs,
  pages,
  proof,
  protections,
} from '../release-check/actions.ts';
import { checkPins, preflight, reconcile } from '../release-check/registry.ts';
import type { WorkspacePackage } from '../release.ts';

const version = '1.2.3';
const sha = 'a'.repeat(40);
const tag = 'v1.2.3-rc.1';
const args = ['42', sha, tag, '13', '14'];
const cut = parseCheck(['compare', ...args]).cut;
const set: WorkspacePackage[] = [
  { folder: 'router', directory: '', manifest: { name: '@temrax/router', version } },
  {
    folder: 'cli',
    directory: '',
    manifest: { name: 'temrax', version, dependencies: { '@temrax/router': 'workspace:1.2.3' } },
  },
];
const sha512 = (bytes: Uint8Array) =>
  'sha512-' + createHash('sha512').update(bytes).digest('base64');
const digest = (bytes: Uint8Array) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const tarballs = ['temrax-router-1.2.3.tgz', 'temrax-1.2.3.tgz'];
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
  const branch = candidate ? tag : 'v1.2.3';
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
    'suite (26)',
    'suite (24.12)',
    'windows-install (24.12)',
    'windows-install (26)',
  ];
  if (!candidate) names.push('publish');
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
    { head_branch: 'v1.2.3-rc.2' },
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
  assert.throws(() => checkJobs(final.jobs.slice(0, -1), final.run, 'waiting'));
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
  const pair = rc + '\n' + sha + '\trefs/tags/v1.2.3';
  const before = parseCheck(['inspect', ...args.slice(0, 3)]).cut;
  assert.equal(checkRefs(before, main), sha);
  assert.throws(() => checkRefs(before, rc));
  assert.equal(checkRefs(cut, pair), sha);
  assert.throws(() => checkRefs(cut, rc));
  assert.throws(() =>
    checkRefs(
      cut,
      pair.replace(sha + '\trefs/tags/v1.2.3-rc.1', 'b'.repeat(40) + '\trefs/tags/v1.2.3-rc.1'),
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
      attestations: { provenance: { predicateType: 'https://slsa.dev/provenance/v1' } },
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
  if (url.endsWith('.tgz')) return new Response(entries[i]!.bytes);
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
    installation: (): never => assert.fail(),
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
  const rows = await reconcile(set, artifact.packages, Infinity, read, async (ms) =>
    delays.push(ms),
  );
  assert.equal(attempts, 4);
  assert.equal(delays.length, 3);
  assert(delays[2]! >= 49_000);
  assert(rows.every((row) => !row.issue && row.downloaded === row.expected));
});

test('reconcile every package after a partial publication, wrong download or redirect', async () => {
  for (const bad of [
    new Response('wrong'),
    new Response(null, { status: 302 }),
    new Response(null, { status: 404 }),
  ]) {
    const rows = await reconcile(set, artifact.packages, 0, async (url) =>
      url.endsWith('.tgz') && indexOf(url) === 0 ? bad : npm(url),
    );
    assert(rows[0]!.issue);
    assert.equal(rows[1]!.downloaded, rows[1]!.expected);
  }
});

test('inspection binds the unused pair, then the proven candidate before the final tag', async () => {
  const { api, records, rc } = examples();
  const reads = {
    api,
    archive: () => zip,
    npm: async (url: string) => Response.json(npmRecord(indexOf(url), false)),
    refs: () => {},
    now,
    installation: (): never => assert.fail(),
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

test('observation needs the exact approval, installation and completed publication', async () => {
  const { api, records, final } = examples();
  Object.assign(final.run, success);
  const publish = final.jobs.at(-1)!;
  Object.assign(publish, success);
  records.set('actions/runs/14/pending_deployments', []);
  records.set('actions/runs/14/approvals', [
    { environments: [env], state: 'approved', user: { id: 7 } },
  ]);
  let installs = 0;
  const reads = {
    api,
    archive: () => zip,
    npm,
    refs: () => {},
    now,
    installation: () => {
      installs++;
      return 'installed';
    },
  };
  const verify = () => observe(parseCheck(['verify', ...args]), { set, notes: '' }, reads);
  assert.equal((await verify()).status, 'VERIFIED');
  assert.equal(installs, 1);
  await assert.rejects(
    observe(parseCheck(['compare', ...args]), { set, notes: '' }, reads),
    /waiting run state/,
  );
  reads.installation = () => assert.fail('install refused');
  assert.equal((await verify()).status, 'INCOMPLETE');
  publish.conclusion = 'failure';
  final.run.conclusion = 'failure';
  const result = await verify();
  assert.equal(result.status, 'INCOMPLETE');
  assert('rows' in result && result.rows.length === 2);
  assert.equal(result.installation, 'not attempted');
  records.set('actions/runs/14/approvals', []);
  await assert.rejects(verify(), /deployment review/);
});
