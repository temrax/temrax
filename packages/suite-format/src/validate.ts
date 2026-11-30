import { isRecord, matchesTaskSchema } from './schema.ts';
import type { SuiteTask } from './types.ts';

export type * from './types.ts';
export type FormatReason = 'invalid_document' | 'unsupported_version' | 'identity_mismatch';

export class FormatRefusal extends Error {
  readonly reason: FormatReason;

  constructor(reason: FormatReason) {
    super(reason);
    this.name = 'FormatRefusal';
    this.reason = reason;
  }
}

function parseDocument(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch (error) {
    if (error instanceof SyntaxError) throw new FormatRefusal('invalid_document');
    throw error;
  }
}

function checkVersion(document: unknown): asserts document is Record<string, unknown> {
  if (!isRecord(document) || !Number.isInteger(document.schemaVersion)) {
    throw new FormatRefusal('invalid_document');
  }
  if (document.schemaVersion !== 1) throw new FormatRefusal('unsupported_version');
}

function checkIdentity({ agent, assessment }: SuiteTask): void {
  if (agent.id !== assessment.id || agent.kind !== assessment.kind) {
    throw new FormatRefusal('identity_mismatch');
  }
  if (assessment.kind === 'DEFINE') {
    if (assessment.ship.agent.id === agent.id) throw new FormatRefusal('identity_mismatch');
    checkIdentity(assessment.ship);
  }
}

// Only the trusted runner holds both JSON documents. Each parse creates an independent agent view.
export function validateTask(agentJson: string, assessmentJson: string): SuiteTask {
  const agent = parseDocument(agentJson);
  const assessment = parseDocument(assessmentJson);
  checkVersion(agent);
  checkVersion(assessment);
  if (assessment.kind === 'DEFINE' && isRecord(assessment.ship)) {
    checkVersion(assessment.ship.agent);
    checkVersion(assessment.ship.assessment);
  }
  const pair = { agent, assessment };
  if (!matchesTaskSchema(pair)) throw new FormatRefusal('invalid_document');
  const task = pair as SuiteTask;
  checkIdentity(task);
  return task;
}
