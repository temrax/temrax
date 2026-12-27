// Counter-test of the required queue gate: P plans, V runs, G judges.
// The oracle below is written from the trust rules of the three jobs alone (the design note's
// sections on wrapper version 5 and on the trust boundaries of G and V), not from the wrapper's code
// or its own tests. It runs on the real workflow file and on a table of mutated copies, each of which
// breaks exactly one rule, and must name exactly that rule. The run-time part starts the real
// launcher's jobs through `execute` with invented Git, programs and GitHub answers, and checks what
// each process receives and what P hands on, every case with its twin.
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { execute, type Job, type WrapperSources } from '../queue-gate/v5/main.ts';
import { readOnce as readModule } from './support/queue-gate-modules.ts';
import { QUEUE_COMMAND_PATH, type ProcessAnswer } from '../queue-gate/v5/tool.ts';
import { CONFIG_PATH, PIN_PATH } from '../queue-gate/v5/would-run.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const WORKFLOW_PATH = '.github/workflows/queue-gate.yml';
const FORM_LINE = '# prettier-ignore\n';

// ---- Reading the workflow exactly -----------------------------------------------------------------

/**
 * The workflow's JSON after its form line, read exactly: a key given twice refuses, so the oracle
 * never sees another value than the platform's YAML reader might keep.
 */
function readWorkflowText(text: string): unknown {
  if (!text.startsWith(FORM_LINE)) throw new Error('the form line is missing');
  const body = text.slice(FORM_LINE.length);
  let at = 0;
  const fail = (what: string): never => {
    throw new Error(`expected ${what} at offset ${at}`);
  };
  const skipSpace = () => {
    while (at < body.length && ' \t\r\n'.includes(body[at]!)) at++;
  };
  const readString = (): string => {
    const match = /^"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|[u][0-9a-fA-F]{4}))*"/u.exec(
      body.slice(at),
    );
    if (match === null) return fail('a string');
    at += match[0].length;
    return JSON.parse(match[0]) as string;
  };
  const readValue = (): unknown => {
    skipSpace();
    const opening = body[at];
    if (opening === '{') {
      at++;
      const object: Record<string, unknown> = {};
      skipSpace();
      if (body[at] === '}') {
        at++;
        return object;
      }
      for (;;) {
        skipSpace();
        const key = readString();
        if (Object.hasOwn(object, key)) fail(`no second key ${key}`);
        skipSpace();
        if (body[at] !== ':') fail('a colon');
        at++;
        object[key] = readValue();
        skipSpace();
        if (body[at] === ',') {
          at++;
          continue;
        }
        if (body[at] === '}') {
          at++;
          return object;
        }
        fail('a comma or a closing brace');
      }
    }
    if (opening === '[') {
      at++;
      const list: unknown[] = [];
      skipSpace();
      if (body[at] === ']') {
        at++;
        return list;
      }
      for (;;) {
        list.push(readValue());
        skipSpace();
        if (body[at] === ',') {
          at++;
          continue;
        }
        if (body[at] === ']') {
          at++;
          return list;
        }
        fail('a comma or a closing bracket');
      }
    }
    if (opening === '"') return readString();
    const literal =
      /^(?:-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null)/u.exec(
        body.slice(at),
      );
    if (literal === null) return fail('a value');
    at += literal[0].length;
    return JSON.parse(literal[0]) as unknown;
  };
  const value = readValue();
  skipSpace();
  if (at !== body.length) fail('the end of the file');
  return value;
}

const REAL_TEXT = readFileSync(path.join(ROOT, WORKFLOW_PATH), 'utf8');
const REAL = readWorkflowText(REAL_TEXT);

// ---- The oracle ---------------------------------------------------------------------------------

const RULES = [
  // 1. P and V only in the queue. G runs after both, even on a ready pull request.
  'workflow-permissions-empty',
  'exact-job-set',
  'all-pr-triggers',
  'independent-pr-scope',
  'merge-group-only',
  'gate-always-unless-draft',
  'gate-needs-plan-and-verify',
  'verify-needs-plan',
  // 2. P reads contents and actions, G also pull requests, V has no permission; nothing writes.
  'job-permissions',
  // 3. No secret, cache or environment; every action pinned by commit; no persisted credentials.
  'no-secrets',
  'no-cache',
  'no-environment',
  'action-pinned',
  'checkout-no-credentials',
  // 4. The job token only in the launcher steps of P and G (each job starts the launcher once).
  'one-launcher-per-job',
  'token-only-in-plan-and-gate-launchers',
  // 5. V's first step decides; every later step names its answer; V uses no checkout action and
  // fetches S with plain Git; Q is checked out without Git configuration and with attributes that
  // change no byte, written before the checkout.
  'verify-first-step-decides',
  'verify-steps-conditioned',
  'verify-setup-outside-checkout',
  'verify-isolated-python',
  'verify-no-checkout-action',
  'verify-fetches-own-commit-without-token',
  'verify-group-checkout-without-git-configuration',
  'verify-group-checkout-attributes-before-checkout',
  // 6. G takes the digest only from P's job output; V takes P's plan by the name P's output gives.
  'digest-from-plan-output',
  'plan-artifact-from-plan-output',
] as const;
type Rule = (typeof RULES)[number];

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const objectOf = (value: unknown): JsonObject => (isObject(value) ? value : {});
const stepsOf = (job: JsonObject): JsonObject[] =>
  Array.isArray(job.steps) ? job.steps.map(objectOf) : [];
const squeeze = (text: string) => text.trim().replace(/\s+/gu, ' ');

interface Node {
  readonly at: string;
  readonly key: string | null;
  readonly value: unknown;
}

/** Every value of a document with its place, keys included. */
function nodesOf(value: unknown, at = '', key: string | null = null): Node[] {
  const found: Node[] = [{ at, key, value }];
  if (Array.isArray(value))
    value.forEach((item, index) => found.push(...nodesOf(item, `${at}[${index}]`)));
  else if (isObject(value))
    for (const [name, item] of Object.entries(value))
      found.push(...nodesOf(item, at === '' ? name : `${at}.${name}`, name));
  return found;
}

const mentions = (value: unknown, pattern: RegExp) =>
  nodesOf(value).some((node) => typeof node.value === 'string' && pattern.test(node.value));

/**
 * The top-level conjuncts of a condition, or null when it is no single expression of conjuncts: a
 * missing condition, a disjunction anywhere, or text around an expression (which is always true).
 */
function conjunctsOf(condition: unknown): string[] | null {
  if (typeof condition !== 'string') return null;
  let body = condition.trim();
  const wrapped = /^\$\{\{([\s\S]*)\}\}$/u.exec(body);
  if (wrapped !== null) body = wrapped[1]!;
  if (body.includes('${{') || body.includes('}}') || body.includes('||')) return null;
  return body.split('&&').map(squeeze);
}

const needsOf = (job: JsonObject): string[] =>
  typeof job.needs === 'string'
    ? [job.needs]
    : Array.isArray(job.needs)
      ? job.needs.filter((name): name is string => typeof name === 'string')
      : [];

const stringEntriesOf = (value: unknown): Record<string, string> =>
  Object.fromEntries(
    Object.entries(objectOf(value)).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );

