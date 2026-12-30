// What would stop a review or a QA plan, before the first one runs: the cause in a sentence, the
// product's own code and the next step. Pure.
import { bundledCatalog, modelProvider } from '@temrax/pricing';
import { enforcingCovers } from '@temrax/verify';
import { shellWord } from '../shell-word.ts';
import { authorLabel, labelOf, providerOf } from './computer.ts';
import type { Computer } from './computer.ts';
import type { Hint, Pairing, AgentEntry, AgentMatrix } from './matrix.ts';

const FILE = 'temrax.config.json';
export const SECOND_REVIEW: Hint = {
  level: 'info',
  code: null,
  cause: 'Standard single-user delivery has no risk tags.',
  next: 'For a second review, use a contract with a risk tag listed in review.second.tags.',
};
/** The agent of `temrax image check`. It judges pictures, never a change, so no author matters. */
export const IMAGE_ROLE = 'image-checker';
export const LONG_EFFORTS: ReadonlySet<string> = new Set(['xhigh', 'max', 'ultra']);
// What the default of `router.timeoutMs` allows. Reviews at these efforts often need most of it.
export const LONG_REVIEW_MS = 1_800_000;

/** The names of models that every adapter of the router takes. */
export const MODEL_FORM = /^[a-z0-9][a-z0-9._-]{0,127}$/u;

const unitOf = ({ model, effort }: { readonly model: string; readonly effort: string }) =>
  `${model}:${effort}`;
const listOf = (items: readonly string[]) => [...new Set(items)].join(', ');
export const minutesOf = (milliseconds: number) =>
  `${Math.round(milliseconds / 6000) / 10} minutes`;
const writerOf = ({ author }: Pairing) =>
  [authorLabel(author), ...(author.model === null ? [] : [author.model])].join(' ');

function releaseHint(provider: string, operation: string): Pick<Hint, 'cause' | 'next'> {
  return {
    cause: `${labelOf(provider)} may not receive project data for ${operation}, so nothing is sent.`,
    next: `Add ${provider} with the operation "${operation}" to security.providerData in ${FILE}.`,
  };
}

const sideHint = (provider: string, side: 'base' | 'candidate', result: string) => ({
  cause: `${labelOf(provider)} may receive the ${side === 'base' ? 'candidate' : 'base'} alone, so ${result}.`,
  next: `Add "${side}" to the sides of ${provider} in security.providerData in ${FILE}.`,
});

/** `command` makes the author of this pairing known and finds a reviewer. */
function refusalOf(
  pairing: Pairing,
  command: string | null,
  shares: AgentMatrix['shares'],
): Pick<Hint, 'cause' | 'next'> {
  const { agent, author, code, reviewer } = pairing;
  if (reviewer && code === 'view_incomplete') {
    const { sides } = shares.find(({ provider }) => provider === reviewer.provider)!;
    return sides.includes('candidate')
      ? sideHint(reviewer.provider, 'base', 'the gate counts no review of a changed file')
      : sideHint(reviewer.provider, 'candidate', 'a review sees no change and is refused');
  }
  if (reviewer) return releaseHint(reviewer.provider, 'review');
  switch (code) {
    case 'role_without_policy':
      return {
        cause: `The agent ${agent} has no family rule.`,
        next: `Add ${agent} with the policy "other-family" to review.familyPolicy.`,
      };
    case 'role_unassigned':
      return {
        cause: `No model is assigned to the agent ${agent}.`,
        next: `Add ${agent} with a profile to router.assignments.`,
      };
    case 'first_review_missing':
      return {
        cause: `The agent ${agent} reviews only after a first review, and none can run.`,
        next: `Let another agent of review.required with the policy "other-family" review first, or give ${agent} that policy.`,
      };
    case 'author_unknown':
      return {
        cause: `${FILE} has no profile of the family ${author.family}, so work written by ${writerOf(pairing)} is refused.`,
        next: `If ${writerOf(pairing)} writes here, ${command ? `run ${command}` : `add a profile of the family ${author.family} to models`}.`,
      };
    default:
      return {
        cause: `Nobody may review work written by ${writerOf(pairing)}: every model of the agent ${agent}${pairing.chosenBy === null ? '' : ' for this work'} is of its own family, ${author.family}.`,
        next: `If ${writerOf(pairing)} writes here, ${command ? `run ${command}` : `add a model of another family to the agent ${agent}`}.`,
      };
  }
}

