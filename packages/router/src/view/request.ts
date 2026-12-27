import { RouterRefusal } from '../refusal.ts';
import { OPERATIONS } from '../types.ts';
import type { Operation } from '../types.ts';
import type { WithheldReason } from './release-rules.ts';
import { baseOnlyView, deepFreeze, isIntactView, rulesOf, sha256, viewItems } from './view.ts';
import type { ReviewView } from './view.ts';
import { bindPictures, type Picture } from './pictures.ts';

export interface Attachment {
  readonly name: string;
  readonly text: string;
}

export interface BoundOmission {
  readonly item: string;
  readonly reason: WithheldReason;
  readonly requiredForOperation: boolean;
}

// The part of the result binding the router owns. The digest of the retained original diff is the
// caller's, who keeps that diff; the router never holds or sends a raw diff.
export interface ViewBinding {
  readonly format: 'evidence-bytes-v1';
  readonly base: string;
  readonly candidate: string;
  readonly viewSha256: string;
  readonly requestSha256: string;
  readonly attachments: readonly string[];
  readonly omissions: readonly BoundOmission[];
}

export interface BoundRequest {
  readonly operation: Operation;
  readonly view: ReviewView;
  // The exact text every attempt of the job sends.
  readonly text: string;
  readonly system?: string;
  readonly binding: ViewBinding;
  readonly imageCheck?: { readonly pictures: readonly Picture[]; readonly count: number };
}

export interface RequestInput {
  readonly operation: Operation;
  readonly prompt: string;
  /** Length of the trusted QA role at the start of the bound prompt. */
  readonly systemLength?: number;
  readonly attachments?: readonly Attachment[];
  readonly imageCheck?: { readonly pictures: readonly Uint8Array[]; readonly count: number };
  // Items (`base:<path>`, `candidate:<path>`) the operation needs; an omitted one refuses the job.
  readonly required?: readonly string[];
}

const ATTACHMENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

// Signatures that make a text carry a raw diff: Git and unified diff headers, index lines, hunk
// headers (also of combined diffs) and binary patches. They count anywhere in a line, so a prefix
// (`--line-prefix`, quote marks, line numbers, table bars) does not hide them, and every Unicode
// line terminator splits lines.
const RAW_DIFF_SIGNATURE = [
  /diff --(?:git|cc|combined) \S/u,
  /index [0-9a-f]{7,}\.\.[0-9a-f]{7,}/u,
  /@@+ -\d+(?:,\d+)? (?:-\d+(?:,\d+)? )*\+\d+(?:,\d+)? @@/u,
  /--- (?:a\/|\/dev\/null|base\/)/u,
  /\+\+\+ (?:b\/|\/dev\/null|candidate\/)/u,
  /GIT binary patch/u,
];

export function carriesRawDiff(text: string): boolean {
  return text
    .split(/\r\n|[\n\r\u0085\u2028\u2029]/u)
    .some((line) => RAW_DIFF_SIGNATURE.some((pattern) => pattern.test(line)));
}

/** Why the router refuses to send a text, and where; it never holds the text that matched. */
export interface RequestObjection {
  readonly reason: 'raw_diff' | 'secret';
  /** What was found, in words: a diff header, or the kind of secret-like content. */
  readonly kind: string;
  /** The first line (from 1) that matches on its own; null when only several lines together do. */
  readonly line: number | null;
}

const LINE_END = /\r\n|[\n\r\u0085\u2028\u2029]/u;

/**
 * The one question `bindRequest` decides by, for a caller that wants to know before it binds:
 * whether a request bound to `view` that holds `text` is refused. A raw diff counts first, as in
 * `bindRequest`.
 */
export function requestObjection(view: ReviewView, text: string): RequestObjection | null {
  const rules = rulesOf(view);
  const lines = text.split(LINE_END);
  const lineOf = (matches: (line: string) => boolean) => {
    const found = lines.findIndex(matches);
    return found === -1 ? null : found + 1;
  };
  if (carriesRawDiff(text))
    return { reason: 'raw_diff', kind: 'a diff header', line: lineOf(carriesRawDiff) };
  const kind = rules.secretKind(text);
  if (kind === null) return null;
  return { reason: 'secret', kind, line: lineOf((line) => rules.secretKind(line) === kind) };
}

const REFUSAL_TEXT = {
  raw_diff: 'the request embeds a raw diff; code reaches the model only through the view',
  secret: 'the request holds secret-like content',
} as const;

const bound = new WeakSet<BoundRequest>();

export function isBoundRequest(value: unknown): value is BoundRequest {
  return Boolean(value) && typeof value === 'object' && bound.has(value as BoundRequest);
}

