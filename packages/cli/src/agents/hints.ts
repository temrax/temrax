// What would stop a review or a QA plan, before the first one runs: the cause in a sentence, the
// product's own code and the next step. Pure.
import { enforcingCovers } from '@temrax/verify';
import { authorLabel, labelOf, providerOf } from './computer.ts';
import type { Computer } from './computer.ts';
import type { Hint, Pairing, AgentEntry, AgentMatrix } from './matrix.ts';

const FILE = 'temrax.config.json';
/** The role of `temrax image check`. It judges pictures, never a change, so no author matters. */
export const IMAGE_ROLE = 'image';
export const LONG_EFFORTS: ReadonlySet<string> = new Set(['xhigh', 'max', 'ultra']);
// What the default of `router.timeoutMs` allows. Reviews at these efforts often need most of it.
export const LONG_REVIEW_MS = 1_800_000;

const unitOf = ({ model, effort }: { readonly model: string; readonly effort: string }) =>
  `${model}:${effort}`;
const listOf = (items: readonly string[]) => [...new Set(items)].join(', ');
const minutesOf = (milliseconds: number) => `${Math.round(milliseconds / 6000) / 10} minutes`;
const writerOf = ({ author }: Pairing) =>
  [authorLabel(author), ...(author.model === null ? [] : [author.model])].join(' ');

function releaseHint(provider: string, operation: string): Pick<Hint, 'cause' | 'next'> {
  return {
    cause: `${labelOf(provider)} may not receive project data for ${operation}, so nothing is sent.`,
    next: `Add ${provider} with the operation "${operation}" to security.providerData in ${FILE}.`,
  };
}

/** `command` makes the author of this pairing known and finds a reviewer. */
function refusalOf(pairing: Pairing, command: string | null): Pick<Hint, 'cause' | 'next'> {
  const { agent, author, code, reviewer } = pairing;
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
];

const writerNameOf = ({ author }: Pairing) =>
  author.provider === null ? undefined : providerOf(author.provider)?.writer;

function reviewHints({ pairings, setup }: Omit<AgentMatrix, 'hints'>): Hint[] {
  // A second review waits for the first one. Its file is not at fault.
  const judged = pairings.filter(({ code }) => code !== 'first_review_missing');
  return [...Map.groupBy(judged, ({ agent }) => agent)].flatMap(([agent, rows]): Hint[] => {
    const stopped = rows.filter(({ code }) => code !== null);
    const commandFor = (row: Pairing) => {
      const writer = writerNameOf(row);
      if (!writer) return null;
      // The list of an author wins over what a setup writes.
      if (row.chosenBy !== null)
        return `temrax agents review --written-by ${row.author.model ?? row.author.provider} --by <another vendor>`;
      const known = rows.filter(({ author }) => author.named).flatMap((r) => writerNameOf(r) ?? []);
      const writers = [...new Set([...known, writer])].join(',');
      const chosen = setup === 'review-and-qa' ? setup : 'review';
      return `temrax agents apply --setup ${chosen} --writers ${writers}`;
    };
    if (stopped.length < rows.length)
      return stopped.map((row) => ({
        level: row.author.named || row.reviewer ? 'warning' : 'info',
        code: row.code,
        ...refusalOf(row, commandFor(row)),
      }));
    const leading =
      LEADING.flatMap((code) => stopped.find((row) => row.code === code) ?? [])[0] ??
      stopped.find(({ author }) => author.named);
    if (leading)
      return [
        { level: 'blocking', code: leading.code, ...refusalOf(leading, commandFor(leading)) },
      ];
    // Reviewers alone: the family that writes has no profile. Temrax never calls that profile.
    return [
      {
        level: 'blocking',
        code: 'author_unknown',
        cause: `Only the reviewers of the agent ${agent} have a profile, so every author is unknown or of their family.`,
        next: `Name who writes here, for example with temrax agents apply --setup ${setup === 'review-and-qa' ? setup : 'review'} --writers claude.`,
      },
    ];
  });
}

