// A QA plan is part of every review request of its pull request, so a plan the router would refuse
// to send is never recorded. The router answers whether it would (`requestObjection`); this module
// only words the answer. No text here ever repeats what matched.
import { requestObjection, type RequestObjection, type ReviewView } from '@temrax/router';

/** An objection to a text, with the place in words a person can find. */
export interface PlacedObjection {
  readonly objection: RequestObjection;
  /** `row B14c (line 43)`, `line 43`, or `several lines together`. */
  readonly place: string;
}

const ROW_ID = /^\s*\|\s*([A-Za-z0-9][A-Za-z0-9._-]{0,15})\s*\|/u;

/** The router's objection to `text` as part of a request bound to `view`, placed; null without one. */
export function placedObjection(view: ReviewView, text: string): PlacedObjection | null {
  const objection = requestObjection(view, text);
  if (objection === null) return null;
  if (objection.line === null) return { objection, place: 'several lines together' };
  const line = text.split(/\r\n|[\n\r\u0085\u2028\u2029]/u)[objection.line - 1] ?? '';
  // The first cell of a table line names the row, unless the match stands in that cell.
  const row = ROW_ID.exec(line)?.[1];
  const named = row !== undefined && requestObjection(view, row) === null;
  return {
    objection,
    place: named ? `row ${row} (line ${objection.line})` : `line ${objection.line}`,
  };
}

const found = ({ objection }: PlacedObjection) =>
  objection.reason === 'raw_diff' ? objection.kind : `text that looks like ${objection.kind}`;

/** What the QA engineer is told once, inside its instruction, before it plans again. */
export function correctionNote(caught: PlacedObjection): string {
  return [
    'Correction',
    `Your earlier plan for this order was not recorded: ${caught.place} held ${found(caught)}.`,
    'A plan that holds such text cannot be sent to a review, also when the value is invented.',
    'Write the whole plan again. Describe such a value in words and quote no part of it.',
  ].join('\n');
}

/** What the caller reads when the corrected plan is caught again. */
export function planRefusal(caught: PlacedObjection): string {
  return (
    `The QA plan held ${found(caught)} again after one correction (${caught.place}). ` +
    'Nothing was recorded, because no review could be sent with it. Run temrax qa again; ' +
    'if it repeats, say in the pull request text that example values are described in words.'
  );
}

/** Where a refused QA request holds what the router refuses: the pull request text is its order. */
export function orderRefusal(caught: PlacedObjection | null): string {
  const base = 'Remove diff headers or key-like strings from the pull request text.';
  return caught === null ? base : `${base} Found: ${found(caught)}, ${caught.place} of that text.`;
}

const PLAN_HEADING = /^QA plan for (.+) \(evidence only\)$/u;

/**
 * Where a refused review request holds what the router refuses: the prompt file that leads the
 * request, or the QA plan of a role that follows its heading. Null when the router has no objection
 * to the request's text.
 */
export function reviewRefusal(
  view: ReviewView,
  request: string,
  promptFile: string,
): string | null {
  const caught = placedObjection(view, request);
  if (caught === null) return null;
  const { line } = caught.objection;
  const lines = request.split(/\r\n|[\n\r\u0085\u2028\u2029]/u);
  if (line === null) return `The review request holds ${found(caught)}, ${caught.place}.`;
  // The prompt file leads the request, so its lines keep their numbers.
  const inFile = placedObjection(view, promptFile);
  if (inFile !== null)
    return `The prompt file holds ${found(inFile)}, ${inFile.place}. Remove it from that file.`;
  for (let heading = line - 1; heading >= 1; heading -= 1) {
    const role = PLAN_HEADING.exec(lines[heading - 1]!)?.[1];
    if (role === undefined) continue;
    // The plan's text starts two lines below its heading.
    const place = caught.place.replace(`line ${line}`, `line ${line - heading - 1}`);
    return (
      `The QA plan for ${role} holds ${found(caught)}, ${place} of the plan. ` +
      'Run temrax qa again for a plan without it.'
    );
  }
  return `The review request holds ${found(caught)}, ${caught.place}.`;
}