// The code that explains why an agent reviews nobody's work, the most basic one first.
const LEADING = [
  'role_without_policy',
  'role_unassigned',
  'provider_data_missing',
  'provider_data_unreleased',
  'view_incomplete',
  'first_review_missing',
];

// The model itself cannot start. `modelHints` and `budgetHints` say why.
const OF_THE_MODEL: ReadonlySet<string | null> = new Set([
  'provider_mismatch',
  'route_unsupported',
  'endpoint_mismatch',
  'key_missing',
  'unsupported_profile',
  'budget_exceeded',
]);

const isRequired = ({ agents }: Pick<AgentMatrix, 'agents'>, agent: string) =>
  agents.some((entry) => entry.agent === agent && entry.required !== null);
/** Without a second review that waits for the first one: what is wrong stands there. */
const judgedOf = (matrix: Pick<AgentMatrix, 'agents' | 'pairings'>) =>
  matrix.pairings.filter(
    ({ agent, code }) => code !== 'first_review_missing' || isRequired(matrix, agent),
  );
const noReviewRuns = (matrix: Pick<AgentMatrix, 'agents' | 'pairings'>) =>
  judgedOf(matrix).length > 0 && judgedOf(matrix).every(({ code }) => code !== null);

const writerNameOf = ({ author }: Pairing) =>
  author.provider === null ? undefined : providerOf(author.provider)?.writer;

/** `hasSetup`: whether `temrax agents apply` takes this file. */
function reviewHints(matrix: Omit<AgentMatrix, 'hints'>, hasSetup: boolean): Hint[] {
  // While one agent still reviews, another one that cannot is no reason to stop.
  const level = noReviewRuns(matrix) ? 'blocking' : 'warning';
  const setup = matrix.setup.includes('qa') ? 'review-and-qa' : 'review';
  return [...Map.groupBy(judgedOf(matrix), ({ agent }) => agent)].flatMap(
    ([agent, rows]): Hint[] => {
      const stopped = rows.filter(({ code }) => code !== null);
      const commandFor = (row: Pairing) => {
        const writer = writerNameOf(row);
        if (!writer) return null;
        // The list of an author wins over what a setup writes.
        if (row.chosenBy !== null) {
          const { model, provider } = row.author;
          const work = model === null ? provider : (shellWord(model) ?? '<model>');
          const author = `temrax agents review --written-by ${work}`;
          return isRequired(matrix, agent)
            ? `${author} --by <another vendor>`
            : `${author} --by <vendor> --second <another vendor>`;
        }
        if (!hasSetup) return null;
        const known = rows
          .filter(({ author }) => author.named)
          .flatMap((r) => writerNameOf(r) ?? []);
        const writers = shellWord([...new Set([...known, writer])].join(',')) ?? '<names>';
        return `temrax agents apply --setup ${setup} --writers ${writers}`;
      };
      if (stopped.length < rows.length)
        return stopped
          .filter(({ code }) => !OF_THE_MODEL.has(code) && code !== 'first_review_missing')
          .map((row) => ({
            level: row.author.named || row.reviewer ? 'warning' : 'info',
            code: row.code,
            ...refusalOf(row, commandFor(row), matrix.shares),
          }));
      const leading =
        LEADING.flatMap((code) => stopped.find((row) => row.code === code) ?? [])[0] ??
        stopped.find(({ author, code }) => author.named && !OF_THE_MODEL.has(code));
      if (leading)
        return [
          {
            level,
            code: leading.code,
            ...refusalOf(leading, commandFor(leading), matrix.shares),
          },
        ];
      if (stopped.some(({ code }) => OF_THE_MODEL.has(code))) return [];
      // Reviewers alone: the family that writes has no profile. Temrax never calls that profile.
      return [
        {
          level,
          code: 'author_unknown',
          cause: `Only the reviewers of the agent ${agent} have a profile, so every author is unknown or of their family.`,
          next: hasSetup
            ? `Name who writes here, for example with temrax agents apply --setup ${setup} --writers claude.`
            : 'Add a profile of the family that writes here to models.',
        },
      ];
    },
  );
}

