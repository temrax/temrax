// The record refs this repository publishes (`docs/design/published-records.md`): exactly these
// four stores, each a commit chain in the store form. A push to any other ref below
// `refs/temrax/` is refused, and so is deleting a record ref. Commits of a record ref carry the
// stores' fixed identity and their store's message, and nothing else; everywhere else that identity
// stays refused like any other address that is no GitHub `noreply` address.

export const RECORD_NAMESPACE = 'refs/temrax/';

/** Each published record ref with the one commit message its store writes. */
export const RECORD_REFS: ReadonlyMap<string, string> = new Map([
  ['refs/temrax/choices', 'temrax contract-choice'],
  ['refs/temrax/contracts', 'temrax contract revision'],
  ['refs/temrax/results', 'temrax role-result'],
  ['refs/temrax/verdicts', 'temrax verdict'],
]);

/** The fixed identity of every store commit, author and committer alike. */
export const STORE_NAME = 'Temrax verify';
export const STORE_ADDRESS = 'verify@temrax.invalid';
