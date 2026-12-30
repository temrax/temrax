// Closed local-service action handler for live UI configuration saves.
// Accepts ONLY structured, whitelisted actions targeting `temrax.config.json` in the fixed checkout
// of the live `temrax ui` session, executes the exact same functions, checks, and `--expect`
// fingerprint rules as `temrax agents set`, `temrax agents apply`, and `temrax agents review`,
// enforces explicit confirmation before ending a review or granting new provider data releases,
// and never runs Git writes, shell commands, or arbitrary paths.
import { formatAgentWriteRefusal } from '../agents.ts';
import { executeApplyAgents } from '../agents/apply.ts';
import { executeSetAgents } from '../agents/set.ts';
import type { AgentWriteOutcome, DeliveryStep, Notice } from '../agents/text.ts';
import { executeReviewAgents } from '../agents/written-by.ts';
import type { Host } from '../host.ts';
import { CliRefusal } from '../outcome.ts';

const FINGERPRINT = /^[0-9a-f]{12}$/u;
const MAX_ITEMS = 100;

const SET_KEYS = new Set([
  'kind',
  'expect',
  'confirmed',
  'edits',
  'pay',
  'budget',
  'atBudget',
  'timeoutMinutes',
  'shares',
  'image',
  'merge',
  'collectAfterDelivery',
]);
const CELL_EDIT_KEYS = new Set(['agent', 'client', 'remove', 'callerModel', 'models']);
const SHARE_EDIT_KEYS = new Set(['provider', 'remove', 'operations', 'sides', 'attachments']);
const APPLY_KEYS = new Set([
  'kind',
  'expect',
  'confirmed',
  'setup',
  'writers',
  'reviewers',
  'qa',
  'image',
  'scope',
  'pay',
]);
const REVIEW_KEYS = new Set(['kind', 'expect', 'confirmed', 'rows']);
const REVIEW_ROW_KEYS = new Set(['writtenBy', 'by', 'second']);

export interface SaveActionTarget {
  readonly repository: string;
  readonly git: string;
  readonly host: Host;
}

export type SaveActionResponse =
  | {
      readonly status: 200;
      readonly body: {
        readonly ok: true;
        readonly changed: boolean;
        readonly fingerprint: string;
        readonly changes: readonly string[];
        readonly notices: readonly Notice[];
        readonly inEffect: boolean;
        readonly delivery: readonly string[];
        readonly deliverySteps: readonly DeliveryStep[];
        readonly output: string;
      };
    }
  | {
      readonly status: 409;
      readonly body: {
        readonly ok: false;
        readonly code: 'confirmation_required';
        readonly message: string;
        readonly warnings: readonly string[];
      };
    }
  | {
      readonly status: 400 | 409;
      readonly body: {
        readonly ok: false;
        readonly code: string;
        readonly message: string;
      };
    };

function plainObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new CliRefusal('invalid_option', `${label} must be a JSON object.`);
  return value as Record<string, unknown>;
}

function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw new CliRefusal('invalid_option', `${label} has unknown field.`);
  }
}

function nonOptionString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.startsWith('-'))
    throw new CliRefusal('invalid_option', `${label} must be a valid string.`);
  return value;
}

function stringList(value: unknown, label: string, max = MAX_ITEMS): string[] {
  if (!Array.isArray(value) || value.length > max)
    throw new CliRefusal('invalid_option', `${label} must be a bounded list.`);
  return value.map((item) => nonOptionString(item, label));
}

function expectOf(body: Record<string, unknown>): string {
  const value = body.expect;
  if (value === undefined) throw new CliRefusal('missing_option', 'option --expect is required');
  if (typeof value !== 'string' || !FINGERPRINT.test(value))
    throw new CliRefusal(
      'invalid_option',
      'option --expect takes the 12-character fingerprint that temrax agents shows',
    );
  return value;
}

function confirmedOf(body: Record<string, unknown>): boolean {
  if (body.confirmed === undefined) return false;
  if (typeof body.confirmed !== 'boolean')
    throw new CliRefusal('invalid_option', 'confirmed must be true or false.');
  return body.confirmed;
}

