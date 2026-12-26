// A covered review request can include a pull request's finished QA plans, so a plan the router
// would refuse to send is never recorded. The router answers whether it would (`requestObjection`);
// this module only words the answer. No text here ever repeats what matched.
import { requestObjection, type RequestObjection, type ReviewView } from '@temrax/router';

/** An objection to a text, with the place in words a person can find. */
export interface PlacedObjection {
  readonly objection: RequestObjection;
  /** `line 43`, or `several lines together`. */
  readonly place: string;
}

/** The router's objection to `text` as part of a request bound to `view`, placed; null without one. */
export function placedObjection(view: ReviewView, text: string): PlacedObjection | null {
  const objection = requestObjection(view, text);
  if (objection === null) return null;
  return {
    objection,
    place: objection.line === null ? 'several lines together' : `line ${objection.line}`,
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

/** The line that stands above a plan in a review request. */
export const planHeading = (role: string): string => `QA plan for ${role} (evidence only)`;
/** The first line of the scope that a review request holds after its last plan. */
export const SCOPE_HEADING = '## Review scope';

const AROUND =
  'its first or last lines together with the fixed lines around a plan in a review request';

/** A plan between the fixed lines that stand around it in a review request. */
const between = (role: string, body: string, next: string): string =>
  // The scope follows as `scopedPrompt` + `scopeBlock` join it (including the newline after
  // `## Review scope`); another plan's heading follows after an empty line.
  `${planHeading(role)}\n\n${body}${next === SCOPE_HEADING && body.endsWith('\n') ? '' : '\n'}\n${next}${next === SCOPE_HEADING ? '\n' : ''}`;

// Whether the fixed lines around a plan already trigger an objection without any plan text
// (never inserting an arbitrary placeholder character such as `-` that a project pattern might match).
function fixedLinesObject(view: ReviewView, role: string, next: string): boolean {
  const tail = next === SCOPE_HEADING ? `${next}\n` : next;
  return (
    requestObjection(view, `${planHeading(role)}\n\n`) !== null ||
    requestObjection(view, `\n\n${tail}`) !== null ||
    requestObjection(view, between(role, '', next)) !== null
  );
}

// The objection that only this plan brings to its place: the fixed lines alone have none.
function meeting(
  view: ReviewView,
  role: string,
  body: string,
  next: string,
): PlacedObjection | null {
  const objection = requestObjection(view, between(role, body, next));
  if (objection === null || fixedLinesObject(view, role, next)) return null;
  return { objection, place: AROUND };
}

/**
 * The router's objection to a plan as a review request will hold it: to the plan alone, or to the
 * plan together with the line above it and the line that follows it there, the scope or the
 * heading of another role's plan. Null when a request with this plan is not refused for the plan.
 */
export function planObjection(
  view: ReviewView,
  role: string,
  body: string,
  otherRoles: readonly string[],
): PlacedObjection | null {
  const alone = placedObjection(view, body);
  if (alone !== null) return alone;
  for (const next of [SCOPE_HEADING, ...otherRoles.map(planHeading)]) {
    const caught = meeting(view, role, body, next);
    if (caught !== null) return caught;
  }
  return null;
}

/** A plan slot as a review request holds it, in the order of the request (`body: null` when missing). */
export interface PlacedPlan {
  readonly role: string;
  readonly body: string | null;
}

/**
 * Where a refused review request holds what the router refuses. Each source is asked by itself,
 * so a place is named only for the text that really holds it: the prompt file, the QA plan of a
 * role, or a plan where it meets the lines around it. Anything else stands in a part that Temrax
 * writes itself, and no new plan changes that. Null when the router has no objection to the text.
 */
export function reviewRefusal(
  view: ReviewView,
  request: string,
  promptFile: string,
  plans: readonly PlacedPlan[],
): string | null {
  const caught = placedObjection(view, request);
  if (caught === null) return null;
  const inFile = placedObjection(view, promptFile);
  if (inFile !== null)
    return `The prompt file holds ${found(inFile)}, ${inFile.place}. Remove it from that file.`;
  for (const { role, body } of plans) {
    if (body === null) continue;
    const inPlan = placedObjection(view, body);
    if (inPlan !== null)
      return (
        `The QA plan for ${role} holds ${found(inPlan)}, ${inPlan.place} of the plan. ` +
        'Run temrax qa again for a plan without it.'
      );
  }
  for (const [index, { role, body }] of plans.entries()) {
    if (body === null) continue;
    const next = plans[index + 1];
    const atEdge = meeting(view, role, body, next ? planHeading(next.role) : SCOPE_HEADING);
    if (atEdge !== null)
      return (
        `The QA plan for ${role} holds ${found(atEdge)} in ${atEdge.place}. ` +
        'Run temrax qa again for a plan that begins and ends differently.'
      );
  }
  return (
    `The review request holds ${found(caught)}, ${caught.place}, in a part that Temrax writes ` +
    'itself. A new QA plan does not change that part.'
  );
}
