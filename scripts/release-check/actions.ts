import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { patchAfter } from '../../packages/verify/src/version-diff.ts';
import { checkWindows, fullRun, jobsPath } from '../ci/full-ci.ts';
import { archiveLimit } from './artifact.ts';
import {
  checkUpload,
  failedSuite,
  interrupted,
  replacement,
  sameExecution,
  setupInterruption,
  type Step,
} from './recovery.ts';

export interface Cut {
  readonly pr: number;
  readonly sha: string;
  readonly candidate: string;
  readonly final: string;
  readonly candidateRun?: number;
  readonly finalRun?: number;
}
export type Get = (path: string) => unknown;
const repository = 'temrax/temrax';
const environment = 'npm-release';

function request(endpoint: string) {
  return execFileSync('gh', ['api', '-X', 'GET', endpoint], {
    maxBuffer: archiveLimit,
    timeout: 90_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
export const get: Get = (path) => {
  const text = request(path === 'user' ? path : 'repos/' + repository + '/' + path).toString(
    'utf8',
  );
  return path.endsWith('/logs') ? text : JSON.parse(text);
};
export function download(id: number) {
  return request('repos/' + repository + '/actions/artifacts/' + positive(id) + '/zip');
}

function positive(id: number) {
  assert(Number.isSafeInteger(id) && id > 0, 'missing or invalid GitHub id');
  return id;
}
function one<T>(values: readonly T[], what: string): T {
  assert(Array.isArray(values) && values.length === 1, 'expected exactly one ' + what);
  return values[0]!;
}

export function pages<T>(read: Get, path: string, key: string): T[] {
  const rows: T[] = [];
  let count: number | undefined;
  for (let page = 1; ; page++) {
    const result = read(path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page) as {
      total_count: number;
    } & Record<string, unknown>;
    count ??= result.total_count;
    const part = result[key];
    assert(
      Number.isSafeInteger(count) &&
        count === result.total_count &&
        Array.isArray(part) &&
        part.length === Math.min(count - rows.length, 100),
      'incomplete page of ' + key,
    );
    rows.push(...part);
    if (rows.length === count) return rows;
  }
}

interface Actor {
  type: string;
  reviewer: { id: number };
}
interface Rule {
  type: string;
  reviewers: Actor[];
  prevent_self_review: boolean;
}
interface Protection {
  id: number;
  name: string;
  can_admins_bypass: boolean;
  protection_rules: Rule[];
  deployment_branch_policy: { custom_branch_policies: boolean; protected_branches: boolean };
}
interface TagRule {
  enforcement: string;
  target: string;
  bypass_actors: unknown[];
  conditions: { ref_name: { include: string[]; exclude: string[] } };
  rules: { type: string }[];
}
export function protections(read: Get) {
  const owner = positive((read('user') as { id: number }).id);
  const path = 'environments/' + environment;
  const env = read(path) as Protection;
  assert(
    env.name === environment &&
      env.can_admins_bypass === false &&
      env.deployment_branch_policy.custom_branch_policies === true &&
      env.deployment_branch_policy.protected_branches === false,
    'unsafe deployment policy',
  );
  const reviewers = one(
    env.protection_rules.filter((r) => r.type === 'required_reviewers'),
    'review rule',
  );
  const actor = one(reviewers.reviewers, 'reviewer');
  assert(
    actor.type === 'User' && actor.reviewer.id === owner && reviewers.prevent_self_review === false,
    'unexpected deployment reviewer',
  );
  const policy = one(
    pages<{ type: string; name: string }>(
      read,
      path + '/deployment-branch-policies',
      'branch_policies',
    ),
    'deployment policy',
  );
  assert(
    policy.type === 'tag' && policy.name === 'v*',
    'deployment must be restricted to version tags',
  );
  const rules = read('rulesets?per_page=100') as {
    id: number;
    target: string;
    enforcement: string;
  }[];
  assert(
    rules
      .filter((r) => r.target === 'tag' && r.enforcement === 'active')
      .some((r) => {
        const rule = read('rulesets/' + positive(r.id)) as TagRule;
        const refs = rule.conditions.ref_name;
        return (
          rule.target === 'tag' &&
          rule.enforcement === 'active' &&
          refs.include.includes('refs/tags/v*') &&
          refs.exclude.length === 0 &&
          rule.bypass_actors.length === 0 &&
          ['update', 'deletion'].every((t) => rule.rules.some((v) => v.type === t))
        );
      }),
    'missing immutable tag protection',
  );
  return { owner, environmentId: positive(env.id) };
}

interface Check {
  name: string;
  head_sha: string;
  status: string;
  conclusion: string;
  app: { slug: string };
}
interface Run {
  id: number;
  workflow_id: number;
  path: string;
  repository: { id: number; full_name: string };
  head_repository: { id: number };
  event: string;
  head_sha: string;
  head_branch: string;
  status: string;
  conclusion: string | null;
  run_attempt: number;
  html_url: string;
}
const green = (item: { status: string; conclusion: string | null }) =>
  item.status === 'completed' && item.conclusion === 'success';

function windowsRun(read: Get, sha: string, group = false) {
  const filter = group ? 'event=merge_group' : 'branch=main';
  const run = fullRun(
    read('actions/workflows/ci.yml/runs?' + filter + '&head_sha=' + sha + '&per_page=100'),
    sha,
    group,
  );
  checkWindows(run, read(jobsPath(run)));
  return { commit: sha, run: run.id, attempt: run.run_attempt, event: run.event };
}

export function checkLanding(read: Get, cut: Cut, parent?: string) {
  const pr = read('pulls/' + cut.pr) as {
    number: number;
    merged: boolean;
    merge_commit_sha: string;
    base: { ref: string; repo: { full_name: string } };
    head: { sha: string };
  };
  assert(
    pr.merged === true &&
      pr.number === cut.pr &&
      pr.base.repo.full_name === repository &&
      pr.base.ref === 'main' &&
      pr.merge_commit_sha === cut.sha &&
      /^[a-f0-9]{40}$/.test(pr.head.sha),
    'expected the merged release or repair PR on main',
  );
  const checks = pages<Check>(read, 'commits/' + pr.head.sha + '/check-runs', 'check_runs');
  for (const name of ['ci-gate', 'queue-gate']) {
    const check = one(
      checks.filter((c) => c.name === name && c.app.slug === 'github-actions'),
      name,
    );
    assert(check.head_sha === pr.head.sha && green(check), 'failed ' + name);
  }
  const audit = one(
    pages<Run>(
      read,
      'actions/workflows/main-audit.yml/runs?event=push&head_sha=' + cut.sha,
      'workflow_runs',
    ),
    'main audit',
  );
  assert(
    audit.repository.full_name === repository &&
      audit.path === '.github/workflows/main-audit.yml' &&
      audit.event === 'push' &&
      audit.head_branch === 'main' &&
      audit.head_sha === cut.sha &&
      green(audit),
    'main audit missing or failed',
  );
  if (parent) {
    for (const group of [true, false]) {
      try {
        return windowsRun(read, parent, group);
      } catch {
        // A missing or incomplete parent proof grants nothing. Try the next source.
      }
    }
  }
  return windowsRun(read, cut.sha);
}

interface Workflow {
  id: number;
  path: string;
  state: string;
}
export interface Job extends Pick<
  Run,
  'run_attempt' | 'head_sha' | 'head_branch' | 'status' | 'conclusion'
> {
  id: number;
  name: string;
  run_id: number;
  started_at?: string;
  completed_at: string;
  steps?: Step[];
}
export interface Artifact {
  id: number;
  name: string;
  digest: string;
  size_in_bytes: number;
  expired: boolean;
  expires_at: string;
  workflow_run: {
    id: number;
    head_sha: string;
    head_branch: string;
    repository_id: number;
    head_repository_id: number;
  };
}
type Stage = 'candidate' | 'waiting' | 'published';
// The packed suite runs in four parts on each Node line, as both release workflows name them.
const suiteNames = ['24.12', '26'].flatMap((line) =>
  [1, 2, 3, 4].map((part) => `suite (${line}, part ${part} of 4)`),
);
const proofNames = ['build', ...suiteNames, 'windows-install (24.12)', 'windows-install (26)'];

function jobSet(jobs: readonly Job[], run: Run, stage: Stage) {
  const extra = stage === 'candidate' ? 'scope' : 'registry';
  const expected = stage === 'candidate' ? proofNames : [...proofNames, 'publish'];
  const extraJobs = jobs.filter((j) => j.name === extra);
  assert(
    extraJobs.length <= 1 &&
      jobs.length === expected.length + extraJobs.length &&
      new Set(jobs.map((j) => positive(j.id))).size === jobs.length,
    'unexpected job set',
  );
  for (const job of jobs) {
    assert(
      job.head_sha === run.head_sha &&
        job.head_branch === run.head_branch &&
        job.run_id === run.id &&
        job.run_attempt === run.run_attempt,
      'wrong job identity',
    );
  }
  const optional = extraJobs[0];
  if (optional) {
    if (stage === 'candidate')
      assert(
        optional.status === 'completed' && optional.conclusion === 'skipped',
        'unexpected scope execution',
      );
    else if (stage === 'waiting')
      assert(
        optional.conclusion === 'skipped' || optional.conclusion === null,
        'early registry job',
      );
  }
  for (const name of expected)
    one(
      jobs.filter((j) => j.name === name),
      name,
    );
  return (name: string) => jobs.find((job) => job.name === name)!;
}

export function checkJobs(jobs: readonly Job[], run: Run, stage: Stage) {
  const job = jobSet(jobs, run, stage);
  for (const name of proofNames) assert(green(job(name)), 'missing proof: ' + name);
  if (stage === 'candidate') return;
  if (stage === 'waiting')
    assert(
      !jobs.some((j) => j.name === 'registry' && j.conclusion !== null),
      'registry is not pending',
    );
  const publish = job('publish');
  if (stage === 'waiting') {
    assert(
      ['waiting', 'queued', 'pending'].includes(publish.status) && publish.conclusion === null,
      'publish is not waiting',
    );
  } else
    assert(
      publish.status === 'completed' &&
        ['success', 'failure', 'cancelled', 'timed_out'].includes(publish.conclusion ?? ''),
      'publish did not finish',
    );
  return publish;
}

function checkIdentity(run: Run, workflow: Workflow, cut: Cut, stage: Stage, attempt: number) {
  const candidate = stage === 'candidate';
  const id = candidate ? cut.candidateRun : cut.finalRun;
  assert(
    run.id === id &&
      run.repository.full_name === repository &&
      run.head_repository.id === positive(run.repository.id) &&
      run.workflow_id === workflow.id &&
      run.path === workflow.path &&
      run.event === 'push' &&
      (attempt === 1 || attempt === 2) &&
      run.run_attempt === attempt &&
      run.head_branch === (candidate ? cut.candidate : cut.final) &&
      run.head_sha === cut.sha &&
      run.html_url === 'https://github.com/' + repository + '/actions/runs/' + id,
    'wrong run or attempt',
  );
}

function checkRun(run: Run, workflow: Workflow, cut: Cut, stage: Stage, attempt: number) {
  checkIdentity(run, workflow, cut, stage, attempt);
  assert(
    stage === 'waiting'
      ? run.status === 'waiting' && run.conclusion === null
      : stage === 'published'
        ? run.status === 'completed' && run.conclusion !== null
        : green(run),
    'unexpected ' + stage + ' run state',
  );
}

// Use only the original push and its first-attempt evidence. This also
// checks eligibility before the operator requests a job-specific rerun.
export function stoppedProof(
  read: Get,
  cut: Cut,
  stage: Stage,
  workflow: Workflow,
  artifact: Artifact,
) {
  const id = positive((stage === 'candidate' ? cut.candidateRun : cut.finalRun)!);
  const path = 'actions/runs/' + id + '/attempts/1';
  const first = read(path) as Run;
  checkIdentity(first, workflow, cut, stage, 1);
  assert(
    first.status === 'completed' && interrupted(first.conclusion),
    'first attempt was not interrupted',
  );
  const jobs = pages<Job>(read, path + '/jobs', 'jobs');
  const job = jobSet(jobs, first, stage);
  if (stage !== 'candidate') assert(skipped(job('publish')), 'first deployment not skipped');
  const lost = one(
    proofNames.map(job).filter((j) => !green(j)),
    'interrupted proof',
  );
  assert(lost.name !== 'build', 'build cannot repeat');
  if (cut.candidate) setupInterruption(lost);
  else {
    const registry = jobs.find((item) => item.name === 'registry');
    assert(first.conclusion === 'failure', 'expected a failed first attempt');
    assert(!registry || skipped(registry), 'first registry job not skipped');
    failedSuite(lost);
  }
  checkUpload(read('actions/jobs/' + job('build').id + '/logs'), artifact);
  return { job, lost };
}

function skipped(job: Job) {
  return job.status === 'completed' && job.conclusion === 'skipped' && job.steps?.length === 0;
}

function runJobs(read: Get, cut: Cut, stage: Stage) {
  const file = stage === 'candidate' ? 'release-candidate.yml' : 'release.yml';
  const path = 'actions/workflows/' + file;
  const workflow = read(path) as Workflow;
  assert(
    workflow.path === '.github/workflows/' + file &&
      workflow.state === 'active' &&
      positive(workflow.id),
    'unexpected workflow',
  );
  const ref = stage === 'candidate' ? cut.candidate : cut.final;
  const run = one(
    pages<Run>(read, path + '/runs?event=push&branch=' + ref, 'workflow_runs'),
    'tag push',
  );
  checkRun(run, workflow, cut, stage, run.run_attempt);
  const base = 'actions/runs/' + positive(run.id);
  const attempt = base + '/attempts/' + run.run_attempt;
  const detail = read(attempt) as Run;
  checkRun(detail, workflow, cut, stage, run.run_attempt);
  assert(detail.conclusion === run.conclusion, 'inconsistent attempt');
  const jobs = pages<Job>(read, attempt + '/jobs', 'jobs');
  const publish = checkJobs(jobs, run, stage);
  if (publish && stage === 'published')
    assert(!green(run) || green(publish), 'run and publication disagree');
  return { run, base, workflow, jobs, publish };
}

// The job reports what npm added. No second archive read, installation or registry polling.
export function deploymentResult(read: Get, cut: Cut, stage: 'waiting' | 'published', now: number) {
  // A direct retry reuses the original build. Its receipt binds the ZIP, and both
  // suite executions must have checked the manifest against that build's output.
  if (cut.candidate) proof(read, cut, 'candidate', now);
  const result = runJobs(read, cut, stage);
  const { run, jobs, publish } = result;
  const recovered =
    cut.candidate || run.run_attempt === 2
      ? artifactProof(read, cut, stage, now, result).recovered
      : undefined;
  if (stage === 'published') {
    const registry = one(
      jobs.filter((job) => job.name === 'registry'),
      'registry result',
    );
    assert(
      green(run) && publish && green(publish) && green(registry),
      'publication or registry incomplete',
    );
  }
  return {
    run: run.html_url,
    completed: publish?.completed_at,
    attempt: run.run_attempt,
    ...(recovered ? { recovered } : {}),
  };
}

export function proof(read: Get, cut: Cut, stage: Stage, now: number) {
  return artifactProof(read, cut, stage, now, runJobs(read, cut, stage));
}

function artifactProof(
  read: Get,
  cut: Cut,
  stage: Stage,
  now: number,
  { run, base, workflow, jobs, publish }: ReturnType<typeof runJobs>,
) {
  const artifact = one(pages<Artifact>(read, base + '/artifacts', 'artifacts'), 'release artifact');
  const source = artifact.workflow_run;
  assert(
    artifact.name === 'release' &&
      positive(artifact.id) &&
      artifact.expired === false &&
      Date.parse(artifact.expires_at) > now &&
      positive(artifact.size_in_bytes) <= archiveLimit &&
      source.id === run.id &&
      source.head_sha === cut.sha &&
      source.head_branch === run.head_branch &&
      source.repository_id === run.repository.id &&
      source.head_repository_id === run.repository.id,
    'wrong or expired release artifact',
  );
  if (run.run_attempt === 2) {
    const { job, lost } = stoppedProof(read, cut, stage, workflow, artifact);
    for (const current of jobs) {
      if (current.name === lost.name) replacement(lost, current);
      else if (!['publish', 'scope', 'registry'].includes(current.name))
        sameExecution(job(current.name), current);
    }
    return { run, artifact, jobs, publish, recovered: lost.name };
  }
  return { run, artifact, jobs, publish };
}

export function checkDeployment(
  read: Get,
  cut: Cut,
  stage: 'waiting' | 'published',
  access: ReturnType<typeof protections>,
) {
  const path = 'actions/runs/' + positive(cut.finalRun!);
  const same = (env: { id: number; name: string }) =>
    env.id === access.environmentId && env.name === environment;
  const pending = read(path + '/pending_deployments') as {
    environment: { id: number; name: string };
    reviewers: Actor[];
  }[];
  if (stage === 'waiting') {
    const job = one(pending, 'pending deployment');
    const reviewer = one(job.reviewers, 'pending reviewer');
    assert(
      same(job.environment) && reviewer.type === 'User' && reviewer.reviewer.id === access.owner,
      'wrong pending deployment',
    );
    return;
  }
  assert(Array.isArray(pending) && !pending.length, 'deployment still waiting');
  const approval = one(
    read(path + '/approvals') as {
      state: string;
      user: { id: number };
      environments: { id: number; name: string }[];
    }[],
    'deployment review',
  );
  assert(
    approval.state === 'approved' &&
      approval.user.id === access.owner &&
      same(one(approval.environments, 'approved environment')),
    'missing deployment approval',
  );
}

// The short path continues the published line with a later patch or opens the next minor.
function continues(published: string, next: string) {
  const [major, minor] = published.split('.');
  return patchAfter(published, next) || next === [major, BigInt(minor!) + 1n, 0].join('.');
}

// A competing push or another attempt can invalidate a snapshot while we read npm.
export function checkHistory(read: Get, cut: Cut) {
  const pushes = (file: string) =>
    pages<Run>(read, 'actions/workflows/' + file + '.yml/runs?event=push', 'workflow_runs');
  const finals = pushes('release');
  const candidates = pushes('release-candidate');
  let repeats = 0;
  for (const [runs, tag, id] of [
    [finals, cut.final, cut.finalRun],
    [candidates, cut.candidate, cut.candidateRun],
  ] as const) {
    const chosen = runs.filter((r) => r.head_branch === tag);
    if (id === undefined) assert(chosen.length === 0, 'tag already used');
    else {
      const run = one(chosen, 'current push');
      assert(
        run.id === id &&
          (run.run_attempt === 1 || run.run_attempt === 2) &&
          run.head_sha === cut.sha,
        'superseded proof',
      );
      if (run.run_attempt === 2) repeats++;
    }
    assert(!runs.some((r) => r.id !== id && r.status !== 'completed'), 'another release is active');
  }
  assert(repeats <= 1, 'more than one repeated release proof');
  const history = finals.filter((r) => r.id !== cut.finalRun).sort((a, b) => b.id - a.id);
  const last = history.find(green);
  if (!cut.candidate) {
    assert(
      !candidates.some((r) => r.head_branch.startsWith(cut.final + '-rc.')),
      'patch has a candidate',
    );
  }
  // A failed proof spends the version. A job that started publication needs intervention.
  let next = cut.final;
  for (const prior of history) {
    if (prior === last) break;
    const patch = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
    const before = patch.exec(prior.head_branch),
      after = patch.exec(next);
    assert(
      before &&
        after &&
        before[1] === after[1] &&
        before[2] === after[2] &&
        BigInt(before[3]!) < BigInt(after[3]!) &&
        prior.path === '.github/workflows/release.yml' &&
        prior.repository.full_name === repository &&
        prior.event === 'push' &&
        (prior.run_attempt === 1 || prior.run_attempt === 2) &&
        prior.status === 'completed' &&
        ['failure', 'cancelled', 'timed_out'].includes(prior.conclusion ?? ''),
      'unresolved prior release',
    );
    for (let attempt = 1; attempt <= prior.run_attempt; attempt++) {
      const path = 'actions/runs/' + positive(prior.id) + '/attempts/' + attempt + '/jobs';
      const jobs = pages<Job>(read, path, 'jobs');
      const job = jobSet(jobs, { ...prior, run_attempt: attempt }, 'waiting');
      assert(
        skipped(job('publish')) && proofNames.some((n) => !green(job(n))),
        'previous publication may have started',
      );
    }
    next = prior.head_branch;
  }
  assert(
    last &&
      green(last) &&
      last.path === '.github/workflows/release.yml' &&
      last.repository.full_name === repository &&
      /^v\d+\.\d+\.\d+$/.test(last.head_branch),
    'no successful preceding release',
  );
  // Judge the first version after the published one. Only its spent proofs lie in between.
  if (!cut.candidate)
    assert(
      continues(last.head_branch.slice(1), next.slice(1)),
      'expected a pure patch or the next minor on the published line',
    );
  assert(
    !candidates.some(
      (r) =>
        r.id !== cut.candidateRun &&
        r.id > last.id &&
        green(r) &&
        !finals.some((f) => f.head_branch === r.head_branch.split('-rc.')[0]),
    ),
    'another candidate is outstanding',
  );
  return last.head_branch.slice(1);
}
