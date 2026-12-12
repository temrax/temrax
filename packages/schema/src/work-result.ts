import schemaV2 from '../result-v2.schema.json' with { type: 'json' };
import { decodeJsonText, readSchemaVersion, type JsonTextRefusalCode } from './json-text.ts';
import { compileResultSchema } from './schema.ts';
import type { ReportState, Result } from './types.ts';

type Attempt = Result['attempts'][number];

export interface WorkAttempt {
  readonly model: string;
  readonly effort: string;
  readonly channel: 'codex-cli' | 'agy-cli';
  readonly outcome: Attempt['outcome'];
  readonly usage: Attempt['usage'];
  readonly priceCatalog: string | null;
  readonly apiEquivalentCostUsd: number | null;
  readonly amountPaidUsd: null;
}

interface Turn {
  readonly schemaVersion: 2;
  readonly job: string;
  readonly operation: 'work';
  readonly route: 'subscription-only';
  readonly binding: {
    readonly delivery: string;
    readonly base: string;
    readonly head: string;
  };
}

export type WorkResult = Turn &
  (
    | {
        readonly status: 'finished';
        readonly reportState: ReportState;
        readonly worktreeClean: true;
        readonly conversation: string;
        readonly attempts: readonly [WorkAttempt & { readonly outcome: 'completed' }];
      }
    | {
        readonly status: 'blocked';
        readonly reportState: 'blocked';
        readonly cause: string;
        readonly worktreeClean: boolean;
        readonly conversation: string | null;
        readonly attempts: readonly [WorkAttempt];
      }
  );

export class WorkResultRefusal extends Error {
  readonly code: JsonTextRefusalCode;

  constructor(code: JsonTextRefusalCode) {
    super(code);
    this.name = 'WorkResultRefusal';
    this.code = code;
  }
}

const refuse = (code: JsonTextRefusalCode) => new WorkResultRefusal(code);
const matchesWorkResult = compileResultSchema(schemaV2);
const maximumResultBytes = 1024 * 1024;

/** Read one work turn. The version 1 result reader stays separate for its three operations. */
export function parseWorkResult(text: string): WorkResult {
  if (typeof text === 'string' && Buffer.byteLength(text, 'utf8') > maximumResultBytes)
    throw refuse('invalid_document');
  const document = decodeJsonText(text, maximumResultBytes, refuse);
  readSchemaVersion(document, [2], refuse);
  if (!matchesWorkResult(document)) throw refuse('invalid_document');

  const result: WorkResult = JSON.parse(text);
  const { base, head } = result.binding;
  if (base.length !== head.length) throw refuse('invalid_document');
  return result;
}
