import type { ClientAgent } from '@temrax/core/config';
import { bundledCatalog } from '@temrax/pricing';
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
  const skipped: { agent: string; client: Client; unavailable: string; command: string }[] = [];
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
        const command = `temrax agents set --agent ${agent} --client ${client} --models ${tokens.join(',')}`;
        skipped.push({ agent, client, unavailable, command });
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

// These assignments always need a separate decision. An assignment alone
// neither releases project data nor adds a delivery requirement.
export const optionalRouterAgents = [
  {
    agent: 'qa-engineer',
    model: 'claude-opus-5-6:max',
    description:
      'A QA plan sends the permitted project files and task to Anthropic and uses subscription or API credit. Delivery waits for the plan only where QA is required.',
  },
  {
    agent: 'image-checker',
    model: 'gpt-6.1-terra:max',
    description:
      'An image check sends the selected pictures and questions to OpenAI and uses subscription or API credit. The check waits for the answer.',
  },
  {
    agent: 'harness-architect',
    model: 'claude-fable-5-2:xhigh',
    description:
      'A harness request sends the prompt and permitted project files to Anthropic and uses subscription or API credit. Only the requested job waits for the answer.',
  },
] as const;
