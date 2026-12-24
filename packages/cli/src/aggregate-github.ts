// GitHub implementation of the narrow aggregate VCS contract. Only this adapter
// sees platform responses. The protected workflow supplies gh to the trusted CLI.
import type { MarkerStore } from '@temrax/core/evidence';
import { isVcsAccount, type AggregateJob, type AggregateVcs } from '@temrax/core/vcs';
import { readCanonicalRecord } from '@temrax/verify';
import type { GitHubRunner } from '@temrax/vcs-github';

const markerBranch = 'temrax-aggregate-marker';
const markerRef = 'refs/heads/' + markerBranch;
const limit = 2 * 1024 * 1024;
const objectId = /^[0-9a-f]{40}$/u;
const positive = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) > 0;
const invalid = () => new Error('Unusable aggregate platform response');
type Row = Record<string, unknown>;
function row(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  return value as Row;
}
function rows(value: unknown): Row[] {
  if (!Array.isArray(value)) throw invalid();
  return value.map(row);
}
function oid(value: unknown): string {
  if (typeof value !== 'string' || !objectId.test(value)) throw invalid();
  return value;
}

function platform(runner: GitHubRunner, repository: string, host: string) {
  return async (path: string, body?: Row): Promise<unknown> => {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u.test(repository))
      throw invalid();
    const endpoint = path === 'graphql' ? path : 'repos/' + repository + '/' + path;
    const args = ['api', '--hostname', host, endpoint];
    if (body) args.push('--input', '-');
    const answer = await runner.run(args, body ? Buffer.from(JSON.stringify(body)) : null, limit);
    if (answer.exit !== 0 || answer.stdout.length > limit) throw invalid();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(answer.stdout));
  };
}
type Api = ReturnType<typeof platform>;

/** A single dedicated App may create and advance this branch. Missing visibility fails closed. */
async function requireWriter(api: Api) {
  const rules = rows(await api('rules/branches/' + markerBranch));
  const id = rules.find((rule) => rule.type === 'update')?.ruleset_id;
  if (
    !positive(id) ||
    !['creation', 'update', 'deletion', 'non_fast_forward'].every((type) =>
      rules.some((rule) => rule.type === type && rule.ruleset_id === id),
    )
  )
    throw invalid();
  const policy = row(await api('rulesets/' + id));
  const actors = rows(policy.bypass_actors);
  const actor = actors[0];
  if (
    policy.id !== id ||
    policy.enforcement !== 'active' ||
    policy.target !== 'branch' ||
    policy.name !== 'temrax-aggregate-writer' ||
    actors.length !== 1 ||
    actor?.actor_type !== 'Integration' ||
    !positive(actor.actor_id) ||
    actor.bypass_mode !== 'always'
  )
    throw invalid();
}

const update = `mutation($input:CreateCommitOnBranchInput!) {
  createCommitOnBranch(input:$input) { commit { oid } }
}`;

/** The snapshot includes the ref tip. Re-reading identical bytes cannot replace that token. */
function githubMarkers(api: Api, repository: string): MarkerStore {
  let snapshot: { tip: string | null; text: string | null } | undefined;
  async function tip() {
    const refs = rows(await api('git/matching-refs/heads/' + markerBranch));
    if (!refs.length) return null;
    const ref = refs[0]!;
    if (refs.length !== 1 || ref.ref !== markerRef || row(ref.object).type !== 'commit')
      throw invalid();
    return oid(row(ref.object).sha);
  }
  function check(text: string) {
    const record = readCanonicalRecord(text, 'marker');
    if (record.schemaVersion !== 2 || record.repository !== repository) throw invalid();
  }
  async function create(text: string) {
    const tree = row(
      await api('git/trees', {
        tree: [{ path: 'marker', mode: '100644', type: 'blob', content: text }],
      }),
    );
    const commit = row(
      await api('git/commits', {
        message: 'Start aggregate verification',
        tree: oid(tree.sha),
        parents: [],
      }),
    );
    const sha = oid(commit.sha);
    const ref = row(await api('git/refs', { ref: markerRef, sha }));
    if (ref.ref !== markerRef || row(ref.object).sha !== sha) throw invalid();
    return sha;
  }
  async function append(expectedHeadOid: string, text: string) {
    const input = {
      branch: { repositoryNameWithOwner: repository, branchName: markerBranch },
      expectedHeadOid,
      message: { headline: 'Update aggregate marker' },
      fileChanges: {
        additions: [{ path: 'marker', contents: Buffer.from(text).toString('base64') }],
      },
    };
    const reply = row(await api('graphql', { query: update, variables: { input } }));
    if (reply.errors) throw invalid();
    return oid(row(row(row(reply.data).createCommitOnBranch).commit).oid);
  }
  return {
    kind: 'github',
    async read() {
      await requireWriter(api);
      const current = await tip();
      let text = null;
      if (current) {
        const entry = row(await api('contents/marker?ref=' + current));
        if (
          entry.type !== 'file' ||
          entry.path !== 'marker' ||
          entry.encoding !== 'base64' ||
          typeof entry.content !== 'string'
        )
          throw invalid();
        const bytes = Buffer.from(entry.content, 'base64');
        if (
          bytes.toString('base64') !== entry.content.replace(/\n/gu, '') ||
          entry.size !== bytes.length
        )
          throw invalid();
        text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        check(text);
      }
      snapshot = { tip: current, text };
      return text;
    },
    async compareAndSet(expected, next) {
      if (!snapshot || expected !== snapshot.text) return false;
      const old = snapshot.tip;
      snapshot = undefined;
      check(next);
      try {
        const moved = old === null ? await create(next) : await append(old, next);
        snapshot = { tip: moved, text: next };
        return true;
      } catch (error) {
        // A failure, including a lost success response, never authorizes execution.
        if ((await tip()) !== old) return false;
        throw error;
      }
    },
  };
}

