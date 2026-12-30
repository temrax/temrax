// Closed local-service action handler for personal API key entry and removal on the live UI page.
// Routes personal API key entry and removal through the exact same validation, vendor check,
// and `~/.temrax/keys.env` writer as `temrax keys set` and `temrax keys remove`. Never returns,
// logs, or persists any key value, substring, or length. Tracks live-session `"works"` status
// strictly in memory for the lifetime of the running interactive `temrax ui` process.
import { CREDENTIAL_NAME, isCiEnvironment } from '@temrax/router';
import { startedByClient } from '@temrax/telemetry';
import type { Host } from '../host.ts';
import { removePersonalKey, storePersonalKey } from '../keys-command.ts';
import { CliRefusal } from '../outcome.ts';
import type { VerifiedKeyStore } from './verified-keys.ts';

const SET_KEYS = new Set(['kind', 'vendor', 'expectedName', 'key', 'check']);
const REMOVE_KEYS = new Set(['kind', 'vendor', 'expectedName']);

export interface KeyActionTarget {
  readonly repository: string | null;
  readonly host: Host;
  /** Live-session-only RAM store binding "works" to the exact checked key value. */
  readonly verifiedKeys: VerifiedKeyStore;
}

export type KeyActionResponse =
  | {
      readonly status: 200;
      readonly body: {
        readonly ok: true;
        readonly vendor: string;
        readonly name: string;
        readonly state: 'works' | 'set' | 'not_set';
        readonly environmentOverrides: boolean;
        readonly message: string;
      };
    }
  | {
      readonly status: 400 | 403 | 409 | 422;
      readonly body: {
        readonly ok: false;
        readonly code: string;
        readonly message: string;
      };
    };

function plainObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new CliRefusal('invalid_option', 'Request body must be a JSON object.');
  return value as Record<string, unknown>;
}

function rejectUnknownKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(record)) {
    // Never echo unknown field names in case a caller placed a key value in a property name.
    if (!allowed.has(key))
      throw new CliRefusal('invalid_option', 'Request holds an unknown field.');
  }
}

function isUnattendedSession(environment: Host['environment']): boolean {
  return (
    isCiEnvironment(environment) ||
    startedByClient(environment) ||
    Boolean(environment.CODEX_SANDBOX) ||
    Boolean(environment.SSH_CLIENT || environment.SSH_CONNECTION || environment.SSH_TTY)
  );
}

/**
 * Handles one closed personal key action (`set` or `remove`) for the live interactive `temrax ui`
 * service. The key value never leaves the local process except to the vendor's fixed check endpoint
 * (without redirects) and into `~/.temrax/keys.env`.
 */
export async function handleKeyAction(
  payload: unknown,
  target: KeyActionTarget,
): Promise<KeyActionResponse> {
  try {
    if (isUnattendedSession(target.host.environment)) {
      throw new CliRefusal(
        'terminal_required',
        'Personal keys can only be entered or removed in a local interactive session. Run temrax keys in your own terminal instead.',
      );
    }
    const body = plainObject(payload);
    const kind = body.kind;
    if (kind !== 'set' && kind !== 'remove')
      throw new CliRefusal('invalid_option', 'Key action must be set or remove.');

    if (kind === 'remove') {
      rejectUnknownKeys(body, REMOVE_KEYS);
      if (typeof body.vendor !== 'string')
        throw new CliRefusal('invalid_option', 'Name the vendor: anthropic, google, openai.');
      if (typeof body.expectedName !== 'string' || !CREDENTIAL_NAME.test(body.expectedName))
        throw new CliRefusal('invalid_option', 'expectedName must be a valid TEMRAX_ key name.');
      const outcome = await removePersonalKey({
        vendor: body.vendor,
        expectedName: body.expectedName,
        repository: target.repository,
        host: target.host,
      });
      target.verifiedKeys.forget(outcome.name);
      return {
        status: 200,
        body: {
          ok: true,
          vendor: outcome.vendor,
          name: outcome.name,
          state: outcome.environmentOverrides ? 'set' : 'not_set',
          environmentOverrides: outcome.environmentOverrides,
          message: outcome.lines.join('\n'),
        },
      };
    }

    rejectUnknownKeys(body, SET_KEYS);
    if (typeof body.vendor !== 'string')
      throw new CliRefusal('invalid_option', 'Name the vendor: anthropic, google, openai.');
    if (typeof body.expectedName !== 'string' || !CREDENTIAL_NAME.test(body.expectedName))
      throw new CliRefusal('invalid_option', 'expectedName must be a valid TEMRAX_ key name.');
    if (typeof body.key !== 'string' || body.key === '')
      throw new CliRefusal(
        'key_missing',
        'No key was entered, so nothing was stored. Paste your API key into the field and try again.',
      );
    if (body.check !== undefined && typeof body.check !== 'boolean')
      throw new CliRefusal('invalid_option', 'check must be true or false.');

    const outcome = await storePersonalKey({
      vendor: body.vendor,
      value: body.key,
      check: body.check,
      expectedName: body.expectedName,
      repository: target.repository,
      host: target.host,
    });
    if (outcome.status === 'refused') {
      const firstLine =
        outcome.lines[0] ?? 'Not connected: the vendor refused this key. No key was stored.';
      return {
        status: 422,
        body: {
          ok: false,
          code: 'key_refused',
          message: [
            firstLine,
            'Copy the whole key again. A key with limited rights may still work: allow it to list models, or click "Save without checking".',
          ].join('\n'),
        },
      };
    }
    if (outcome.status === 'works' && !outcome.environmentOverrides)
      target.verifiedKeys.remember(outcome.vendor, outcome.name, body.key);
    else target.verifiedKeys.forget(outcome.name);
    return {
      status: 200,
      body: {
        ok: true,
        vendor: outcome.vendor,
        name: outcome.name,
        state: outcome.status,
        environmentOverrides: outcome.environmentOverrides,
        message: outcome.lines.join('\n'),
      },
    };
  } catch (error) {
    if (error instanceof CliRefusal) {
      const status =
        error.code === 'terminal_required' ? 403 : error.code === 'key_name_changed' ? 409 : 400;
      return {
        status,
        body: { ok: false, code: error.code, message: error.message },
      };
    }
    throw error;
  }
}
