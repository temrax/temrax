import { RouterRefusal } from '../refusal.ts';
import { OPERATIONS } from '../types.ts';
import type { Operation } from '../types.ts';
import type { WithheldReason } from './release-rules.ts';
import { changesText } from './read-functions.ts';
import {
  deepFreeze,
  isIntactView,
  rulesOf,
  sha256,
  SIDES,
  viewItems,
  withheldLinesOf,
} from './view.ts';
import type { ReviewView } from './view.ts';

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
  readonly binding: ViewBinding;
}

export interface RequestInput {
  readonly operation: Operation;
  readonly prompt: string;
  readonly attachments?: readonly Attachment[];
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

const bound = new WeakSet<BoundRequest>();

export function isBoundRequest(value: unknown): value is BoundRequest {
  return Boolean(value) && typeof value === 'object' && bound.has(value as BoundRequest);
}

const refuse = (reason: string) => new RouterRefusal('request_refused', reason);

function composeText(view: ReviewView, prompt: string, attachments: readonly Attachment[]): string {
  return [
    prompt,
    ...attachments.map(
      (attachment, index) => `Attachment ${index + 1} (${attachment.name}):\n${attachment.text}`,
    ),
    [
      `Review view ${view.sha256}: base ${view.base}, candidate ${view.candidate}.`,
      'Read it through the read functions, or in the working directory under base/, candidate/ and',
      'changes.txt. Withheld items are listed by read_diff and in changes.txt.',
    ].join('\n'),
  ].join('\n\n');
}

// The text the receiver reads from a view on every route: the path and text of each released file
// of both sides, and `changes.txt` (commit pair, change list, omission items as listed, released
// diffs). Built from the bound view only. No fragment holds a "\n", so a fragment found here lies
// inside one line of one piece.
function releasedText(view: ReviewView): string {
  return [
    ...SIDES.flatMap((side) => view.files[side].flatMap((file) => [file.path, file.text])),
    changesText(view),
  ].join('\n');
}

// Whether the texts hold a fragment of a withheld blob that the view does not also release. A
// fragment the receiver reads in the view anyway reveals nothing; the released text is built only
// when a fragment is found.
function holdsWithheldOnly(view: ReviewView, texts: readonly string[]): boolean {
  const found = [...withheldLinesOf(view)].filter((fragment) =>
    texts.some((text) => text.includes(fragment)),
  );
  if (found.length === 0) return false;
  const released = releasedText(view);
  return found.some((fragment) => !released.includes(fragment));
}

// Binds a request to a view. Nothing is sent from here; dispatch sends only a request bound here.
export function bindRequest(view: ReviewView, input: RequestInput): BoundRequest {
  if (!isIntactView(view))
    throw new RouterRefusal('view_unbound', 'the view was not built by the router or was changed');
  if (!OPERATIONS.includes(input.operation))
    throw new RouterRefusal('invalid_request', 'unknown operation');
  const attachments = input.attachments ?? [];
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
  if (texts.some(carriesRawDiff))
    throw refuse('the request embeds a raw diff; code reaches the model only through the view');
  const rules = rulesOf(view);
  if (texts.some((text) => rules.secret(text)))
    throw refuse('the request holds secret-like content');
  if (holdsWithheldOnly(view, texts)) throw refuse('the request holds content of a withheld file');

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
    attachments: attachments.map((attachment) => sha256(attachment.text)),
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
  const request: BoundRequest = Object.freeze({
    operation: input.operation,
    view,
    text: composeText(view, input.prompt, attachments),
    binding: deepFreeze(binding),
  });
  bound.add(request);
  return request;
}
