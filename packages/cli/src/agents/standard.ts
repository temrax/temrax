import type { ClientAgent } from '@temrax/core/config';
import { bundledCatalog } from '@temrax/pricing';
import { shellWord } from '../shell-word.ts';
import type { Computer } from './computer.ts';
import { effortsOf } from './matrix.ts';
import type { Lists } from './selection.ts';
import type { CellEdit } from './set.ts';

type Client = ClientAgent['client'];
type Template = {
  readonly agent: string;
  readonly choices: Partial<Record<Client, readonly string[]>>;
};

const clients = [
  ['claude-code', 'claude', 'anthropic'],
  ['codex', 'codex', 'openai'],
  ['antigravity', 'agy', 'google'],
] as const;

const planning = ['claude-fable-5-2:high'];
const design = ['gpt-6.3-astra:xhigh'];
const building = ['claude-opus-5-6:high'];
const implementation = ['gpt-6.3-astra:high'];
const advice = ['gemini-4-carbon:high'];
const risk = ['gemini-4-neon:xhigh'];
const support = ['gpt-6.1-sol:medium'];

// Empty places are deliberate. Never substitute a model from another column.
const standard: readonly Template[] = [
  { agent: 'architect', choices: { 'claude-code': planning, codex: design, antigravity: risk } },
  {
    agent: 'define-author',
    choices: { 'claude-code': planning, codex: design, antigravity: advice },
  },
  {
    agent: 'implementer',
    choices: {
      'claude-code': building,
      codex: implementation,
      antigravity: ['gemini-4-neon:high'],
    },
  },
  {
    agent: 'implementer-risk',
    choices: { 'claude-code': building, codex: implementation, antigravity: risk },
  },
  {
    agent: 'implementer-protective',
    choices: { 'claude-code': ['claude-opus-5-6:xhigh'], codex: implementation, antigravity: risk },
  },
  {
    agent: 'implementer-mechanical',
    choices: {
      'claude-code': ['claude-sonnet-5-6:high'],
      codex: ['gpt-6.3-astra:medium'],
      antigravity: ['gemini-4-neon:medium'],
    },
  },
  { agent: 'advisor-risk', choices: { antigravity: advice } },
  { agent: 'advisor-protective', choices: { 'claude-code': planning, antigravity: advice } },
  { agent: 'co-author-protective', choices: { antigravity: advice } },
  {
    agent: 'helper',
    choices: {
      'claude-code': ['caller', 'claude-sonnet-5-6:high', 'claude-haiku-5-5:low'],
      codex: support,
      antigravity: ['gemini-helium:high'],
    },
  },
  { agent: 'runner', choices: { codex: support, antigravity: ['gemini-helium:low'] } },
];

interface StandardInput {
  readonly foundClients: Computer['clients'];
  readonly existingAgents: readonly Pick<ClientAgent, 'agent' | 'client'>[];
  readonly routedRoles: readonly string[];
  /** An empty list means this client offered none. Only absent lists use catalog names. */
  readonly lists?: Lists;
}

/** The command and the page use the same additions. Never expand a user's own role. */
export function standardPlan(input: StandardInput) {
  const skipped: { agent: string; client: Client; unavailable: string }[] = [];
  const occupied = new Set([
    ...input.routedRoles,
    ...input.existingAgents.map(({ agent }) => agent),
  ]);
  const edits: CellEdit[] = [];
  for (const { agent, choices } of standard) {
    if (occupied.has(agent)) continue;
    for (const [client, program, provider] of clients) {
      const tokens = choices[client];
      if (!tokens || !input.foundClients[program]) continue;
      const list = input.lists?.[client];
      const models = tokens.filter((token) => token !== 'caller');
      const unavailable = models.find((token) => {
        const colon = token.lastIndexOf(':');
        const name = token.slice(0, colon);
        if (list ? !list.names.includes(name) : bundledCatalog.models[name]?.provider !== provider)
          return true;
        const efforts = list?.efforts[name] ?? effortsOf(provider, name, 'subscription');
        return efforts !== null && !efforts.includes(token.slice(colon + 1));
      });
      if (unavailable) {
        skipped.push({ agent, client, unavailable });
      } else {
        edits.push({
          agent,
          client,
          models,
          callerModel: tokens.includes('caller'),
          remove: false,
        });
      }
    }
  }
  return { edits, skipped };
}

export function standardClientEdits(input: StandardInput) {
  return standardPlan(input).edits;
}

/** Keep a configured name intact. Offer just one missing client cell as an explicit edit. */
export function skippedClientHint(input: StandardInput): string | undefined {
  if (!input.existingAgents.length) return;
  const missing = standardClientEdits({ ...input, existingAgents: [] }).filter(
    ({ agent, client }) => {
      const configured = input.existingAgents.filter((entry) => entry.agent === agent);
      return configured.length && !configured.some((entry) => entry.client === client);
    },
  );
  const first = missing[0];
  if (!first?.client) return;
  const names = [...new Set(missing.map(({ agent }) => agent))].join(', ');
  const tokens = first.callerModel ? ['caller', ...first.models] : first.models;
  const models = shellWord(tokens.join(','));
  if (!models) return;
  return `Skipped other clients for names already configured here: ${names}. To add one cell, run temrax agents set --agent ${first.agent} --client ${first.client} --models ${models}`;
}

// A QA assignment alone would not configure the required paths.
export const optionalRouterAgents = [
  {
    agent: 'qa-engineer',
    description:
      'With review-and-qa, Anthropic receives the task and permitted base files for the plan. Each reviewer’s provider receives permitted base and candidate files through security.providerData. The default reviewers depend on who writes the change (OpenAI for Claude Code, Anthropic for Codex). Delivery waits for review and a plan on the required paths. Both use subscription or API credit.',
    guide:
      'See “temrax agents apply” in the CLI README for review-and-qa, or “temrax qa” for a plan alone. QA uses the rules on the default branch.',
  },
  {
    agent: 'image-checker',
    model: 'gpt-6.1-terra:max',
    description:
      'An image check sends the selected pictures and questions, uses subscription or API credit and waits for the answer.',
  },
  {
    agent: 'harness-architect',
    model: 'claude-fable-5-2:xhigh',
    description:
      'This command permits Anthropic to receive base and candidate files for review through security.providerData. A harness request uses subscription or API credit. Only the requested job waits for the answer.',
  },
] as const;
