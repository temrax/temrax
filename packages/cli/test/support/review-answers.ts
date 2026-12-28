// The answers of the stand-in reviewer and its second model, for the `review-checkout` tests.
export const FINDING =
  'FINDING: major | example.ts:1 | the value is wrong\nVERDICT: REQUEST_CHANGES';
export const APPROVE = 'FINDING: none\nVERDICT: APPROVE';
export const LUNA = {
  ...{ id: 'luna', provider: 'openai', family: 'gpt' },
  ...{ model: 'gpt-6.1-terra', effort: 'high' },
};
