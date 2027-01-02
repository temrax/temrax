// A protected click covers only the failed or missing audit of this group.
import { listOf, type RepositoryApi } from './base-audit.ts';
import { exactJsonOf, isRecord, parseExactJson } from './json.ts';
import type { QueueRunTarget } from './tool.ts';

const NAME = 'base-audit-repair';
const FILE = 'queue-repair.yml';
const positive = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;

/** P shows this line. G rebuilds it from the pinned decision. */
export function repairRequest(repo: string, target: QueueRunTarget, subject: unknown) {
  const { base, group, runId, attempt } = target;
  if (!isRecord(subject) || subject.base !== base || subject.group !== group) return null;
  const { pullRequest, head } = subject;
  if (!positive(pullRequest) || typeof head !== 'string' || !/^[a-f0-9]{40}$/u.test(head))
    return null;
  if (![repo, runId, attempt].every((s) => /^[1-9][0-9]*$/u.test(s))) return null;
  return `Repair ${repo} B ${base} PR ${pullRequest} H ${head} Q ${group} run ${runId}/${attempt}`;
}

function record(value: unknown) {
  if (!isRecord(value)) throw new Error('missing repair evidence');
  return value;
}

function only(list: unknown) {
  if (!Array.isArray(list) || list.length !== 1) throw new Error('expected one repair record');
  return record(list[0]);
}

/** Both the live protection and the recorded click must name this owner. */
function ownerApproved(policy: unknown, history: unknown, owner: string) {
  const { name, id, protection_rules: rules } = record(policy);
  if (name !== NAME || !positive(id) || !Array.isArray(rules)) return false;
  const rule = only(rules.filter((r) => record(r).type === 'required_reviewers'));
  const user = only(rule.reviewers);
  const reviewer = record(user.reviewer).id;
  if (user.type !== 'User' || !positive(reviewer) || String(reviewer) !== owner) return false;
  const review = only(history);
  const environment = only(review.environments);
  return (
    review.state === 'approved' &&
    record(review.user).id === reviewer &&
    environment.id === id &&
    environment.name === NAME
  );
}

/** Missing or ambiguous evidence leaves the original refusal in place. */
export async function approvedRepair(
  api: RepositoryApi,
  repo: string,
  target: QueueRunTarget,
  owner: string | undefined,
  line: Uint8Array | null,
) {
  const gate = exactJsonOf(line);
  const text = repairRequest(repo, target, gate);
  if (!owner || !text || !isRecord(gate) || !isRecord(gate.run)) return null;
  if (gate.outcome !== 'passed' || gate.exit !== 0 || gate.repository !== target.repository)
    return null;
  const { id, attempt } = gate.run;
  if (!positive(id) || String(id) !== target.runId || attempt !== Number(target.attempt))
    return null;
  const own = (v: unknown) => positive(record(v).id) && String(record(v).id) === repo;
  const get = async (path: string) => {
    const answer = await api(path);
    if (answer.status !== 200) throw new Error('approval unavailable');
    return parseExactJson(answer.text);
  };
  try {
    const path = `/actions/workflows/${FILE}/runs?event=workflow_dispatch&branch=main&head_sha=${target.base}&`;
    const runs = await listOf(api, path, 'workflow_runs');
    const run = only(runs.filter((r) => r.display_title === text));
    if (
      !positive(run.id) ||
      run.event !== 'workflow_dispatch' ||
      run.path !== '.github/workflows/' + FILE
    )
      return null;
    if (
      run.head_branch !== 'main' ||
      run.head_sha !== target.base ||
      !own(run.repository) ||
      !own(run.head_repository)
    )
      return null;
    if (run.run_attempt !== 1 || run.status !== 'completed' || run.conclusion !== 'success')
      return null;
    const history = await get(`/actions/runs/${run.id}/approvals`);
    if (!ownerApproved(await get('/environments/' + NAME), history, owner)) return null;
    const pr = record(await get('/pulls/' + gate.pullRequest));
    if (pr.state !== 'open' || pr.number !== gate.pullRequest) return null;
    const head = record(pr.head),
      base = record(pr.base);
    if (!own(head.repo) || !own(base.repo) || base.ref !== 'main' || head.sha !== gate.head)
      return null;
    return text + ' (approval run ' + run.id + ')';
  } catch {
    return null;
  }
}
