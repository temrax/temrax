// The schemas of the two forms the published records add, version 1 each
// (`docs/design/published-records.md`): the contract choice, a governance record kind, and the
// record tips, the store tips a run read. They are compiled from here like the packaged schema
// files and are frozen in the same way; a `.schema.json` file of their own would also need an entry
// in the repository's review paths, which a rule pull request sets.

const definitions = {
  digest: { type: 'string', pattern: '^[0-9a-f]{64}$' },
  objectId: { type: 'string', pattern: '^(?:[0-9a-f]{40}|[0-9a-f]{64})$' },
  positive: { type: 'integer', minimum: 1, maximum: 9007199254740991 },
  repository: {
    type: 'string',
    pattern: '^(?=.{1,200}$)[A-Za-z0-9][A-Za-z0-9._-]*(?:/[A-Za-z0-9][A-Za-z0-9._-]*)*$',
  },
  // The ref form of the configuration (version 4 and 5): below `refs/`, never below a branch,
  // tag, remote or notes namespace.
  ref: {
    type: 'string',
    pattern:
      '^(?=.{6,255}$)(?!.*\\.lock(?:/|$))refs/(?!(?:heads|tags|remotes|notes)/)(?:[a-z0-9]+(?:[._-][a-z0-9]+)*/){0,15}[a-z0-9]+(?:[._-][a-z0-9]+)*$',
  },
} as const;

/** The contract choice, version 1: the contract the operator names for one pull request head. */
export const contractChoiceV1 = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'Governance record: contract choice, version 1',
  type: 'object',
  properties: {
    schemaVersion: { const: 1 },
    kind: { const: 'contract-choice' },
    repository: { $ref: '#/$defs/repository' },
    pullRequest: { $ref: '#/$defs/positive' },
    head: { $ref: '#/$defs/objectId' },
    contract: { $ref: '#/$defs/digest' },
  },
  required: ['schemaVersion', 'kind', 'repository', 'pullRequest', 'head', 'contract'],
  additionalProperties: false,
  $defs: definitions,
} as const;

/** The record tips, version 1: the tip of each published store a run read, by ref. */
export const recordTipsV1 = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'Published records: store tips, version 1',
  type: 'object',
  properties: {
    schemaVersion: { const: 1 },
    kind: { const: 'record-tips' },
    repository: { $ref: '#/$defs/repository' },
    tips: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          ref: { $ref: '#/$defs/ref' },
          commit: { $ref: '#/$defs/objectId' },
        },
        required: ['ref', 'commit'],
        additionalProperties: false,
      },
      minItems: 0,
      maxItems: 16,
    },
  },
  required: ['schemaVersion', 'kind', 'repository', 'tips'],
  additionalProperties: false,
  $defs: definitions,
} as const;