const plannerOf = (matrix: Omit<AgentMatrix, 'hints'>, agent: string) =>
  matrix.agents.find((entry) => entry.agent === agent);

/** The only provider whose models `temrax qa` currently runs. Shared across `qa`, `apply`, `set`, `hints`, and UI. */
export const QA_PROVIDER = 'anthropic';
export const canRunQaProvider = (provider: string | undefined): boolean => provider === QA_PROVIDER;

/** Why an agent writes no QA plan, or `null`. `modelHints` says what is wrong with its model. */
function planFault(matrix: Omit<AgentMatrix, 'hints'>, agent: string): Omit<Hint, 'level'> | null {
  const planner = plannerOf(matrix, agent);
  if (!planner || !canRunQaProvider(planner.provider))
    return {
      code: 'role_unassigned',
      cause: planner
        ? `The first model of the agent ${agent} must be one of Anthropic. Only those write a QA plan.`
        : `No model is assigned to the QA agent ${agent}.`,
      next: `Put a profile of the provider ${QA_PROVIDER} first in the agent ${agent}.`,
    };
  const share = matrix.shares.find(({ provider }) => provider === planner.provider);
  if (share?.operations.includes('qa'))
    return share.sides.includes('base')
      ? null
      : {
          code: 'view_incomplete',
          ...sideHint(planner.provider, 'base', 'no plan can be written'),
        };
  const code = matrix.shares.length > 0 ? 'provider_data_unreleased' : 'provider_data_missing';
  return { code, ...releaseHint(planner.provider, 'qa') };
}
/** While one agent still plans, another one that cannot is no reason to stop. */
const noPlanRuns = (matrix: Omit<AgentMatrix, 'hints'>, required: readonly string[]) =>
  required.every(
    (agent) => planFault(matrix, agent) !== null || plannerOf(matrix, agent)?.refusal !== null,
  );

function qaHints(matrix: Omit<AgentMatrix, 'hints'>, required: readonly string[]): Hint[] {
  const level = noPlanRuns(matrix, required) ? 'blocking' : 'warning';
  return required.flatMap((agent) => {
    const fault = planFault(matrix, agent);
    return fault === null ? [] : [{ level, ...fault }];
  });
}

function imageHints({ agents, shares }: Omit<AgentMatrix, 'hints'>): Hint[] {
  const checker = agents.find(({ agent }) => agent === IMAGE_ROLE);
  if (!checker) return [];
  const warn = (code: string, hint: Pick<Hint, 'cause' | 'next'>): Hint[] => [
    { level: 'warning', code, ...hint },
  ];
  const { provider } = checker;
  if (provider !== 'openai')
    return warn('route_unsupported', {
      cause: 'Only a model of OpenAI can check pictures.',
      next: `Put a profile of the provider openai first in the agent ${IMAGE_ROLE}.`,
    });
  const share = shares.find((entry) => entry.provider === provider);
  if (!share?.operations.includes('review'))
    return warn(
      shares.length > 0 ? 'provider_data_unreleased' : 'provider_data_missing',
      releaseHint(provider, 'review'),
    );
  if (share.attachments) return [];
  return warn('attachments_unreleased', {
    cause: `${labelOf(provider)} may not receive pictures, so no image check starts.`,
    next: `Set attachments to true for ${provider} in security.providerData in ${FILE}.`,
  });
}

function keyHint({ provider, access: { keyName } }: AgentEntry, { ci }: Computer): string {
  if (ci) return `Set the variable ${keyName} for this run.`;
  return `Run temrax keys set ${provider} in a terminal.`;
}

function accessHint(entry: AgentEntry, computer: Computer, wanted: readonly string[]) {
  const label = labelOf(entry.provider);
  const client = providerOf(entry.provider)?.client;
  switch (entry.access.code) {
    case 'key_missing':
      return {
        cause: `The key ${entry.access.keyName} is not set on this computer.`,
        next: keyHint(entry, computer),
      };
    case 'subscription_not_personal':
      return {
        cause: computer.ci
          ? 'This is a CI run, which may not use a subscription.'
          : `This computer is not marked for your ${label} subscription.`,
        next: computer.ci
          ? 'Run the review on your own computer, or pay by API key.'
          : `Run temrax host mark-personal --subscription ${shellWord(wanted.join(',')) ?? wanted.join(',')} once.`,
      };
    default:
      return {
        cause: `${client} was not found on this computer.`,
        next: `Install ${client} and sign in.`,
      };
  }
}

