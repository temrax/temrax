import schemaV1 from '../slot-state-v1.schema.json' with { type: 'json' };
import { compileResultSchema } from './schema.ts';
import { decodeJsonText, isUtcTimestamp, readSchemaVersion } from './json-text.ts';
import { SlotStateRefusal, type SlotState } from './slot-state-types.ts';

export * from './slot-state-types.ts';

const matchesV1 = compileResultSchema(schemaV1);
const maximumStateLength = 1024 * 1024;
const refuse = (code: SlotStateRefusal['code']) => new SlotStateRefusal(code);

function invalidUnless(condition: boolean): void {
  if (!condition) throw new SlotStateRefusal('invalid_document');
}

function unique(values: readonly unknown[]): boolean {
  return new Set(values).size === values.length;
}

// Rules the JSON Schema cannot state: calendar timestamps, unique identities, the exclusion of
// load holds and the window, and a strict arrival order that never runs ahead of the revision.
function checkSemantics(state: SlotState): void {
  const holds = [...state.load, ...(state.window === null ? [] : [state.window])];
  const timestamps = [
    ...holds.flatMap((hold) => [
      hold.acquiredAt,
      hold.deadline,
      ...(hold.cancel === null ? [] : [hold.cancel.requestedAt]),
    ]),
    ...state.waiting.flatMap((contender) => [contender.arrivedAt, contender.deadline]),
    ...state.reaped.map((entry) => entry.reapedAt),
  ];
  invalidUnless(timestamps.every(isUtcTimestamp));
  invalidUnless(
    unique([
      ...holds.map((hold) => hold.acquisition),
      ...state.waiting.map((contender) => contender.acquisition),
      ...state.reaped.map((entry) => entry.acquisition),
    ]),
  );
  invalidUnless(unique(state.load.flatMap((hold) => hold.slots)));
  invalidUnless(state.window === null || state.load.length === 0);
  for (const hold of holds) invalidUnless(unique(hold.leases.map((lease) => lease.resource)));
  let previous = -1;
  for (const contender of state.waiting) {
    invalidUnless(contender.arrival > previous && contender.arrival <= state.revision);
    previous = contender.arrival;
  }
}

/** Reads one slot-state record exactly; anything else refuses and is never read as empty. */
export function parseSlotState(text: string): SlotState {
  const document = decodeJsonText(text, maximumStateLength, refuse);
  readSchemaVersion(document, [1], refuse);
  if (!matchesV1(document)) throw new SlotStateRefusal('invalid_document');
  const state: SlotState = JSON.parse(text);
  checkSemantics(state);
  return state;
}
