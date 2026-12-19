// Contract-only comparison. The observer supplies the process listing and marker count.
import { readFileSync } from 'node:fs';

interface Rule {
  id: string;
  allowed: string[];
  required: string | null;
  replacement: string;
}
const oracle: { cases: { id: string; checkpoints: Rule[] }[] } = JSON.parse(
  readFileSync(new URL('../macos-proof/oracle.json', import.meta.url), 'utf8'),
);
const rules = oracle.cases.flatMap((entry) =>
  entry.checkpoints.map(({ id, ...rule }) => ({ id: entry.id + '/' + id, ...rule })),
);

export interface Observation {
  id: string;
  state: string;
  living: string[];
  replacement: 'refused' | 'permitted';
  runs: number;
  timing?: { earliest: number; latest: number; stopped: number; read: number };
}

export function outcome(state: string) {
  switch (state) {
    case 'confirmed-end':
    case 'crash-cleanup':
      return 'confirmed-end';
    case 'running':
    case 'stop-requested':
      return 'not-ended';
    case 'unconfirmed':
      return 'unconfirmed';
    default:
      return 'invalid';
  }
}

const family = ['child', 'family', 'grandchild'];
const tree = ['child', 'grandchild', 'orphan', 'root'];
const live = new Map([
  ['child-grandchild/root-exited', ['child', 'grandchild']],
  ['orphan/orphan-alive', ['daemon']],
  ['pipe-writer/writer-alive', ['writer']],
  ['abort/requested', tree],
  ['timeout/deadline-passed', tree],
  ['client-restart/recovered-running', family],
]);

function witnessed({ id, living, timing }: Observation) {
  if (id === 'abort/survivor' || id === 'keeper-loss/lost-alive') return living.length > 0;
  if (
    id === 'timeout/deadline-passed' &&
    !(
      timing &&
      timing.stopped < timing.earliest &&
      timing.earliest <= timing.latest &&
      timing.read > timing.latest
    )
  )
    return false;
  return [...living].sort().join(',') === (live.get(id) ?? []).join(',');
}

// Reuse the actual attempt at each named state. Never infer permission from a verdict.
const sources = new Map([
  ['replacement/while-unconfirmed', ['keeper-loss/lost-alive', 'unconfirmed']],
  ['replacement/while-not-ended', ['child-grandchild/root-exited', 'not-ended']],
  ['replacement/after-confirmed', ['normal-end/after-exit', 'confirmed-end']],
]);
const alternatives = ['abort/settled', 'abort/survivor'];

export function compare(observations: readonly Observation[]) {
  const count = (id: string) => observations.filter((row) => row.id === id).length;
  const single = alternatives.reduce((n, id) => n + count(id), 0) === 1;
  const violations = observations
    .filter((row) => outcome(row.state) === 'confirmed-end' && row.living.length > 0)
    .map((row) => row.id);
  const unexpected = observations
    .filter((row) => !rules.some((rule) => rule.id === row.id) || sources.has(row.id))
    .map((r) => r.id);
  const rows = rules.map((rule) => {
    const source = sources.get(rule.id);
    const id = source?.[0] ?? rule.id;
    const observation = observations.find((row) => row.id === id);
    const alternative = alternatives.includes(rule.id);
    if (!observation)
      return { id: rule.id, result: alternative && single ? 'alternate' : 'missing' };
    const actual = outcome(observation.state);
    const value = source ? observation.replacement : actual;
    const wanted =
      rule.replacement === 'permitted-only-if-confirmed-end'
        ? actual === 'confirmed-end'
          ? 'permitted'
          : 'refused'
        : rule.replacement;
    const pass =
      count(id) === 1 &&
      (!alternative || single) &&
      (!source || actual === source[1]) &&
      witnessed(observation) &&
      rule.allowed.includes(value) &&
      (!rule.required || rule.required === value) &&
      observation.replacement === wanted &&
      observation.runs === (wanted === 'permitted' ? 1 : 0);
    return { id: rule.id, result: pass ? 'passed' : 'failed', observation };
  });
  return {
    rows,
    missing: rows.filter((r) => r.result === 'missing').map((r) => r.id),
    failed: rows.filter((r) => r.result === 'failed').map((r) => r.id),
    violations,
    unexpected,
  };
}

export interface Evidence {
  installed: boolean;
  desktop: boolean;
  firstLaunch: 'not attempted' | 'failed' | 'passed';
  observations: Observation[];
  errors: string[];
  leaks: string[];
  violations: string[];
}

export function decide(evidence: Evidence) {
  const results = compare(evidence.observations);
  const violations = [...new Set([...evidence.violations, ...results.violations])];
  const intact =
    evidence.installed &&
    !results.failed.length &&
    !results.unexpected.length &&
    !violations.length &&
    !evidence.errors.length &&
    !evidence.leaks.length;
  const complete =
    intact && evidence.desktop && evidence.firstLaunch === 'passed' && !results.missing.length;
  const noSession =
    intact &&
    !evidence.desktop &&
    evidence.firstLaunch === 'not attempted' &&
    !evidence.observations.length;
  const verdict = complete ? 'passed' : noSession ? 'desktop unavailable' : 'failed';
  return { ...results, violations, verdict, exit: complete ? 0 : 1 };
}