function accessHints({ agents, pairings }: Omit<AgentMatrix, 'hints'>, computer: Computer): Hint[] {
  // The table also shows hypothetical authors. Only writers and explicit lists need access.
  const selected = pairings.filter(({ author, chosenBy }) => author.named || chosenBy !== null);
  const refused = agents.filter(
    // For these `modelHints` names what is wrong in the file.
    ({ access, refusal, duty, agent, id }) =>
      access.code !== null &&
      refusal !== 'route_unsupported' &&
      refusal !== 'key_missing' &&
      (duty !== 'review' ||
        selected.some(
          (row) => row.agent === agent && (row.reviewer?.id === id || row.fallback?.id === id),
        )),
  );
  // The mark names every provider at once; a second call replaces the first.
  const wanted = new Set([
    ...computer.subscriptions,
    ...refused
      .filter(({ access }) => access.code === 'subscription_not_personal')
      .map(({ provider }) => provider),
  ]);
  const groups = Map.groupBy(refused, ({ provider, access }) =>
    JSON.stringify([provider, access.code, access.keyName]),
  );
  return [...groups.values()].map((entries) => {
    const { cause, next } = accessHint(entries[0]!, computer, [...wanted]);
    return {
      level: 'warning',
      code: entries[0]!.access.code,
      cause: `${cause} Here ${listOf(entries.map(({ agent }) => agent))} cannot use ${listOf(entries.map(unitOf))}.`,
      next,
    };
  });
}

/** The router starts no attempt over an API key once the budget is spent, and 0 is spent at once. */
function budgetHints({ agents, limits }: Omit<AgentMatrix, 'hints'>): Hint[] {
  const paid = agents.filter(({ access }) => access.payments[0] === 'api');
  if (paid.length === 0 || limits.maxBudgetUsd > 0 || limits.budgetPolicy === 'warn') return [];
  return [
    {
      level: 'blocking',
      code: 'budget_exceeded',
      cause: `The budget of a job is 0 USD, so nothing starts over an API key. It stops ${listOf(paid.map(({ agent }) => agent))}.`,
      next: 'Set router.maxBudgetUsd to what one job may cost, for example 10, or router.route to subscription-only.',
    },
  ];
}

/** What is wrong with the profile of an agent, or `null`: the cause and the next step. */
function modelFault(entry: AgentEntry): Pick<Hint, 'cause' | 'next'> | null {
  const { id, model, provider, effort } = entry;
  switch (entry.refusal) {
    case 'provider_mismatch':
      return {
        cause: `${model} is a model of ${labelOf(modelProvider(bundledCatalog, model)!)}, but the profile ${id} names ${labelOf(provider)}. Nothing starts with it.`,
        next: `Correct the provider of the profile ${id}.`,
      };
    case 'route_unsupported':
      return {
        cause: `Temrax has no client for the provider ${provider}. Nothing starts with ${model}.`,
        next: 'Choose a model of OpenAI, Anthropic or Google.',
      };
    case 'endpoint_mismatch':
      return {
        cause: `The profile ${id} names another address than the one Temrax sends to. Over an API key nothing starts with it.`,
        next: `Take the endpoint out of the profile ${id}, or set router.route to subscription-only.`,
      };
    case 'key_missing':
      return {
        cause: `The file names no key of ${labelOf(provider)}. Over an API key nothing starts with ${model}.`,
        next: `Name the key of ${provider} in credentials.names, or set router.route to subscription-only.`,
      };
    case 'unsupported_profile':
      if (!MODEL_FORM.test(model))
        return {
          cause: `Temrax starts no model with the name ${JSON.stringify(model)}: it takes small letters, digits, dots and dashes.`,
          next: `Correct the model of the profile ${id}.`,
        };
      return entry.effortAccepted === null
        ? {
            cause: `Temrax does not know the model ${model}, and refuses an unknown one of Google.`,
            next: 'Check the name, or choose a model that this version knows.',
          }
        : {
            cause: `${labelOf(provider)} has no effort "${effort}" for ${model}.`,
            next: `Correct the effort of the profile ${id}.`,
          };
    case 'budget_exceeded':
      return entry.priced
        ? null
        : {
            cause: `No price is known for ${model}. Its cost is unknown, not zero. Over an API key its jobs do not start.`,
            next: 'Pay by subscription, or choose a model with a known price.',
          };
    case null:
      return entry.priced
        ? null
        : {
            cause: `No price is known for ${model}. Its cost is unknown, not zero.`,
            next: 'Nothing to do. A later version of Temrax can bring the price.',
          };
  }
}