function qaHints(matrix: Omit<AgentMatrix, 'hints'>, required: readonly string[]): Hint[] {
  return required.flatMap((agent): Hint[] => {
    const planner = matrix.agents.find((entry) => entry.agent === agent);
    if (planner?.provider !== 'anthropic')
      return [
        {
          level: 'blocking',
          code: 'role_unassigned',
          cause: `The first model of the agent ${agent} must be one of Anthropic. Only those write a QA plan.`,
          next: `Put a profile of the provider anthropic first in the agent ${agent}.`,
        },
      ];
    const share = matrix.shares.find(({ provider }) => provider === planner.provider);
    if (share?.operations.includes('qa')) return [];
    const code = matrix.shares.length > 0 ? 'provider_data_unreleased' : 'provider_data_missing';
    return [{ level: 'blocking', code, ...releaseHint(planner.provider, 'qa') }];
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
      next: `Put a profile of the provider openai first in the role ${IMAGE_ROLE}.`,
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

function accessHint(entry: AgentEntry, computer: Computer, wanted: readonly string[]) {
  const label = labelOf(entry.provider);
  const client = providerOf(entry.provider)?.client;
  switch (entry.access.code) {
    case 'key_missing':
      return {
        cause: `The key ${entry.access.keyName ?? `of ${label}`} is not set on this computer.`,
        next: entry.access.keyName
          ? `Set ${entry.access.keyName} in your shell or in ~/.temrax/keys.env.`
          : `Name the key of ${entry.provider} in credentials.names.`,
      };
    case 'subscription_not_personal':
      return {
        cause: computer.ci
          ? 'This is a CI run, which may not use a subscription.'
          : `This computer is not marked for your ${label} subscription.`,
        next: computer.ci
          ? 'Run the review on your own computer, or pay by API key.'
          : `Run temrax host mark-personal --subscription ${wanted.join(',')} once.`,
      };
    default:
      return client
        ? {
            cause: `${client} was not found on this computer.`,
            next: `Install ${client} and sign in.`,
          }
        : {
            cause: `Temrax has no client for the provider ${entry.provider}.`,
            next: 'Choose a model of OpenAI, Anthropic or Google.',
          };
  }
}

function accessHints(agents: readonly AgentEntry[], computer: Computer): Hint[] {
  const refused = agents.filter(({ access }) => access.code !== null);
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
      cause: `${cause} It stops ${listOf(entries.map(({ agent }) => agent))} here.`,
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

function modelHints({ agents }: Omit<AgentMatrix, 'hints'>): Hint[] {
  const units = [...Map.groupBy(agents, (entry) => unitOf(entry)).values()].map(
    (group) => group[0]!,
  );
  return units.flatMap((entry): Hint[] => {
    if (!entry.priced && entry.provider === 'google')
      return [
        {
          level: 'warning',
          code: 'unsupported_profile',
          cause: `Temrax does not know the model ${entry.model}, and refuses an unknown one of Google.`,
          next: 'Check the name, or choose a model that this version knows.',
        },
      ];
    if (entry.effortAccepted === false)
      return [
        {
          level: 'warning',
          code: 'unsupported_profile',
          cause: `${labelOf(entry.provider)} has no effort "${entry.effort}" for ${entry.model}.`,
          next: `Correct the effort of the profile ${entry.id}.`,
        },
      ];
    if (entry.priced) return [];
    // Without a price the router cannot bound the cost, whatever the budget is.
    const stops = entry.access.payments[0] === 'api';
    return [
      {
        level: 'warning',
        code: stops ? 'budget_exceeded' : null,
        cause: `No price is known for ${entry.model}. Its cost is unknown, not zero.${stops ? ' Over an API key its jobs do not start.' : ''}`,
        next: stops
          ? 'Pay by subscription, or choose a model with a known price.'
          : 'Nothing to do. A later version of Temrax can bring the price.',
      },
    ];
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
): Hint[] {
  const hints = [
    ...gateHints(matrix),
    ...reviewHints(matrix),
    ...qaHints(matrix, plans),
    ...imageHints(matrix),
    ...accessHints(matrix.agents, computer),
    ...budgetHints(matrix),
    ...modelHints(matrix),
    ...limitHints(matrix),
    ...scopeHints(matrix.agents),
  ];
  return ORDER.flatMap((level) => hints.filter((hint) => hint.level === level));
}