export function githubAggregate(
  runner: GitHubRunner,
  environment: Readonly<Record<string, string | undefined>>,
  host = 'github.com',
): AggregateVcs {
  const repository = environment.GITHUB_REPOSITORY ?? '';
  const target = environment.GITHUB_REF ?? '';
  const branch = target.slice('refs/heads/'.length);
  const api = platform(runner, repository, host);
  function matches(run: Row, file: string, head: string) {
    return (
      run.path === '.github/workflows/' + file &&
      run.head_sha === head &&
      run.head_branch === branch &&
      row(run.repository).full_name === repository &&
      row(run.head_repository).full_name === repository
    );
  }
  async function jobs(id: number, attempt: number) {
    const reply = row(
      await api('actions/runs/' + id + '/attempts/' + attempt + '/jobs?per_page=100'),
    );
    return rows(reply.jobs).filter(
      (job) => job.run_id === id && job.run_attempt === attempt && positive(job.id),
    );
  }
  return {
    markers: githubMarkers(api, repository),
    async currentJob(): Promise<AggregateJob | null> {
      const id = Number(environment.GITHUB_RUN_ID);
      const attempt = Number(environment.GITHUB_RUN_ATTEMPT);
      if (
        environment.GITHUB_ACTIONS !== 'true' ||
        !positive(id) ||
        !positive(attempt) ||
        !/^refs\/heads\/[A-Za-z0-9_-][A-Za-z0-9._/-]{0,239}$/u.test(target) ||
        branch === markerBranch ||
        environment.GITHUB_JOB !== 'aggregate'
      )
        return null;
      const candidate = oid(environment.GITHUB_SHA);
      const run = row(await api('actions/runs/' + id));
      if (
        !matches(run, 'aggregate.yml', candidate) ||
        run.id !== id ||
        run.run_attempt !== attempt ||
        run.status !== 'in_progress' ||
        run.event !== 'push'
      )
        return null;
      const active = (await jobs(id, attempt)).filter(
        (job) =>
          job.name === 'aggregate' &&
          job.status === 'in_progress' &&
          job.head_sha === candidate &&
          typeof job.runner_name === 'string' &&
          job.runner_name &&
          job.runner_name === environment.RUNNER_NAME,
      );
      if (active.length !== 1) return null;
      const current = row(await api('branches/' + encodeURIComponent(branch)));
      if (
        current.protected !== true ||
        current.name !== branch ||
        row(current.commit).sha !== candidate
      )
        return null;
      return { repository, target, candidate, job: String(active[0]!.id), attempt };
    },
    async publisher({ commit, parent, digest }) {
      const file = 'publish-aggregate.yml';
      const list = row(
        await api(
          'actions/workflows/' +
            file +
            '/runs?event=workflow_dispatch&status=success&head_sha=' +
            oid(parent),
        ),
      );
      for (const run of rows(list.workflow_runs)) {
        if (
          !matches(run, file, parent) ||
          run.event !== 'workflow_dispatch' ||
          run.conclusion !== 'success' ||
          run.status !== 'completed' ||
          !positive(run.id) ||
          run.run_attempt !== 1
        )
          continue;
        const account = row(run.actor).login;
        if (!isVcsAccount(account) || row(run.triggering_actor).login !== account) continue;
        const receipt = 'published ' + commit + ' ' + digest;
        if (
          (await jobs(run.id, 1)).some(
            (job) =>
              job.name === receipt &&
              job.head_sha === parent &&
              job.status === 'completed' &&
              job.conclusion === 'success',
          )
        )
          return account;
      }
      return null;
    },
  };
}