function buildSetArgv(body: Record<string, unknown>, target: SaveActionTarget): string[] {
  rejectUnknownKeys(body, SET_KEYS, 'agents set request');
  const argv: string[] = [];

  if (body.edits !== undefined) {
    if (!Array.isArray(body.edits) || body.edits.length > MAX_ITEMS)
      throw new CliRefusal('invalid_option', 'edits must be a bounded list.');
    for (const raw of body.edits) {
      const edit = plainObject(raw, 'edit');
      rejectUnknownKeys(edit, CELL_EDIT_KEYS, 'edit');
      argv.push('--agent', nonOptionString(edit.agent, 'agent'));
      if (edit.client !== undefined && edit.client !== null)
        argv.push('--client', nonOptionString(edit.client, 'client'));
      if (edit.remove !== undefined && typeof edit.remove !== 'boolean')
        throw new CliRefusal('invalid_option', 'remove must be true or false.');
      if (edit.callerModel !== undefined && typeof edit.callerModel !== 'boolean')
        throw new CliRefusal('invalid_option', 'callerModel must be true or false.');
      if (edit.remove === true) {
        if (edit.models !== undefined || edit.callerModel === true)
          throw new CliRefusal(
            'invalid_option',
            'use either --models or --remove for an agent, not both',
          );
        argv.push('--remove');
      } else {
        const models = edit.models === undefined ? [] : stringList(edit.models, 'models');
        const tokens = [...(edit.callerModel === true ? ['caller'] : []), ...models];
        if (tokens.length === 0)
          throw new CliRefusal('invalid_option', 'models must hold at least one entry.');
        argv.push('--models', tokens.join(','));
      }
    }
  }

  if (body.pay !== undefined) argv.push('--pay', nonOptionString(body.pay, 'pay'));
  if (body.budget !== undefined) {
    if (typeof body.budget !== 'number' || !Number.isFinite(body.budget) || body.budget < 0)
      throw new CliRefusal('invalid_option', 'option --budget takes a non-negative USD number');
    // Match `rtBudgetValue(amount)` in `page/router.js`: decimal notation, never scientific (`1e-7`).
    argv.push(
      '--budget',
      body.budget.toLocaleString('en-US', { useGrouping: false, maximumSignificantDigits: 17 }),
    );
  }
  if (body.atBudget !== undefined)
    argv.push('--at-budget', nonOptionString(body.atBudget, 'atBudget'));
  if (body.timeoutMinutes !== undefined) {
    if (
      typeof body.timeoutMinutes !== 'number' ||
      !Number.isSafeInteger(body.timeoutMinutes) ||
      body.timeoutMinutes < 1
    )
      throw new CliRefusal('invalid_option', 'option --timeout takes a whole number of minutes');
    argv.push('--timeout', String(body.timeoutMinutes));
  }

  if (body.shares !== undefined) {
    if (!Array.isArray(body.shares) || body.shares.length > 10)
      throw new CliRefusal('invalid_option', 'shares must be a bounded list.');
    for (const raw of body.shares) {
      const share = plainObject(raw, 'share');
      rejectUnknownKeys(share, SHARE_EDIT_KEYS, 'share');
      const provider = nonOptionString(share.provider, 'provider');
      if (share.remove !== undefined && typeof share.remove !== 'boolean')
        throw new CliRefusal('invalid_option', 'share.remove must be true or false.');
      if (share.remove === true) {
        argv.push('--share', `${provider}:none`);
      } else {
        const operations = stringList(share.operations, 'operations', 10);
        const sides = stringList(share.sides, 'sides', 4);
        if (operations.length === 0 || sides.length === 0)
          throw new CliRefusal('invalid_option', 'share needs operations and sides.');
        if (share.attachments !== undefined && typeof share.attachments !== 'boolean')
          throw new CliRefusal('invalid_option', 'attachments must be true or false.');
        const flag = share.attachments === true ? 'attachments' : 'no-attachments';
        argv.push('--share', `${provider}:${operations.join(',')}:${sides.join(',')}:${flag}`);
      }
    }
  }

  if (body.image !== undefined) argv.push('--image', nonOptionString(body.image, 'image'));
  if (body.merge !== undefined) argv.push('--merge', nonOptionString(body.merge, 'merge'));
  if (body.collectAfterDelivery !== undefined) {
    if (typeof body.collectAfterDelivery !== 'boolean')
      throw new CliRefusal('invalid_option', 'collectAfterDelivery must be true or false.');
    argv.push('--collect-after-delivery', body.collectAfterDelivery ? 'on' : 'off');
  }

  argv.push('--expect', expectOf(body), '--repository', target.repository, '--git', target.git);
  return argv;
}