const refuse = (reason: string) => new RouterRefusal('request_refused', reason);

function composeText(view: ReviewView, prompt: string, attachments: readonly Attachment[]): string {
  const listingNote =
    view.listingDigest === undefined || view.listing === undefined
      ? []
      : [
          `The view limit left ${view.listing.base.length} base and ${view.listing.candidate.length} candidate file paths without contents (checkout only: listing.txt, digest ${view.listingDigest}).`,
        ];
  return [
    prompt,
    ...attachments.map(
      (attachment, index) => `Attachment ${index + 1} (${attachment.name}):\n${attachment.text}`,
    ),
    baseOnlyView(view)
      ? [
          `QA view ${view.sha256} at base ${view.base}. Read base/ and changes.txt for omissions.`,
          ...listingNote,
        ].join('\n')
      : [
          `Review view ${view.sha256}: base ${view.base}, candidate ${view.candidate}.`,
          'Read it through the read functions, or in the working directory under base/, candidate/ and',
          'changes.txt. Withheld items are listed by read_diff and in changes.txt.',
          ...listingNote,
        ].join('\n'),
  ].join('\n\n');
}

// Binds a request to a view. Nothing is sent from here; dispatch sends only a request bound here.
export function bindRequest(view: ReviewView, input: RequestInput): BoundRequest {
  if (!isIntactView(view))
    throw new RouterRefusal('view_unbound', 'the view was not built by the router or was changed');
  if (!OPERATIONS.includes(input.operation))
    throw new RouterRefusal('invalid_request', 'unknown operation');
  const attachments = input.attachments ?? [];
  const check = input.imageCheck;
  if (
    check &&
    (input.operation !== 'review' ||
      attachments.length ||
      !Number.isSafeInteger(check.count) ||
      check.count < 1)
  )
    throw new RouterRefusal(
      'invalid_request',
      'Image checks require a separate review and at least one expectation.',
    );
  const pictures = check && bindPictures(check.pictures);
  if (typeof input.prompt !== 'string' || input.prompt.trim() === '')
    throw new RouterRefusal('invalid_request', 'the prompt must be text');
  if (
    !Array.isArray(attachments) ||
    attachments.some(
      (attachment) => typeof attachment.text !== 'string' || !ATTACHMENT_NAME.test(attachment.name),
    )
  )
    throw new RouterRefusal('invalid_request', 'an attachment needs a plain name and text');

  const texts = [
    input.prompt,
    ...attachments.flatMap((attachment) => [attachment.name, attachment.text]),
  ];
  // A raw diff in any text counts before secret-like content in any text.
  const objections = texts.flatMap((text) => requestObjection(view, text) ?? []);
  const objection = objections.find(({ reason }) => reason === 'raw_diff') ?? objections[0];
  if (objection !== undefined) throw refuse(REFUSAL_TEXT[objection.reason]);

  const items = viewItems(view);
  const required = new Set(input.required ?? []);
  for (const item of required)
    if (typeof item !== 'string' || !items.has(item))
      throw new RouterRefusal('invalid_request', 'a required item is not part of the view');
  const binding: ViewBinding = {
    format: 'evidence-bytes-v1',
    base: view.base,
    candidate: view.candidate,
    viewSha256: view.sha256,
    requestSha256: sha256(input.prompt),
    attachments: pictures
      ? pictures.map((picture) => picture.digest)
      : attachments.map((attachment) => sha256(attachment.text)),
    omissions: view.omissions.map((omission) => ({
      ...omission,
      requiredForOperation: required.has(omission.item),
    })),
  };
  if (binding.omissions.some((omission) => omission.requiredForOperation))
    throw new RouterRefusal(
      'view_incomplete',
      'an item the operation requires is withheld; only a refusal is possible',
      deepFreeze(binding),
    );
  const prefix = input.systemLength ?? 0;
  if (
    prefix &&
    (input.operation !== 'qa' ||
      !Number.isSafeInteger(prefix) ||
      prefix < 0 ||
      prefix >= input.prompt.length)
  )
    throw new RouterRefusal('invalid_request', 'invalid QA instruction');
  const request: BoundRequest = Object.freeze({
    ...(prefix ? { system: input.prompt.slice(0, prefix) } : {}),
    operation: input.operation,
    view,
    ...(pictures && check ? { imageCheck: Object.freeze({ pictures, count: check.count }) } : {}),
    text: pictures ? input.prompt : composeText(view, input.prompt.slice(prefix), attachments),
    binding: deepFreeze(binding),
  });
  bound.add(request);
  return request;
}