const MERGE_GROUP_ONLY = "github.event_name == 'merge_group'";
const LAUNCHER = 'node scripts/queue-gate/v5/main.ts';
const LAUNCHER_OF: Readonly<Record<string, string>> = {
  plan: `${LAUNCHER} plan`,
  verify: `${LAUNCHER} verify`,
  gate: LAUNCHER,
};
const ANY_LAUNCHER = /\bscripts\/queue-gate\/v[0-9]+\/main\.ts\b/u;
const PERMISSIONS: Readonly<Record<string, JsonObject>> = {
  scope: { contents: 'read' },
  plan: { contents: 'read', actions: 'read' },
  verify: {},
  gate: { contents: 'read', actions: 'read', 'pull-requests': 'read' },
};
const PINNED_ACTION = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/u;
const CACHE_ACTION = /^actions\/cache(?:[/@]|$)/iu;
const CACHE_INPUT = /^cache/iu;
const CHECKOUT_ACTION = /^actions\/checkout(?:@|$)/iu;
const JOB_TOKEN = /\bgithub\s*(?:\.\s*token\b|\[\s*'token'\s*\])/iu;
const SECRET = /\bsecrets\s*[.[]/iu;
const PLANNED_OUTPUT = /\bneeds\s*\.\s*plan\s*\.\s*outputs\s*\.\s*planned\b/u;
const VERIFY_OUTPUTS =
  /\bneeds\s*\.\s*verify\s*\.\s*outputs\b|\bneeds\s*\[\s*'verify'\s*\]|\btoJSON\(\s*needs\b/iu;
const GROUP_COMMIT = /\$\{?GITHUB_SHA\b|\bgithub\s*\.\s*sha\b/u;
const GROUP_CHECKOUT_NAME = 'Check out the group commit';
const OWN_COMMIT_FETCH_NAME = "Fetch the workflow's own commit without a token";
/** Unset for every path, so no conversion, re-encoding or filter changes a byte of Q. */
const BYTE_KEEPING_ATTRIBUTES = '* -text !eol -working-tree-encoding -filter -ident';
const CREDENTIAL_WORDS = /token|extraheader|authorization|credential|insteadof|askpass/iu;
const PLAN_MANIFEST_OUTPUT = '${{ needs.plan.outputs.manifest }}';
const PLAN_ARTIFACT_OUTPUT = '${{ needs.plan.outputs.artifact }}';
const DOWNLOAD_ACTION = /^actions\/download-artifact(?:@|$)/iu;

const sameEntries = (actual: JsonObject, expected: JsonObject) =>
  Object.keys(actual).sort().join(',') === Object.keys(expected).sort().join(',') &&
  Object.entries(expected).every(([name, level]) => actual[name] === level);

/** The outputs V's first step sets to `true`, by name. */
const decidedOutputsOf = (step: JsonObject): string[] =>
  typeof step.run === 'string'
    ? [
        ...step.run.matchAll(
          /\becho\s+([A-Za-z_][A-Za-z0-9_-]*)=true\s*>>\s*"?\$\{?GITHUB_OUTPUT\}?"?/gu,
        ),
      ].map((match) => match[1]!)
    : [];

/** Whether the step reads P's `planned` into a variable and tests that variable against `true`. */
function readsPlanned(step: JsonObject): boolean {
  if (typeof step.run !== 'string') return false;
  const run = step.run;
  return Object.entries(stringEntriesOf(step.env))
    .filter(([, value]) => PLANNED_OUTPUT.test(value))
    .some(([name]) =>
      new RegExp(`\\[\\s*"?\\$\\{?${name}\\}?"?\\s*==?\\s*"?true"?\\s*\\]`, 'u').test(run),
    );
}

/**
 * The commands of a step's `run` when every one must succeed before the next starts (joined by
 * `&&` alone), or null when a failure could be passed over (`;`, `||`) or there is no `run`.
 */
function chainedCommandsOf(step: JsonObject): string[] | null {
  if (typeof step.run !== 'string' || /;|\|\|/u.test(step.run)) return null;
  return step.run.split('&&').map((command) => command.trim());
}

/** A step of V that checks the group commit out: by its name, or by Git checking out GITHUB_SHA. */
const checksOutGroupCommit = (step: JsonObject) =>
  (typeof step.name === 'string' && step.name.startsWith(GROUP_CHECKOUT_NAME)) ||
  (typeof step.run === 'string' && /\bcheckout\b/u.test(step.run) && GROUP_COMMIT.test(step.run));

/**
 * Whether the group checkout writes the byte-keeping attributes into the info folder of the
 * repository it creates, before any command that checks a commit out there.
 */
function writesAttributesBeforeCheckout(step: JsonObject): boolean {
  const commands = chainedCommandsOf(step);
  if (commands === null) return false;
  const created = commands
    .map((command) => /^git init(?: --quiet)? "([^"]+)"$/u.exec(command)?.[1])
    .find((folder) => folder !== undefined);
  if (created === undefined) return false;
  const written = commands.findIndex((command) => {
    const write = /^printf '([^']*)' > "([^"]+)"$/u.exec(command);
    return (
      write !== null &&
      write[1]!.replace(/\\n$/u, '') === BYTE_KEEPING_ATTRIBUTES &&
      write[2] === `${created}/.git/info/attributes`
    );
  });
  const checkedOut = commands.findIndex((command) => /\bgit\b.*\bcheckout\b/u.test(command));
  return written >= 0 && checkedOut >= 0 && written < checkedOut;
}

/**
 * Whether V fetches S with plain Git and no token in its one step of that name, before the
 * launcher: a repository in the workspace, `origin` the public repository, the workflow's commit
 * fetched and checked out detached, and nothing that hands Git a credential.
 */