function modelHints(matrix: Omit<AgentMatrix, 'hints'>, plans: readonly string[]): Hint[] {
  const waiting = noReviewRuns(matrix) ? judgedOf(matrix) : [];
  // A model stops the work when no plan or no review can start because of it.
  const stops = ({ id, duty, required }: AgentEntry) =>
    duty === 'qa'
      ? required !== null && noPlanRuns(matrix, plans)
      : duty === 'review' &&
        waiting.some(({ reviewer, fallback }) => reviewer?.id === id || fallback?.id === id);
  const groups = Map.groupBy(matrix.agents, ({ id, refusal }) => `${id} ${refusal}`);
  return [...groups.values()].flatMap((entries): Hint[] => {
    const { refusal } = entries[0]!;
    const fault = modelFault(entries[0]!);
    if (fault === null) return [];
    const level = refusal !== null && entries.some(stops) ? 'blocking' : 'warning';
    return [{ level, code: refusal, ...fault }];
  });
}

function limitHints({ agents, limits }: Omit<AgentMatrix, 'hints'>): Hint[] {
  const long = agents.filter(({ duty, effort }) => duty !== 'work' && LONG_EFFORTS.has(effort));
  if (long.length === 0 || limits.timeoutMs >= LONG_REVIEW_MS) return [];
  return [
    {
      level: 'warning',
      code: 'time_limit_exceeded',
      cause: `A job may take ${minutesOf(limits.timeoutMs)}. ${listOf(long.map(unitOf))} often needs more.`,
      next: `Set router.timeoutMs to ${LONG_REVIEW_MS} or more.`,
    },
  ];
}

function scopeHints(agents: readonly AgentEntry[]): Hint[] {
  const scopes = agents.filter(({ duty }) => duty === 'review').map(({ required }) => required);
  const named = scopes.filter((paths) => paths !== null);
  if (
    named.length === 0 ||
    named.some(
      (paths) => paths === 'repository' || paths.some((path) => enforcingCovers(path, FILE)),
    )
  )
    return [];
  return [
    {
      level: 'warning',
      code: null,
      cause: `A change of these agents needs no review, because ${FILE} is not among the reviewed paths.`,
      next: `Add ${FILE} to the paths of review.required.`,
    },
  ];
}

function gateHints({ gate }: Omit<AgentMatrix, 'hints'>): Hint[] {
  if (gate === 'required') return [];
  return [
    {
      level: 'warning',
      code: 'delivery_mode',
      cause:
        'The merge gate or the verification only observes here, so a merge waits for neither, and temrax deliver refuses.',
      next: `Set evidence.verify.effectLevel and mergeGovernance.gate.effectLevel to "required" in ${FILE}.`,
    },
  ];
}

const ORDER = ['blocking', 'warning', 'info'] as const;

/** `plans` are the agents that must write a QA plan. */
export function hintsOf(
  matrix: Omit<AgentMatrix, 'hints'>,
  plans: readonly string[],
  computer: Computer,
  hasSetup: boolean,
): Hint[] {
  const hints = [
    ...gateHints(matrix),
    ...reviewHints(matrix, hasSetup),
    ...(matrix.agents.some(({ risks }) => risks.length > 0) ? [SECOND_REVIEW] : []),
    ...qaHints(matrix, plans),
    ...imageHints(matrix),
    ...accessHints(matrix, computer),
    ...budgetHints(matrix),
    ...modelHints(matrix, plans),
    ...limitHints(matrix),
    ...scopeHints(matrix.agents),
  ];
  return ORDER.flatMap((level) => hints.filter((hint) => hint.level === level));
}
