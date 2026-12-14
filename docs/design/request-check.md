# Request checks

A job has two inputs. The view builder selects repository content for release.
The caller supplies a prompt and optional text attachments. The router checks
both inputs before a provider receives a request.

## Repository content

The builder uses the release rules for the two commits. A path exclusion marks
an omission and stops traversal at that entry. Other checks can require reading
a blob, for example to detect secret-like text. Withheld bytes never enter the
view. A required omission stops the operation with `view_incomplete`.

## Caller text

`bindRequest` checks the prompt, attachment names and attachment text for raw
patches and secret patterns. A match causes `request_refused` before dispatch.
An ordinary sentence may appear both in the prompt and in an excluded file.
The caller decides what to quote. The router does not search withheld files for
matching phrases. A quotation can disclose information even if it contains no
recognised secret, so the caller must have permission to send it.

## Dispatch

The request binds the operation to the verified view, the prompt and the
attachment digests. Dispatch rejects a missing or changed binding and a view
built with different release rules. Retries and fallback routes use the same
release. The channel tests in `packages/router/test/claim-5.test.ts` and its
independent counterpart exercise both refusal and delivery.