function fetchesOwnCommitWithoutToken(steps: readonly JsonObject[], launcher: number): boolean {
  const named = steps.flatMap((step, index) =>
    step.name === OWN_COMMIT_FETCH_NAME ? [index] : [],
  );
  if (named.length !== 1) return false;
  const step = steps[named[0]!]!;
  const commands = chainedCommandsOf(step);
  if (commands === null || step.uses !== undefined || CREDENTIAL_WORDS.test(String(step.run)))
    return false;
  if (launcher >= 0 && named[0]! > launcher) return false;
  const at = (pattern: RegExp) => commands.findIndex((command) => pattern.test(command));
  const created = at(/^git -C "\$GITHUB_WORKSPACE" init --quiet \.$/u);
  const remote = at(
    /^git -C "\$GITHUB_WORKSPACE" remote add origin "\$GITHUB_SERVER_URL\/\$GITHUB_REPOSITORY"$/u,
  );
  const fetched = at(/^git -C "\$GITHUB_WORKSPACE" fetch\b[^"]* origin "\$GITHUB_WORKFLOW_SHA"$/u);
  const checkedOut = at(/^git -C "\$GITHUB_WORKSPACE" checkout\b[^"]* --detach FETCH_HEAD$/u);
  return created >= 0 && created < remote && remote < fetched && fetched < checkedOut;
}

/** The violated trust rules of a workflow, each as `<rule> at <place>`. */
function trustViolations(workflow: unknown): string[] {
  const found: string[] = [];
  const violate = (rule: Rule, at: string) => found.push(`${rule} at ${at}`);
  const root = objectOf(workflow);
  const jobs = objectOf(root.jobs);
  const jobNames = Object.keys(jobs);
  const job = (name: string) => objectOf(jobs[name]);

  // Rule 1.
  if (!isObject(root.permissions) || Object.keys(root.permissions).length > 0)
    violate('workflow-permissions-empty', 'permissions');
  if (jobNames.slice().sort().join(',') !== 'gate,plan,scope,verify')
    violate('exact-job-set', 'jobs');
  if (
    !isDeepStrictEqual(root.on, {
      pull_request: { types: ['opened', 'synchronize', 'reopened', 'ready_for_review'] },
      merge_group: { types: ['checks_requested'] },
    })
  )
    violate('all-pr-triggers', 'on');
  if (Object.hasOwn(jobs, 'scope') && !validScopeJob(job('scope')))
    violate('independent-pr-scope', 'jobs.scope');
  for (const name of ['plan', 'verify'])
    if (!(conjunctsOf(job(name).if)?.includes(MERGE_GROUP_ONLY) ?? false))
      violate('merge-group-only', `jobs.${name}.if`);
  const gateCondition = job('gate').if;
  if (
    typeof gateCondition !== 'string' ||
    squeeze(gateCondition) !==
      "${{ always() && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}"
  )
    violate('gate-always-unless-draft', 'jobs.gate.if');
  if (needsOf(job('gate')).sort().join(',') !== 'plan,verify')
    violate('gate-needs-plan-and-verify', 'jobs.gate.needs');
  if (!needsOf(job('verify')).includes('plan')) violate('verify-needs-plan', 'jobs.verify.needs');

  // Rule 2.
  for (const name of jobNames) {
    const expected = PERMISSIONS[name];
    const actual = job(name).permissions;
    const holds =
      expected === undefined
        ? actual === undefined ||
          (isObject(actual) &&
            Object.values(actual).every((level) => level === 'read' || level === 'none'))
        : isObject(actual) && sameEntries(actual, expected);
    if (!holds) violate('job-permissions', `jobs.${name}.permissions`);
  }

  // Rule 3.
  for (const node of nodesOf(root)) {
    if (node.key === 'secrets' || (typeof node.value === 'string' && SECRET.test(node.value)))
      violate('no-secrets', node.at);
    if (node.key === 'environment') violate('no-environment', node.at);
    if (node.key === 'uses') {
      if (typeof node.value !== 'string' || !PINNED_ACTION.test(node.value))
        violate('action-pinned', node.at);
      if (typeof node.value === 'string' && CACHE_ACTION.test(node.value))
        violate('no-cache', node.at);
    }
    if (node.key === 'with' && isObject(node.value))
      for (const input of Object.keys(node.value))
        if (CACHE_INPUT.test(input)) violate('no-cache', `${node.at}.${input}`);
  }
  for (const name of jobNames)
    stepsOf(job(name)).forEach((step, index) => {
      if (typeof step.uses !== 'string' || !CHECKOUT_ACTION.test(step.uses)) return;
      const persist = objectOf(step.with)['persist-credentials'];
      if (persist !== false && persist !== 'false')
        violate('checkout-no-credentials', `jobs.${name}.steps[${index}]`);
    });

  // Rule 4.
  const launcherAt: Record<string, number> = {};
  for (const name of ['plan', 'verify', 'gate']) {
    const steps = stepsOf(job(name));
    const starting = steps.flatMap((step, index) =>
      typeof step.run === 'string' && ANY_LAUNCHER.test(step.run) ? [index] : [],
    );
    const only = starting.length === 1 ? starting[0]! : -1;
    launcherAt[name] =
      only >= 0 && squeeze(String(steps[only]!.run)) === LAUNCHER_OF[name] ? only : -1;
    if (launcherAt[name] < 0) violate('one-launcher-per-job', `jobs.${name}`);
  }
  const tokenPlaces = ['plan', 'gate']
    .filter((name) => launcherAt[name]! >= 0)
    .map((name) => `jobs.${name}.steps[${launcherAt[name]}].env.`);
  for (const node of nodesOf(root)) {
    if (typeof node.value !== 'string' || !JOB_TOKEN.test(node.value)) continue;
    const allowed = tokenPlaces.some(
      (place) => node.at.startsWith(place) && !node.at.slice(place.length).includes('.'),
    );
    if (!allowed) violate('token-only-in-plan-and-gate-launchers', node.at);
  }

  // Rule 5.
  const verifySteps = stepsOf(job('verify'));
  const first = verifySteps[0] ?? {};
  const decided = decidedOutputsOf(first);
  const decides =
    typeof first.id === 'string' &&
    first.id !== '' &&
    first.uses === undefined &&
    first.if === undefined &&
    decided.length > 0 &&
    readsPlanned(first);
  if (!decides) violate('verify-first-step-decides', 'jobs.verify.steps[0]');
  const answers = decided.map((output) => `steps.${String(first.id)}.outputs.${output} == 'true'`);
  verifySteps.forEach((step, index) => {
    if (index === 0) return;
    if (!(conjunctsOf(step.if)?.some((part) => answers.includes(part)) ?? false))
      violate('verify-steps-conditioned', `jobs.verify.steps[${index}].if`);
  });
  verifySteps.forEach((step, index) => {
    if (typeof step.uses === 'string' && CHECKOUT_ACTION.test(step.uses))
      violate('verify-no-checkout-action', `jobs.verify.steps[${index}]`);
  });
  if (!fetchesOwnCommitWithoutToken(verifySteps, launcherAt.verify!))
    violate('verify-fetches-own-commit-without-token', 'jobs.verify.steps');
  // Actions run in the workspace, so they must finish before Git populates it.
  // Shell steps can and must work outside both trees until the launcher takes over.
  let checkedOut = false;
  for (let index = 0; index < launcherAt.verify!; index++) {
    const step = verifySteps[index]!;
    const place = `jobs.verify.steps[${index}]`;
    if (typeof step.run !== 'string') {
      if (checkedOut) violate('verify-setup-outside-checkout', place);
      continue;
    }
    if (step['working-directory'] !== '${{ runner.temp }}' || /\b(?:cd|pushd)\s/u.test(step.run))
      violate('verify-setup-outside-checkout', place);
    if (/\bpython[0-9.]*["']?\s+(?!-I\s)/iu.test(step.run) || /\/bin\/pytest\b/u.test(step.run))
      violate('verify-isolated-python', place);
    if (/\bgit\b.*\bcheckout\b/u.test(step.run)) checkedOut = true;
  }
  const groupCheckouts = verifySteps.flatMap((step, index) =>
    checksOutGroupCommit(step) ? [index] : [],
  );
  if (groupCheckouts.length === 0)
    violate('verify-group-checkout-without-git-configuration', 'jobs.verify.steps');
  for (const index of groupCheckouts) {
    const step = verifySteps[index]!;
    const env = {
      ...stringEntriesOf(root.env),
      ...stringEntriesOf(job('verify').env),
      ...stringEntriesOf(step.env),
    };
    if (env.GIT_CONFIG_NOSYSTEM !== '1' || env.GIT_CONFIG_GLOBAL !== '/dev/null')
      violate('verify-group-checkout-without-git-configuration', `jobs.verify.steps[${index}]`);
    if (!writesAttributesBeforeCheckout(step))
      violate('verify-group-checkout-attributes-before-checkout', `jobs.verify.steps[${index}]`);
  }

  // Rule 6.
  const planId = stepsOf(job('plan'))[launcherAt.plan!]?.id;
  const planManifest = objectOf(job('plan').outputs).manifest;
  if (
    typeof planId !== 'string' ||
    typeof planManifest !== 'string' ||
    squeeze(planManifest) !== '${{ steps.' + planId + '.outputs.manifest }}'
  )
    violate('digest-from-plan-output', 'jobs.plan.outputs.manifest');
  const gateLauncher = stepsOf(job('gate'))[launcherAt.gate!];
  const gateInputs = stringEntriesOf(gateLauncher?.env);
  const handed = gateInputs.QUEUE_GATE_PLAN_DIGEST === PLAN_MANIFEST_OUTPUT;
  // Only the slots of the V matrix can come from V. They are distinct from P's digest.
  const rest = structuredClone(job('gate'));
  const inputs = objectOf(stepsOf(rest)[launcherAt.gate!]?.env);
  if (inputs.QUEUE_GATE_PARTS === '${{ toJSON(needs.verify.outputs) }}')
    delete inputs.QUEUE_GATE_PARTS;
  if (!handed || mentions(rest, VERIFY_OUTPUTS)) violate('digest-from-plan-output', 'jobs.gate');
  const planArtifact = objectOf(job('plan').outputs).artifact;
  if (
    typeof planId !== 'string' ||
    typeof planArtifact !== 'string' ||
    squeeze(planArtifact) !== '${{ steps.' + planId + '.outputs.artifact }}'
  )
    violate('plan-artifact-from-plan-output', 'jobs.plan.outputs.artifact');
  const downloads = verifySteps.flatMap((step, index) =>
    typeof step.uses === 'string' && DOWNLOAD_ACTION.test(step.uses) ? [index] : [],
  );
  if (downloads.length === 0) violate('plan-artifact-from-plan-output', 'jobs.verify.steps');
  for (const index of downloads) {
    const name = objectOf(verifySteps[index]!.with).name;
    if (typeof name !== 'string' || squeeze(name) !== PLAN_ARTIFACT_OUTPUT)
      violate('plan-artifact-from-plan-output', `jobs.verify.steps[${index}]`);
  }

  return found;
}

// ---- The oracle on the real file ----------------------------------------------------------------

test('oracle: the required workflow reads exactly and breaks no trust rule', () => {
  assert.deepEqual(trustViolations(REAL), []);
});

test('oracle: a key given twice refuses the reading; its twin, the real text, reads', () => {
  const twice = REAL_TEXT.replace('"permissions": {},', '"permissions": {},\n  "permissions": {},');
  assert.notEqual(twice, REAL_TEXT);
  assert.throws(() => readWorkflowText(twice), /no second key permissions/u);
  assert.throws(() => readWorkflowText(REAL_TEXT.slice(FORM_LINE.length)), /form line/u);
  assert.ok(isObject(readWorkflowText(REAL_TEXT)));
});

// ---- The mutation table -------------------------------------------------------------------------

type Workflow = JsonObject;

const jobIn = (workflow: Workflow, name: string) => objectOf(objectOf(workflow.jobs)[name]);
const stepsIn = (workflow: Workflow, name: string) => jobIn(workflow, name).steps as JsonObject[];
const stepIn = (workflow: Workflow, name: string, chosen: (step: JsonObject) => boolean) => {
  const step = stepsIn(workflow, name).find(chosen);
  if (step === undefined) throw new Error(`no such step in ${name}`);
  return step;
};
const launcherIn = (workflow: Workflow, name: string) =>
  stepIn(workflow, name, (step) => step.run === LAUNCHER_OF[name]);
const usingIn = (workflow: Workflow, name: string, action: string) =>
  stepIn(workflow, name, (step) => typeof step.uses === 'string' && step.uses.startsWith(action));
const groupCheckoutIn = (workflow: Workflow) =>
  stepIn(
    workflow,
    'verify',
    (step) => typeof step.name === 'string' && step.name.startsWith(GROUP_CHECKOUT_NAME),
  );
const ownCommitFetchIn = (workflow: Workflow) =>
  stepIn(workflow, 'verify', (step) => step.name === OWN_COMMIT_FETCH_NAME);
const TOKEN_EXPRESSION = '${{ github.token }}';

/** Replaces the one occurrence of `from` in a step's `run` (split and join: no `$` patterns). */
const rewriteRun = (step: JsonObject, from: string, to: string) => {
  const parts = String(step.run).split(from);
  if (parts.length !== 2) throw new Error(`the run holds ${from} ${parts.length - 1} times`);
  step.run = parts.join(to);
};
/** Rewrites a step's `run` command by command. */
const rewriteCommands = (step: JsonObject, change: (commands: string[]) => string[]) => {
  step.run = change(String(step.run).split(' && ')).join(' && ');
};
const isAttributesWrite = (command: string) => command.startsWith('printf ');

// Only these steps can supply the PR result. Descriptive step names do not affect it.
function validScopeJob(job: JsonObject) {
  const { steps, permissions: _, ...header } = job;
  return (
    isDeepStrictEqual(header, {
      name: 'PR scope',
      if: "${{ github.event_name == 'pull_request' }}",
      'runs-on': 'ubuntu-latest',
      'timeout-minutes': 5,
    }) &&
    Array.isArray(steps) &&
    isDeepStrictEqual(
      stepsOf(job).map(({ name, ...step }) => step),
      [
        {
          uses: 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
          with: {
            ref: '${{ github.workflow_sha }}',
            'fetch-depth': 0,
            'persist-credentials': false,
          },
        },
        { shell: 'bash', run: 'test "$(git rev-parse HEAD)" = "$GITHUB_WORKFLOW_SHA"' },
        {
          shell: 'bash',
          run: 'git fetch --no-tags --quiet origin "$GITHUB_SHA" +refs/heads/main:refs/remotes/origin/main',
        },
        {
          uses: 'actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1',
          with: { 'node-version': '26.13.1' },
        },
        { shell: 'bash', run: 'node scripts/queue-gate/pr.ts' },
      ],
    )
  );
}

interface Mutation {
  readonly name: string;
  readonly rule: Rule;
  /** The start of the place the oracle must name. */
  readonly at: string;
  readonly mutate: (workflow: Workflow) => void;
}

const scopeFailures: [string, (job: JsonObject, steps: JsonObject[]) => void][] = [
  [
    'draft excluded',
    (job) =>
      (job.if = "${{ github.event_name == 'pull_request' && !github.event.pull_request.draft }}"),
  ],
  ['no event condition', (job) => delete job.if],
  ['depends on P', (job) => (job.needs = ['plan'])],
  ['depends on G', (job) => (job.needs = ['gate'])],
  ['default checkout', (_, s) => delete objectOf(s[0]!.with).ref],
  [
    'checks out the head',
    (_, s) => (objectOf(s[0]!.with).ref = '${{ github.event.pull_request.head.sha }}'),
  ],
  ['no source check', (_, s) => s.splice(1, 1)],
  ['checks out the proposal', (_, s) => (s[2]!.run = 'git checkout "$GITHUB_SHA"')],
  ['installs dependencies', (_, s) => s.push({ run: 'pnpm install' })],
  ['uploads a file', (_, s) => s.push({ uses: 'actions/upload-artifact@' + 'a'.repeat(40) })],
  ['allows job failure', (job) => (job['continue-on-error'] = true)],
  ['allows step failure', (_, s) => (s[4]!['continue-on-error'] = true)],
  ['swallows the guard result', (_, s) => (s[4]!.run += ' || true')],
  ['skips draft command', (_, s) => (s[4]!.if = '${{ !github.event.pull_request.draft }}')],
];

const MUTATIONS: readonly Mutation[] = [
  ...scopeFailures.map(([name, change]): Mutation => ({
    name: 'scope ' + name,
    rule: 'independent-pr-scope',
    at: 'jobs.scope',
    mutate: (w) => change(jobIn(w, 'scope'), stepsIn(w, 'scope')),
  })),
  {
    name: 'no scope job',
    rule: 'exact-job-set',
    at: 'jobs',
    mutate: (w) => delete objectOf(w.jobs).scope,
  },
  {
    name: 'scope gains an extra read permission',
    rule: 'job-permissions',
    at: 'jobs.scope.permissions',
    mutate: (w) => (objectOf(jobIn(w, 'scope').permissions).actions = 'read'),
  },
  {
    name: 'a path filter skips some pushes',
    rule: 'all-pr-triggers',
    at: 'on',
    mutate: (w) => (objectOf(objectOf(w.on).pull_request).paths = ['packages/**']),
  },
  {
    name: 'scope can write',
    rule: 'job-permissions',
    at: 'jobs.scope.permissions',
    mutate: (w) => (objectOf(jobIn(w, 'scope').permissions).contents = 'write'),
  },
  ...['synchronize', 'ready_for_review'].map((event): Mutation => ({
    name: 'no ' + event,
    rule: 'all-pr-triggers',
    at: 'on',
    mutate: (w) => {
      const pr = objectOf(objectOf(w.on).pull_request);
      pr.types = (pr.types as string[]).filter((type) => type !== event);
    },
  })),
  {
    name: 'the job token in the launcher step of V',
    rule: 'token-only-in-plan-and-gate-launchers',
    at: 'jobs.verify.steps[',
    mutate: (w) => void (launcherIn(w, 'verify').env = { GITHUB_TOKEN: TOKEN_EXPRESSION }),
  },
  {
    name: 'the job token in the job environment of V',
    rule: 'token-only-in-plan-and-gate-launchers',
    at: 'jobs.verify.env.GH_TOKEN',
    mutate: (w) => void (jobIn(w, 'verify').env = { GH_TOKEN: TOKEN_EXPRESSION }),
  },
  {
    name: 'the job token in the deciding first step of V',
    rule: 'token-only-in-plan-and-gate-launchers',
    at: 'jobs.verify.steps[0].env.GH_TOKEN',
    mutate: (w) => void (objectOf(stepsIn(w, 'verify')[0]!.env).GH_TOKEN = TOKEN_EXPRESSION),
  },
  {
    name: 'the job token as the checkout input of P',
    rule: 'token-only-in-plan-and-gate-launchers',
    at: 'jobs.plan.steps[',
    mutate: (w) =>
      void (objectOf(usingIn(w, 'plan', 'actions/checkout@').with).token = TOKEN_EXPRESSION),
  },
  {
    name: 'the job token in the workflow environment',
    rule: 'token-only-in-plan-and-gate-launchers',
    at: 'env.GITHUB_TOKEN',
    mutate: (w) => void (w.env = { GITHUB_TOKEN: TOKEN_EXPRESSION }),
  },
  {
    name: 'actions write on V',
    rule: 'job-permissions',
    at: 'jobs.verify.permissions',
    mutate: (w) => void (objectOf(jobIn(w, 'verify').permissions).actions = 'write'),
  },
  {
    name: 'contents read on V',
    rule: 'job-permissions',
    at: 'jobs.verify.permissions',
    mutate: (w) => void (objectOf(jobIn(w, 'verify').permissions).contents = 'read'),
  },
  {
    name: 'pull-requests write on G',
    rule: 'job-permissions',
    at: 'jobs.gate.permissions',
    mutate: (w) => void (objectOf(jobIn(w, 'gate').permissions)['pull-requests'] = 'write'),
  },
  {
    name: 'one more read permission on P',
    rule: 'job-permissions',
    at: 'jobs.plan.permissions',
    mutate: (w) => void (objectOf(jobIn(w, 'plan').permissions)['pull-requests'] = 'read'),
  },
  {
    name: 'no workflow-level permissions, so the default token permissions apply',
    rule: 'workflow-permissions-empty',
    at: 'permissions',
    mutate: (w) => void delete w.permissions,
  },
  {
    name: 'always() removed from G',
    rule: 'gate-always-unless-draft',
    at: 'jobs.gate.if',
    mutate: (w) =>
      void (jobIn(w, 'gate').if =
        "${{ github.event_name != 'pull_request' || !github.event.pull_request.draft }}"),
  },
  {
    name: 'the merge group filter removed from P',
    rule: 'merge-group-only',
    at: 'jobs.plan.if',
    mutate: (w) => void delete jobIn(w, 'plan').if,
  },
  {
    name: 'V also in a pull request run',
    rule: 'merge-group-only',
    at: 'jobs.verify.if',
    mutate: (w) =>
      void (jobIn(w, 'verify').if =
        "${{ github.event_name == 'merge_group' || github.event_name == 'pull_request' }}"),
  },
  {
    name: 'G only outside a merge group run',
    rule: 'gate-always-unless-draft',
    at: 'jobs.gate.if',
    mutate: (w) =>
      void (jobIn(w, 'gate').if = "${{ always() && github.event_name != 'merge_group' }}"),
  },
  {
    name: 'G skips ready pull requests',
    rule: 'gate-always-unless-draft',
    at: 'jobs.gate.if',
    mutate: (w) =>
      void (jobIn(w, 'gate').if = "${{ always() && github.event_name == 'merge_group' }}"),
  },
  {
    name: 'G runs on drafts',
    rule: 'gate-always-unless-draft',
    at: 'jobs.gate.if',
    mutate: (w) => void (jobIn(w, 'gate').if = '${{ always() }}'),
  },
  {
    name: 'G no longer needs V',
    rule: 'gate-needs-plan-and-verify',
    at: 'jobs.gate.needs',
    mutate: (w) => void (jobIn(w, 'gate').needs = ['plan']),
  },
  {
    name: 'V no longer needs P',
    rule: 'verify-needs-plan',
    at: 'jobs.verify.needs',
    mutate: (w) => void delete jobIn(w, 'verify').needs,
  },
  {
    name: 'a secrets reference in G',
    rule: 'no-secrets',
    at: 'jobs.gate.steps[',
    mutate: (w) =>
      void (usingIn(w, 'gate', 'actions/setup-node@').env = {
        NODE_AUTH_TOKEN: '${{ secrets.NPM_TOKEN }}',
      }),
  },
  {
    name: 'a cache input on the Node setup of P',
    rule: 'no-cache',
    at: 'jobs.plan.steps[',
    mutate: (w) => void (objectOf(usingIn(w, 'plan', 'actions/setup-node@').with).cache = 'pnpm'),
  },
  {
    name: 'a pinned cache action in V, conditioned like its neighbours',
    rule: 'no-cache',
    at: 'jobs.verify.steps[',
    mutate: (w) => {
      const launcher = launcherIn(w, 'verify');
      stepsIn(w, 'verify').splice(1, 0, {
        if: launcher.if,
        uses: `actions/cache@${'a'.repeat(40)}`,
        with: { path: '~/.local/share/pnpm/store', key: 'pnpm-store' },
      });
    },
  },
  {
    name: 'an environment on G',
    rule: 'no-environment',
    at: 'jobs.gate.environment',
    mutate: (w) => void (jobIn(w, 'gate').environment = 'queue'),
  },
  {
    name: 'an action of G pinned by a tag',
    rule: 'action-pinned',
    at: 'jobs.gate.steps[',
    mutate: (w) => void (usingIn(w, 'gate', 'actions/setup-node@').uses = 'actions/setup-node@v7'),
  },
  {
    name: 'the checkout of P pinned by a short commit',
    rule: 'action-pinned',
    at: 'jobs.plan.steps[',
    mutate: (w) => {
      const step = usingIn(w, 'plan', 'actions/checkout@');
      step.uses = String(step.uses).slice(0, -1);
    },
  },
  {
    name: 'persist-credentials true on the checkout of G',
    rule: 'checkout-no-credentials',
    at: 'jobs.gate.steps[',
    mutate: (w) =>
      void (objectOf(usingIn(w, 'gate', 'actions/checkout@').with)['persist-credentials'] = true),
  },
  {
    name: 'persist-credentials left out on the checkout of P',
    rule: 'checkout-no-credentials',
    at: 'jobs.plan.steps[',
    mutate: (w) =>
      void delete objectOf(usingIn(w, 'plan', 'actions/checkout@').with)['persist-credentials'],
  },
  {
    name: 'a second launcher step in V',
    rule: 'one-launcher-per-job',
    at: 'jobs.verify',
    mutate: (w) => void stepsIn(w, 'verify').push(structuredClone(launcherIn(w, 'verify'))),
  },
  {
    name: 'the first step of V answers run=true without reading planned',
    rule: 'verify-first-step-decides',
    at: 'jobs.verify.steps[0]',
    mutate: (w) => {
      const first = stepsIn(w, 'verify')[0]!;
      delete first.env;
      first.run = 'echo run=true >> "$GITHUB_OUTPUT"';
    },
  },
  {
    name: 'a step of V without the condition',
    rule: 'verify-steps-conditioned',
    at: 'jobs.verify.steps[',
    mutate: (w) => void delete ownCommitFetchIn(w).if,
  },
  {
    name: 'the wheel install defaults to the candidate directory',
    rule: 'verify-setup-outside-checkout',
    at: 'jobs.verify.steps[',
    mutate: (w) =>
      void delete stepIn(w, 'verify', (step) => step.id === 'pytest')['working-directory'],
  },
  {
    name: 'the Python action runs after checkout',
    rule: 'verify-setup-outside-checkout',
    at: 'jobs.verify.steps[',
    mutate: (w) => {
      const steps = stepsIn(w, 'verify');
      const [python] = steps.splice(
        steps.indexOf(usingIn(w, 'verify', 'actions/setup-python@')),
        1,
      );
      steps.splice(steps.indexOf(ownCommitFetchIn(w)) + 1, 0, python!);
    },
  },
  ...['-m venv', '-m pip', '-c'].map((operation): Mutation => ({
    name: 'Python without isolation for ' + operation,
    rule: 'verify-isolated-python',
    at: 'jobs.verify.steps[',
    mutate: (w) =>
      rewriteRun(
        stepIn(w, 'verify', (step) => step.id === 'pytest'),
        '-I ' + operation,
        operation,
      ),
  })),
  {
    name: 'the launcher step of V always',
    rule: 'verify-steps-conditioned',
    at: 'jobs.verify.steps[',
    mutate: (w) => void (launcherIn(w, 'verify').if = '${{ always() }}'),
  },
  {
    name: 'the upload of V only not cancelled',
    rule: 'verify-steps-conditioned',
    at: 'jobs.verify.steps[',
    mutate: (w) =>
      void (usingIn(w, 'verify', 'actions/upload-artifact@').if = '${{ !cancelled() }}'),
  },
  {
    name: 'the group checkout of V without GIT_CONFIG_GLOBAL',
    rule: 'verify-group-checkout-without-git-configuration',
    at: 'jobs.verify.steps[',
    mutate: (w) => void delete objectOf(groupCheckoutIn(w).env).GIT_CONFIG_GLOBAL,
  },
  {
    name: 'the group checkout of V with the system configuration',
    rule: 'verify-group-checkout-without-git-configuration',
    at: 'jobs.verify.steps[',
    mutate: (w) => void (objectOf(groupCheckoutIn(w).env).GIT_CONFIG_NOSYSTEM = '0'),
  },
  {
    name: 'the group checkout of V without the attributes line',
    rule: 'verify-group-checkout-attributes-before-checkout',
    at: 'jobs.verify.steps[',
    mutate: (w) =>
      rewriteCommands(groupCheckoutIn(w), (commands) =>
        commands.filter((command) => !isAttributesWrite(command) && !command.startsWith('mkdir ')),
      ),
  },
  {
    name: 'the group checkout of V writes the attributes after the checkout',
    rule: 'verify-group-checkout-attributes-before-checkout',
    at: 'jobs.verify.steps[',
    mutate: (w) =>
      rewriteCommands(groupCheckoutIn(w), (commands) => {
        const write = commands.find(isAttributesWrite)!;
        const rest = commands.filter((command) => command !== write);
        const checkout = rest.findIndex((command) => / checkout /u.test(command));
        return [...rest.slice(0, checkout + 1), write, ...rest.slice(checkout + 1)];
      }),
  },
  {
    name: 'the group checkout of V unsets only text',
    rule: 'verify-group-checkout-attributes-before-checkout',
    at: 'jobs.verify.steps[',
    mutate: (w) => rewriteRun(groupCheckoutIn(w), BYTE_KEEPING_ATTRIBUTES, '* -text'),
  },
  {
    name: 'a checkout action in V for the workflow commit',
    rule: 'verify-no-checkout-action',
    at: 'jobs.verify.steps[1]',
    mutate: (w) =>
      void stepsIn(w, 'verify').splice(1, 0, {
        if: launcherIn(w, 'verify').if,
        uses: usingIn(w, 'plan', 'actions/checkout@').uses,
        with: {
          ref: '${{ github.workflow_sha }}',
          'fetch-depth': 0,
          'persist-credentials': false,
        },
      }),
  },
  {
    name: 'the own-commit fetch of V hands Git an authorization header',
    rule: 'verify-fetches-own-commit-without-token',
    at: 'jobs.verify.steps',
    mutate: (w) =>
      rewriteRun(
        ownCommitFetchIn(w),
        'fetch --quiet',
        '-c http.extraheader="AUTHORIZATION: basic $CREDENTIAL" fetch --quiet',
      ),
  },
  {
    name: 'V fetches its own commit from another remote',
    rule: 'verify-fetches-own-commit-without-token',
    at: 'jobs.verify.steps',
    mutate: (w) =>
      rewriteRun(
        ownCommitFetchIn(w),
        '"$GITHUB_SERVER_URL/$GITHUB_REPOSITORY"',
        '"https://mirror.example/r"',
      ),
  },
  {
    name: 'the own-commit fetch removed from V',
    rule: 'verify-fetches-own-commit-without-token',
    at: 'jobs.verify.steps',
    mutate: (w) => {
      const steps = stepsIn(w, 'verify');
      steps.splice(steps.indexOf(ownCommitFetchIn(w)), 1);
    },
  },
  {
    name: 'V downloads the plan by the run attempt',
    rule: 'plan-artifact-from-plan-output',
    at: 'jobs.verify.steps[',
    mutate: (w) =>
      void (objectOf(usingIn(w, 'verify', 'actions/download-artifact@').with).name =
        'temrax-plan-${{ github.run_attempt }}'),
  },
  {
    name: 'P names no artifact among its outputs',
    rule: 'plan-artifact-from-plan-output',
    at: 'jobs.plan.outputs.artifact',
    mutate: (w) => void delete objectOf(jobIn(w, 'plan').outputs).artifact,
  },
  {
    name: 'G reads the digest from V',
    rule: 'digest-from-plan-output',
    at: 'jobs.gate',
    mutate: (w) => {
      const env = objectOf(launcherIn(w, 'gate').env);
      for (const name of Object.keys(env))
        if (env[name] === PLAN_MANIFEST_OUTPUT) env[name] = '${{ needs.verify.outputs.manifest }}';
    },
  },
  {
    name: 'G is handed no digest of P',
    rule: 'digest-from-plan-output',
    at: 'jobs.gate',
    mutate: (w) => {
      const env = objectOf(launcherIn(w, 'gate').env);
      for (const name of Object.keys(env)) if (env[name] === PLAN_MANIFEST_OUTPUT) delete env[name];
    },
  },
  {
    name: 'P hands another step output as its manifest',
    rule: 'digest-from-plan-output',
    at: 'jobs.plan.outputs.manifest',
    mutate: (w) =>
      void (objectOf(jobIn(w, 'plan').outputs).manifest = '${{ steps.other.outputs.manifest }}'),
  },
  {
    name: 'a fifth job',
    rule: 'exact-job-set',
    at: 'jobs',
    mutate: (w) =>
      void (objectOf(w.jobs).extra = {
        if: "${{ github.event_name == 'merge_group' }}",
        'runs-on': 'ubuntu-latest',
        permissions: { contents: 'read' },
        steps: [{ shell: 'bash', run: 'true' }],
      }),
  },
];

test('mutations: the table breaks every rule of the oracle at least once', () => {
  assert.ok(MUTATIONS.length >= 12);
  assert.deepEqual(
    [...new Set(MUTATIONS.map((mutation) => mutation.rule))].sort(),
    [...RULES].sort(),
  );
});

for (const mutation of MUTATIONS)
  test(`mutation: ${mutation.name} breaks exactly ${mutation.rule}`, () => {
    const copy = structuredClone(REAL) as Workflow;
    mutation.mutate(copy);
    assert.notDeepEqual(copy, REAL);
    const violations = trustViolations(copy);
    assert.equal(violations.length, 1, violations.join('\n'));
    const [rule, place] = violations[0]!.split(' at ');
    assert.equal(rule, mutation.rule);
    assert.ok(place!.startsWith(mutation.at), `${place} does not start with ${mutation.at}`);
  });

// ---- The run: what P, V and G start and hand on ---------------------------------------------------

const COMMITS = { A: '2'.repeat(40), B: '3'.repeat(40), Q: '4'.repeat(40) };
const PIN = { commit: 'e'.repeat(40) };
const TEMP = '/runner/temp';
const JOB_TOKEN_VALUE = ['job', 'token', 'value'].join('-');
const RUNTIME_VALUE = ['runtime', 'value'].join('-');
const ID_REQUEST_VALUE = ['id', 'request', 'value'].join('-');

// The fakes meet the wrapper where the real workflow does: its variables and its folders.
const REAL_WORKFLOW = REAL as Workflow;
const variableHolding = (job: string, expression: string) => {
  const env = stringEntriesOf(launcherIn(REAL_WORKFLOW, job).env);
  const found = Object.entries(env).find(([, value]) => squeeze(value) === expression);
  if (found === undefined) throw new Error(`the launcher step of ${job} holds no ${expression}`);
  return found[0];
};
const underRunnerTemp = (job: string, action: string) => {
  const folder = String(objectOf(usingIn(REAL_WORKFLOW, job, action).with).path);
  const match = /^\$\{\{ runner\.temp \}\}\/([a-z-]+)$/u.exec(folder);
  if (match === null) throw new Error(`the ${action} step of ${job} names no folder of its own`);
  return `${TEMP}/${match[1]!}`;
};
const PLAN_TOKEN_VARIABLE = variableHolding('plan', TOKEN_EXPRESSION);
const GATE_TOKEN_VARIABLE = variableHolding('gate', TOKEN_EXPRESSION);
const DIGEST_VARIABLE = variableHolding('gate', PLAN_MANIFEST_OUTPUT);
/** The folder P uploads, the folder V downloads it to, and the folder V uploads. */
const PLAN_UPLOAD = underRunnerTemp('plan', 'actions/upload-artifact@');
const PLAN_DOWNLOAD = underRunnerTemp('verify', 'actions/download-artifact@');
const VERIFY_UPLOAD = underRunnerTemp('verify', 'actions/upload-artifact@');
/** V's checkout of Q, as the workflow's group checkout step makes it. */
const CHECKOUT = (() => {
  const run = String(groupCheckoutIn(REAL_WORKFLOW).run);
  const match = /\bgit init --quiet "\$RUNNER_TEMP\/([a-z-]+)"/u.exec(run);
  if (match === null) throw new Error('the group checkout of V names no folder');
  return `${TEMP}/${match[1]!}`;
})();

const own = (file: string) => readFileSync(path.join(ROOT, file));
const WRAPPER_DIRECTORY = 'scripts/queue-gate/v5';
const WRAPPER_FILES = readdirSync(path.join(ROOT, WRAPPER_DIRECTORY))
  .filter((name) => name.endsWith('.ts'))
  .map((name) => `${WRAPPER_DIRECTORY}/${name}`);
const wrapper = Object.fromEntries(WRAPPER_FILES.map((file) => [file, own(file)]));
const rules = JSON.stringify([
  {
    type: 'workflows',
    parameters: {
      workflows: [{ path: WORKFLOW_PATH, repository_id: 4242, ref: 'refs/heads/main' }],
    },
  },
]);

const answer = (stdout: Buffer | string = '', status: number | null = 0): ProcessAnswer => ({
  status,
  stdout: typeof stdout === 'string' ? Buffer.from(stdout) : stdout,
});

interface Started {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

interface WorldOptions {
  /** Variables beside the run's own; undefined removes one. */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly offMain?: boolean;
  /** The exit of the tool's own install. */
  readonly toolInstallExit?: number;
  /** What P's tool leaves: its exit and the bytes of `manifest.json` in its output folder. */
  readonly planExit?: number | null;
  readonly manifest?: Buffer | null;
  readonly verify?: { readonly exit: number | null; readonly manifest: Buffer | null };
}

const argumentAfter = (args: readonly string[], option: string) => {
  const index = args.indexOf(option);
  return index < 0 ? undefined : args[index + 1];
};
const commandIs = (args: readonly string[], first: string, second: string) =>
  args.some((arg, index) => arg === first && args[index + 1] === second);
const insideCheckout = (value: string) => value === CHECKOUT || value.startsWith(`${CHECKOUT}/`);
/** A process that runs candidate code: one in V's checkout of Q or naming it. */
const isCandidate = (started: Started) =>
  insideCheckout(started.cwd) || started.args.some(insideCheckout);
const isInstall = (started: Started) => started.args.includes('install');
const TOKEN_NAMES = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'ACTIONS_RUNTIME_TOKEN',
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
];
const TOKEN_VALUES = [JOB_TOKEN_VALUE, RUNTIME_VALUE, ID_REQUEST_VALUE];
const carriesToken = (text: string) => TOKEN_VALUES.some((value) => text.includes(value));
/** Whether a process receives any token: by a token variable, or a token value anywhere. */
const holdsToken = (started: Started) =>
  TOKEN_NAMES.some((name) => name in started.env) ||
  Object.values(started.env).some(carriesToken) ||
  started.args.some(carriesToken);

/**
 * A required merge group run. B is main's tip and the workflow's commit. Q is the group commit.
 * Both hold the real wrapper and workflow files and the same pin record, so B's pin judges.
 */
function runWorld(options: WorldOptions = {}) {
  const state = {
    ...wrapper,
    [WORKFLOW_PATH]: Buffer.from(REAL_TEXT),
    [PIN_PATH]: Buffer.from(`${JSON.stringify({ schemaVersion: 2, ...PIN })}\n`),
    [CONFIG_PATH]: Buffer.from(
      `${JSON.stringify({ schemaVersion: 9, delivery: { stages: [{ component: 'queue-gate', stage: 'observing' }] } })}\n`,
    ),
    'scripts/pinned-gate.ts': Buffer.from('// launcher\n'),
    'scripts/pinned-review.ts': Buffer.from('// starter\n'),
    'scripts/checked-gh.ts': Buffer.from('// checked\n'),
  };
  const trees: Record<string, Record<string, Buffer>> = {
    [COMMITS.A]: { ...state, 'notes.txt': Buffer.from('a') },
    [COMMITS.B]: { ...state, 'notes.txt': Buffer.from('b') },
    [COMMITS.Q]: { ...state, 'notes.txt': Buffer.from('q') },
    [PIN.commit]: { [QUEUE_COMMAND_PATH]: Buffer.from('// the queue command\n') },
  };
  const parents: Record<string, string> = { [COMMITS.Q]: COMMITS.B, [COMMITS.B]: COMMITS.A };
  const objects = new Map<string, Buffer>();
  const files = new Map<string, Buffer>();
  const started: Started[] = [];
  const outputs: [string, string][] = [];
  const unknownGit: string[] = [];
  const environment: Record<string, string | undefined> = {
    GITHUB_EVENT_NAME: 'merge_group',
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_REPOSITORY_ID: '4242',
    GITHUB_WORKFLOW_REF: `o/r/${WORKFLOW_PATH}@refs/heads/main`,
    GITHUB_WORKFLOW_SHA: COMMITS.B,
    GITHUB_SHA: COMMITS.Q,
    GITHUB_RUN_ID: '77',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_SERVER_URL: 'https://github.example',
    RUNNER_TEMP: TEMP,
    PATH: '/usr/bin',
    HOME: '/home/runner',
    QUEUE_GATE_PLAN_RESULT: 'success',
    QUEUE_RUNNER: 'ubuntu-latest',
    // What a runner holds beside: none of it may reach a process the wrapper starts.
    ACTIONS_RUNTIME_TOKEN: RUNTIME_VALUE,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: ID_REQUEST_VALUE,
    NODE_OPTIONS: '--require /runner/temp/planted.js',
    GIT_CONFIG_GLOBAL: '/runner/temp/planted.gitconfig',
    ...options.environment,
  };
  const sources: WrapperSources = {
    env: (name) => environment[name],
    eventText: () =>
      JSON.stringify({
        merge_group: {
          base_ref: 'refs/heads/main',
          base_sha: COMMITS.B,
          head_ref: `refs/heads/gh-readonly-queue/main/pr-7-${COMMITS.B}`,
          head_sha: COMMITS.Q,
        },
      }),
    git: (args) => {
      const [verb, ...rest] = args;
      if (verb === '-C') {
        const [folder, command] = rest;
        if (command === 'rev-parse')
          return answer(`${folder === CHECKOUT ? COMMITS.Q : PIN.commit}\n`);
        if (command === 'status') return answer('');
      }
      if (verb === 'rev-parse') {
        const last = rest.at(-1)!;
        if (last === 'HEAD') return answer(`${COMMITS.B}\n`);
        const named = /^([0-9a-f]{40})(?:\^\{commit\})?$/u.exec(last);
        return answer(`${named?.[1] ?? COMMITS.B}\n`);
      }
      if (verb === 'cat-file' && rest[0] === '-e') return answer('');
      if (verb === 'cat-file' && rest[0] === 'blob') {
        const content = objects.get(rest[1]!);
        return content === undefined ? answer('', 1) : answer(content);
      }
      if (verb === 'diff') return answer('notes.txt\0');
      if (verb === 'rev-list') {
        if (rest[0] === '--first-parent')
          return answer(COMMITS.B + '\n' + (options.offMain ? '' : PIN.commit + '\n'));
        const commit = rest.at(-1)!;
        return answer(`${[commit, parents[commit]].filter(Boolean).join(' ')}\n`);
      }
      if (verb === 'ls-tree') {
        const content = trees[rest[1]!]?.[rest[3]!];
        if (content === undefined) return answer('');
        const oid = String(objects.size + 1).padStart(40, '0');
        objects.set(oid, content);
        return answer(`100644 blob ${oid}\t${rest[3]!}\0`);
      }
      if (verb === 'merge-base') return answer('');
      if (verb === 'worktree') return answer('');
      unknownGit.push(args.join(' '));
      return answer('', 1);
    },
    run: (file, args, runOptions) => {
      const process: Started = {
        file,
        args: [...args],
        cwd: runOptions.cwd,
        env: { ...runOptions.env },
      };
      started.push(process);
      const out = argumentAfter(args, '--out');
      if (isInstall(process))
        return answer('', isCandidate(process) ? 0 : (options.toolInstallExit ?? 0));
      if (commandIs(args, 'gate', 'queue-plan')) {
        if (out !== undefined && options.manifest !== undefined && options.manifest !== null)
          files.set(`${out}/manifest.json`, options.manifest);
        return answer('', options.planExit === undefined ? 0 : options.planExit);
      }
      if (commandIs(args, 'verify', 'queue-run') && out !== undefined) {
        const result = options.verify ?? { exit: 0, manifest: Buffer.from('run') };
        if (result.manifest !== null) files.set(out + '/manifest.json', result.manifest);
        return answer('', result.exit);
      }
      if (commandIs(args, 'gate', 'queue-run') && out !== undefined) {
        files.set(`${out}/queue-run.json`, Buffer.from('{"outcome":"blocked","exit":1}\n'));
        files.set(`${out}/report.md`, Buffer.from('# Queue run of the gate: blocked\n'));
        files.set(`${out}/decision.json`, Buffer.from('{}'));
        return answer('', 1);
      }
      return answer('', 0);
    },
    which: (name) => `/usr/bin/${name}`,
    readFile: (file) => files.get(file) ?? null,
    makeNewFolder: () => true,
    writeFile: () => undefined,
    output: (name, value) => void outputs.push([name, value]),
    readModule,
    node: '/usr/bin/node',
    api: async (apiPath) =>
      apiPath.startsWith('/rules/')
        ? { status: 200, text: rules }
        : { status: 404, text: '{"message":"Not Found"}' },
  };
  return { sources, started, outputs, files, unknownGit };
}

type World = ReturnType<typeof runWorld>;

async function runJob(world: World, job: Job) {
  const run = await execute(world.sources, job);
  const trace = [...run.lines, ...world.unknownGit.map((call) => `unanswered git ${call}`)].join(
    '\n',
  );
  return { run, trace };
}

const FILES = 'e'.repeat(64);
const MANIFEST = Buffer.concat([
  Buffer.from(
    '{"schemaVersion":2,"kind":"ci-verify-plan","parts":[{"index":1,"files":"' +
      FILES +
      '","tools":[]}],"note":"',
  ),
  Buffer.from([0xc3, 0xbc]),
  Buffer.from('"}\r\n'),
]);
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const DIGEST = sha256(Buffer.from('a manifest'));
/** The job token as the launcher steps of P and G name it. */
const PLAN_ENVIRONMENT = { [PLAN_TOKEN_VARIABLE]: JOB_TOKEN_VALUE };
const GATE_ENVIRONMENT = { [GATE_TOKEN_VARIABLE]: JOB_TOKEN_VALUE };
const TOOL_ENVIRONMENT = { PATH: '/usr/bin', HOME: '/home/runner', GH_TOKEN: JOB_TOKEN_VALUE };

/** V's world: P's plan downloaded where the workflow puts it. */
function verifyWorld(options: WorldOptions = {}) {
  const world = runWorld({
    ...options,
    environment: {
      QUEUE_GATE_PLAN_DIGEST: sha256(MANIFEST),
      QUEUE_GATE_INDEX: '1',
      QUEUE_GATE_FILES: FILES,
      QUEUE_GATE_COUNT: '1',
      ...options.environment,
    },
  });
  world.files.set(`${PLAN_DOWNLOAD}/manifest.json`, MANIFEST);
  return world;
}

test('run: P gives its tool the job token as GH_TOKEN beside PATH and HOME only; the twin, V in the same environment, gives no process a token', async () => {
  const plan = runWorld({ environment: PLAN_ENVIRONMENT, manifest: MANIFEST });
  const { trace } = await runJob(plan, 'plan');
  const tool = plan.started.filter((started) => commandIs(started.args, 'gate', 'queue-plan'));
  assert.equal(tool.length, 1, trace);
  assert.deepEqual(tool[0]!.env, TOOL_ENVIRONMENT);
  // The tool writes into the folder the workflow keeps as P's artifact.
  assert.equal(argumentAfter(tool[0]!.args, '--out'), PLAN_UPLOAD);
  // Every other process of P (the tool's install) gets no token.
  const others = plan.started.filter((started) => started !== tool[0]);
  assert.ok(others.length > 0, trace);
  for (const started of others) assert.equal(holdsToken(started), false, started.args.join(' '));

  // The twin: the same environment, the token also as GH_TOKEN, in V.
  const verify = verifyWorld({ environment: { ...PLAN_ENVIRONMENT, GH_TOKEN: JOB_TOKEN_VALUE } });
  const ran = await runJob(verify, 'verify');
  assert.ok(verify.started.some(isCandidate), ran.trace);
  for (const started of verify.started)
    assert.equal(holdsToken(started), false, `${started.args.join(' ')}\n${ran.trace}`);
});

test('run: V prepares the tool before its first candidate process and gives none a token; the twins, a failing tool install or a pin outside main, start no candidate process', async () => {
  const world = verifyWorld();
  const { trace } = await runJob(world, 'verify');
  const toolInstall = world.started.findIndex(
    (started) => isInstall(started) && !isCandidate(started),
  );
  const firstCandidate = world.started.findIndex(isCandidate);
  assert.ok(toolInstall >= 0, `no tool install\n${trace}`);
  assert.ok(firstCandidate >= 0, `no candidate process\n${trace}`);
  assert.ok(toolInstall < firstCandidate, trace);
  const candidates = world.started.filter(isCandidate);
  assert.ok(candidates.some(isInstall), `no install in the checkout of Q\n${trace}`);
  const verifyRun = candidates.filter((started) => commandIs(started.args, 'verify', 'queue-run'));
  assert.equal(verifyRun.length, 1, `no single verify queue-run\n${trace}`);
  // It runs in the checkout the workflow made, on the plan it downloaded, into the folder it keeps.
  assert.equal(argumentAfter(verifyRun[0]!.args, '--repository'), CHECKOUT);
  assert.equal(argumentAfter(verifyRun[0]!.args, '--plan'), PLAN_DOWNLOAD);
  assert.equal(argumentAfter(verifyRun[0]!.args, '--out'), VERIFY_UPLOAD);
  for (const started of world.started)
    assert.equal(holdsToken(started), false, started.args.join(' '));

  // The twin: the tool install fails, so nothing of Q runs after it.
  const failed = verifyWorld({ toolInstallExit: 1 });
  const failedRun = await runJob(failed, 'verify');
  assert.ok(
    failed.started.some((started) => isInstall(started) && !isCandidate(started)),
    failedRun.trace,
  );
  assert.deepEqual(failed.started.filter(isCandidate), [], failedRun.trace);
  // The paired commit lies outside the first-parent history and must never prepare a tool.
  const unknown = verifyWorld({ offMain: true });
  const unknownRun = await runJob(unknown, 'verify');
  assert.deepEqual(unknown.started.filter(isCandidate), [], unknownRun.trace);
});

test('counter-test: V hands G the exact manifest only for a completed domain answer', async () => {
  const refused = Buffer.from('{"complete":false,"steps":[]}\r\n');
  const passed = Buffer.from('{"complete":true}\n');
  const cases: [number | null, Buffer | null, boolean][] = [
    [0, passed, true],
    [1, refused, true],
    [0, null, false],
    [1, null, false],
    [2, refused, false],
    [3, refused, false],
    [4, refused, false],
    [null, refused, false],
  ];
  for (const [exit, manifest, accepted] of cases) {
    const world = verifyWorld({ verify: { exit, manifest } });
    const { run, trace } = await runJob(world, 'verify');
    assert.equal(run.exitCode, accepted ? 0 : 1, trace);
    assert.deepEqual(world.outputs, accepted ? [['digest', '1:' + sha256(manifest!)]] : [], trace);
  }
});

/** The pinned gate's command line in G, given the digest in the variable the workflow sets. */
async function gateArguments(digest: string | undefined, inputs: Record<string, string> = {}) {
  const world = runWorld({
    environment: { ...GATE_ENVIRONMENT, [DIGEST_VARIABLE]: digest, ...inputs },
  });
  const { run, trace } = await runJob(world, 'gate');
  assert.deepEqual(run.outcome?.subjectReasons, [], trace);
  assert.equal(run.exitCode, 0, trace);
  const gate = world.started.filter((started) => commandIs(started.args, 'gate', 'queue-run'));
  assert.equal(gate.length, 1, trace);
  assert.deepEqual(gate[0]!.env, TOOL_ENVIRONMENT, trace);
  return gate[0]!.args;
}

test('counter-test: G always carries history and binds part outputs only to a valid plan', async () => {
  const inputs = {
    QUEUE_GATE_COUNT: '1',
    QUEUE_GATE_RESULT: 'success',
    QUEUE_GATE_PARTS: JSON.stringify({ part1: '1:' + DIGEST }),
  };
  const history = (args: readonly string[]) => {
    assert.equal(argumentAfter(args, '--history-out'), TEMP + '/queue-gate-history');
    assert.equal(argumentAfter(args, '--workflow-ref'), `o/r/${WORKFLOW_PATH}@refs/heads/main`);
    assert.equal(argumentAfter(args, '--workflow-sha'), COMMITS.B);
    assert.equal(argumentAfter(args, '--group'), COMMITS.Q);
    assert.equal(args.includes('--pin-tag'), false);
    assert.equal(argumentAfter(args, '--pin-commit'), PIN.commit);
  };
  const args = await gateArguments(DIGEST, inputs);
  history(args);
  assert.equal(args.filter((arg) => arg === '--plan-digest').length, 1);
  assert.equal(argumentAfter(args, '--plan-digest'), DIGEST);
  assert.equal(argumentAfter(args, '--part-digest'), '1:' + DIGEST);

  const twins: [string, string | undefined][] = [
    ['absent', undefined],
    ['empty', ''],
    ['upper case', DIGEST.toUpperCase()],
    ['63 characters', DIGEST.slice(1)],
    ['65 characters', `${DIGEST}0`],
    ['with a line end', `${DIGEST}\n`],
    ['with a leading space', ` ${DIGEST}`],
    ['with an algorithm prefix', `sha256:${DIGEST}`],
    ['not hex', 'g'.repeat(64)],
  ];
  for (const [name, digest] of twins) {
    const twinArgs = await gateArguments(digest, inputs);
    history(twinArgs);
    assert.ok(!twinArgs.includes('--plan-digest'), name);
    assert.ok(!twinArgs.includes('--part-digest'), name);
  }
});

/** The outputs P sets, in their order. */
async function planOutputs(options: WorldOptions) {
  const world = runWorld({
    ...options,
    environment: { ...PLAN_ENVIRONMENT, ...options.environment },
  });
  const { trace } = await runJob(world, 'plan');
  return { outputs: world.outputs, started: world.started, trace };
}

/** The name P's upload gives its plan at an attempt, as the workflow writes it. */
function planArtifactAt(attempt: string): string {
  const upload = objectOf(usingIn(REAL_WORKFLOW, 'plan', 'actions/upload-artifact@').with).name;
  const parts = String(upload).split('${{ github.run_attempt }}');
  if (parts.length !== 2) throw new Error('the upload of P names its plan without the attempt');
  return parts.join(attempt);
}

test('run: P outputs the artifact name of its attempt first, then planned true and the sha256 of the manifest bytes when its tool exits 0 and wrote manifest.json; the twins output planned false and an empty manifest', async () => {
  assert.equal(planArtifactAt('1'), 'temrax-plan-1');
  const planned = await planOutputs({ planExit: 0, manifest: MANIFEST });
  assert.deepEqual(
    planned.outputs,
    [
      ['artifact', planArtifactAt('1')],
      ['planned', 'true'],
      ['manifest', sha256(MANIFEST)],
      ['count', '1'],
      ['matrix', JSON.stringify({ include: [{ index: 1, files: FILES, tools: {} }] })],
      ['runner', 'ubuntu-latest'],
    ],
    planned.trace,
  );
  // The digest is of the bytes, not of a text read of them.
  assert.notEqual(sha256(MANIFEST), sha256(Buffer.from(MANIFEST.toString('utf8').trim())));

  // The twin of the attempt: a later attempt of P names its own upload.
  const later = await planOutputs({
    planExit: 0,
    manifest: MANIFEST,
    environment: { GITHUB_RUN_ATTEMPT: '3' },
  });
  assert.deepEqual(later.outputs[0], ['artifact', planArtifactAt('3')], later.trace);
  assert.equal(planArtifactAt('3'), 'temrax-plan-3');

  const twins: [string, WorldOptions][] = [
    ['exit 0 without manifest.json', { planExit: 0, manifest: null }],
    ['exit 1 with manifest.json', { planExit: 1, manifest: MANIFEST }],
    ['a signal or the time limit with manifest.json', { planExit: null, manifest: MANIFEST }],
    ['a pin outside main, so no tool', { offMain: true, manifest: MANIFEST }],
  ];
  for (const [name, options] of twins) {
    const twin = await planOutputs(options);
    assert.deepEqual(
      twin.outputs,
      [
        ['artifact', planArtifactAt('1')],
        ['planned', 'false'],
        ['manifest', ''],
        ['count', '0'],
        ['matrix', '{"include":[]}'],
        ['runner', 'ubuntu-latest'],
      ],
      `${name}\n${twin.trace}`,
    );
  }

  // A failure of the wrapper itself (no job token for P) hands on no plan either: an output it did
  // not set reads as empty in the workflow, so planned never reads true and no digest reaches G.
  const failed = runWorld({ manifest: MANIFEST });
  const { run, trace } = await runJob(failed, 'plan');
  assert.equal(run.exitCode, 1, trace);
  const outputs = Object.fromEntries(failed.outputs);
  assert.notEqual(outputs.planned ?? '', 'true', trace);
  assert.equal(outputs.manifest ?? '', '', trace);
  assert.equal(
    failed.started.filter((started) => commandIs(started.args, 'gate', 'queue-plan')).length,
    0,
  );
});

// Hand-written from the three CLI contracts. Inspect what would actually start,
// independently of the argument builders and the order in which V jobs finished.
function checkCommand(args: readonly string[], allowed: string[], expected: string[]) {
  const pairs: string[] = [];
  for (let i = 3; i < args.length; i++) {
    const flag = args[i]!;
    assert.ok(allowed.includes(flag), 'unexpected option ' + flag);
    if (flag === '--parts' && args[2] === 'queue-plan') continue;
    const value = args[++i];
    assert.ok(value && !value.startsWith('--'), flag);
    if (flag === '--part-digest') pairs.push(value);
  }
  assert.deepEqual(pairs, expected);
}

test('counter-test: the launchers pass only their own options and G receives every digest in index order', async () => {
  const common = ['--out', '--git', '--attempt'];
  const trusted = [
    ...common,
    '--gh',
    '--remote',
    '--repository-name',
    '--base',
    '--group',
    '--workflow-ref',
    '--workflow-sha',
    '--pin-commit',
  ];
  const p = await planOutputs({ manifest: MANIFEST });
  const plan = p.started.find((step) => commandIs(step.args, 'gate', 'queue-plan'))!.args;
  checkCommand(plan, [...trusted, '--run-id', '--parts'], []);
  assert.ok(plan.includes('--parts'));

  const v = verifyWorld();
  await runJob(v, 'verify');
  const verify = v.started.find((step) => commandIs(step.args, 'verify', 'queue-run'))!.args;
  checkCommand(
    verify,
    [...common, '--repository', '--plan', '--part', '--parts', '--plan-digest', '--part-tool'],
    [],
  );
  assert.equal(argumentAfter(verify, '--part'), '1');
  assert.equal(argumentAfter(verify, '--parts'), '1');
  assert.equal(argumentAfter(verify, '--plan-digest'), sha256(MANIFEST));

  const first = '1:' + 'a'.repeat(64);
  const second = '2:' + 'b'.repeat(64);
  const slots = { part2: second, part1: first };
  const run = async (outputs: object, count = '2', result = 'success') =>
    gateArguments(DIGEST, {
      QUEUE_GATE_PARTS: JSON.stringify(outputs),
      QUEUE_GATE_COUNT: count,
      QUEUE_GATE_RESULT: result,
    });
  const allowed = [
    ...trusted,
    '--run',
    '--enforcing',
    '--plan-digest',
    '--history-out',
    '--part-digest',
  ];
  const actual = await run(slots);
  checkCommand(actual, allowed, [first, second]);
  checkCommand(await run({ part1: first }, '1'), allowed, [first]);
  for (const refused of [
    await run({ part1: first }),
    await run({ part1: second, part2: first }),
    await run({ ...slots, part3: '3:' + DIGEST }),
    await run({ ...slots, part1: first + ' --other' }),
    await run(slots, '2', 'failure'),
  ])
    checkCommand(refused, allowed, []);

  const reversed = actual.map((arg) => (arg === first ? second : arg === second ? first : arg));
  assert.throws(() => checkCommand(reversed, allowed, [first, second]), assert.AssertionError);
  assert.throws(
    () => checkCommand([...actual, '--other', 'x'], allowed, [first, second]),
    /unexpected option/u,
  );
});