function buildApplyArgv(body: Record<string, unknown>, target: SaveActionTarget): string[] {
  rejectUnknownKeys(body, APPLY_KEYS, 'agents apply request');
  const argv: string[] = ['--setup', nonOptionString(body.setup, 'setup')];
  if (body.writers !== undefined) {
    const writers = stringList(body.writers, 'writers', 10);
    if (writers.length > 0) argv.push('--writers', writers.join(','));
  }
  if (body.reviewers !== undefined) {
    const reviewers = stringList(body.reviewers, 'reviewers');
    if (reviewers.length > 0) argv.push('--reviewers', reviewers.join(','));
  }
  if (body.qa !== undefined) argv.push('--qa', nonOptionString(body.qa, 'qa'));
  if (body.image !== undefined) argv.push('--image', nonOptionString(body.image, 'image'));
  if (body.scope !== undefined) {
    if (typeof body.scope === 'string') {
      argv.push('--scope', nonOptionString(body.scope, 'scope'));
    } else {
      const paths = stringList(body.scope, 'scope');
      if (paths.length === 0)
        throw new CliRefusal('invalid_option', 'scope must hold at least one path.');
      argv.push('--scope', paths.join(','));
    }
  }
  if (body.pay !== undefined) argv.push('--pay', nonOptionString(body.pay, 'pay'));
  argv.push('--expect', expectOf(body), '--repository', target.repository, '--git', target.git);
  return argv;
}

function buildReviewArgv(body: Record<string, unknown>, target: SaveActionTarget): string[] {
  rejectUnknownKeys(body, REVIEW_KEYS, 'agents review request');
  if (!Array.isArray(body.rows) || body.rows.length === 0 || body.rows.length > MAX_ITEMS)
    throw new CliRefusal('invalid_option', 'rows must be a non-empty bounded list.');
  const argv: string[] = [];
  for (const raw of body.rows) {
    const row = plainObject(raw, 'review row');
    rejectUnknownKeys(row, REVIEW_ROW_KEYS, 'review row');
    const writtenBy = nonOptionString(row.writtenBy, 'writtenBy');
    const by = stringList(row.by, 'by');
    if (by.length === 0) throw new CliRefusal('invalid_option', 'by must hold at least one entry.');
    argv.push('--written-by', writtenBy, '--by', by.join(','));
    if (row.second !== undefined && row.second !== null) {
      const second = stringList(row.second, 'second');
      if (second.length > 0) argv.push('--second', second.join(','));
    }
  }
  argv.push('--expect', expectOf(body), '--repository', target.repository, '--git', target.git);
  return argv;
}

function toResponse(outcome: AgentWriteOutcome): SaveActionResponse {
  if (outcome.status === 'confirmation_required') {
    return {
      status: 409,
      body: {
        ok: false,
        code: 'confirmation_required',
        message: 'Confirm this change before saving.',
        warnings: outcome.warnings,
      },
    };
  }
  return {
    status: 200,
    body: {
      ok: true,
      changed: outcome.changed,
      fingerprint: outcome.fingerprint,
      changes: outcome.changes,
      notices: outcome.notices,
      inEffect: outcome.inEffect,
      delivery: outcome.delivery,
      deliverySteps: outcome.deliverySteps,
      output: outcome.output,
    },
  };
}

/**
 * Executes one closed configuration save action against the fixed checkout of a live `temrax ui`
 * session. Uses the exact same reader, checks, `--expect` fingerprint, and file writer as the CLI.
 */
export async function handleAgentSaveAction(
  payload: unknown,
  target: SaveActionTarget,
): Promise<SaveActionResponse> {
  let actionKind: 'set' | 'apply' | 'review' | null = null;
  try {
    const body = plainObject(payload, 'request');
    const kind = body.kind;
    if (kind !== 'set' && kind !== 'apply' && kind !== 'review')
      throw new CliRefusal('invalid_option', 'action kind must be set, apply or review.');
    actionKind = kind;
    const confirmed = confirmedOf(body);
    const silentHost: Host = { ...target.host, write: () => {} };

    const outcome =
      kind === 'set'
        ? await executeSetAgents(buildSetArgv(body, target), silentHost, {
            confirmed,
            localModelsOnly: true,
            requireLock: true,
          })
        : kind === 'apply'
          ? await executeApplyAgents(buildApplyArgv(body, target), silentHost, {
              confirmed,
              requireLock: true,
            })
          : await executeReviewAgents(buildReviewArgv(body, target), silentHost, {
              confirmed,
              requireLock: true,
            });

    return toResponse(outcome);
  } catch (error) {
    if (error instanceof CliRefusal) {
      const formatted = actionKind ? formatAgentWriteRefusal(actionKind, error) : error;
      const message =
        formatted.code === 'config_changed'
          ? 'temrax.config.json changed on disk since you opened this page. Nothing was written. Review the updated settings below and click Save again.'
          : formatted.message;
      return {
        status: formatted.code === 'config_changed' || formatted.code === 'busy' ? 409 : 400,
        body: { ok: false, code: formatted.code, message },
      };
    }
    throw error;
  }
}
