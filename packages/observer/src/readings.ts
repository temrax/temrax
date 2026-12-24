// Two readings of one event: whether a later one says the same as the ones that are held already.
// The collector decides with it what it appends, and `leaveOutKnown` what need not go to it at all.
import type { ObserverEvent } from '@temrax/schema/observer-event';
import { addsFacts, sameContent } from './event-content.ts';
import { filterStored, type FilterSettings } from './filter.ts';

export interface Reading {
  readonly event: ObserverEvent;
  /** The other form in which it can match a later reading, or `null` when there is none. */
  otherForm(): ObserverEvent | null;
}

export const newReading = (event: ObserverEvent): Reading => ({ event, otherForm: () => null });

/**
 * A journal entry matches a reading in the form it was stored in, which the filter wrote once, as it
 * writes every inbox record once; or in the form the current settings keep of it, so that free text
 * switched off since it was written does not make the same reading differ. The filter is not applied
 * twice to the stored form alone: a second pass may rewrite an identifier again.
 */
export function storedReading(event: ObserverEvent, settings: FilterSettings): Reading {
  let form: ObserverEvent | null | undefined;
  return {
    event,
    // The filter is slow, and few entries need this form.
    otherForm() {
      if (form === undefined) {
        const kept = filterStored(event, settings);
        form = kept.status === 'kept' ? kept.event : null;
      }
      return form;
    },
  };
}

/** What an event adds to the readings held under its id. */
export function compareReading(
  prior: readonly Reading[],
  event: ObserverEvent,
): 'same' | 'fuller' | 'different' {
  const isSame = (reading: Reading) => {
    if (sameContent(reading.event, event)) return true;
    const form = reading.otherForm();
    return form !== null && sameContent(form, event);
  };
  const isPoorer = (form: ObserverEvent | null) => form === null || addsFacts(form, event);
  if (!prior.every(isSame)) return 'different';
  return prior.every((reading) => isPoorer(reading.event)) &&
    prior.every((reading) => isPoorer(reading.otherForm()))
    ? 'fuller'
    : 'same';
}
