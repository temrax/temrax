# Request check without false refusals

Design note of package M1.12c (protective: data release, claim 5). It changes one decision of
`bindRequest` in `packages/router/src/view/request.ts`; nothing else of the release changes.

## Defect

`bindRequest` refuses a request (`request_refused`) when the prompt, an attachment name or an
attachment text contains a fragment of a withheld blob: a trimmed line with at least 8 non-space
characters, or a token (a run of letters, digits and `_+/-`, with trailing `=`) with at least 16
characters. A withheld test file that names a source path yields that path as a token, so every
request that names the released source file by its path is refused, although the receiver reads
that path in the file list anyway.

## Released content

The released content of a view is the text the receiver gets from that view on every route, built
only from the bound view object (the frozen, hash-checked view that `bindRequest` already verifies
with `isIntactView`):

1. per side, the path and the text of every released file (`list_files`, `read_file`, the checkout
   files `base/<path>` and `candidate/<path>`);
2. `changesText(view)`: the commit pair, the change list with withheld sides, every omission item
   as listed (masked names stay masked) and every released diff, which is the checkout's
   `changes.txt` and the content of `read_diff`.

The pieces are joined with `\n`. No fragment contains `\n`, so a fragment found in the joined text
lies inside one line of one piece. Nothing else enters it: no withheld blob, no fragment set, no
caller text, no request text, no configuration.

## Decision

A withheld fragment refuses the request only when the request contains it **and** the released
content does not contain it (literal substring match, the same as the existing check). In order:
raw diff (refuse), secret pattern (refuse), then the fragments the request contains; if any of them
is absent from the released content, refuse. The released content is built lazily, only when a
fragment hit exists, so a request without hits costs what it costs today.

## Why withheld-only content cannot pass

- Every string of the released content is one the receiver can read from the same view, so a
  fragment found there tells the receiver nothing it does not get anyway.
- A fragment that occurs only in withheld content is not in the released content (the released
  content is made only of released file texts, released paths, router-written list lines, masked
  omission items and diffs of released sides), so it is refused exactly as today.
- Each withheld line is also its own fragment: a request that assembles a withheld line from
  released pieces still contains the whole line, which is refused unless that whole line is
  released.
- The check is in `bindRequest`, which every route, operation, billing switch and fallback goes
  through; dispatch sends only a request bound there. Function answers and checkouts come from the
  view and are unchanged.

## Unchanged

Raw-diff refusal, secret refusal, the fragment sizes, `view_unbound`, `view_incomplete`, the view
itself and what each route reads. The fragment granularity stays: a withheld line shorter than 8
non-space characters, a token shorter than 16 characters, or a part of a longer withheld token is
not checked, as before; the secret patterns cover secrets of any length.

## Evidence

Case pairs on every route, operation, switch and fallback of claim 5: a request naming the path of a
released file that also occurs in a withheld file is sent; its twin, a line that occurs only in a
withheld file, is refused before any call. The Gegenprobe oracle gains rows written by an author who
did not read this change, run at the test receiver.
