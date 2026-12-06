// Case pairs for GitHub's squash suffix: the pull request number class skips exactly the trailing
// ` (#<number>)` of line 1, once; the same text anywhere else is still a hit. Numbers are built at
// run time, so this file does not match the rule it tests.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { scanCommitMessage } from '../lib/checks.ts';
import {
  PUBLIC_LIST_FOLDER,
  loadSearchList,
  parseRules,
  type SearchList,
} from '../lib/search-list.ts';

const publicOnly = (): SearchList =>
  loadSearchList({ publicFolder: PUBLIC_LIST_FOLDER, privateFile: undefined });

const number = (digits: string): string => ['#', digits].join('');
const suffix = (digits = '100'): string => ` (${number(digits)})`;

function numberHits(message: string, list = publicOnly()): Array<number | undefined> {
  return scanCommitMessage(list, message, 'message')
    .filter((finding) => finding.ruleClass === 'Z10')
    .map((finding) => finding.line);
}

test('the squash suffix at the end of line 1 passes', () => {
  assert.deepEqual(numberHits(`Fix the scan${suffix()}`), []);
  assert.deepEqual(numberHits(`Fix the scan${suffix('1234')}\n\nBody text.\n`), []);
  assert.deepEqual(numberHits(`Fix the scan${suffix('100')}\r\n\r\nBody text.\r\n`), []);
});

test('the same suffix in the body is a hit', () => {
  assert.deepEqual(numberHits(`Fix the scan\n\nSee${suffix()}\n`), [3]);
  assert.deepEqual(numberHits(`Fix the scan${suffix()}\n\nSee${suffix('101')}\n`), [3]);
});

test('the same number in the middle of the subject is a hit', () => {
  assert.deepEqual(numberHits(`Fix${suffix()} the scan`), [1]);
  assert.deepEqual(numberHits(`Fix ${number('100')} the scan${suffix('101')}`), [1]);
});

test('a suffix with extra text, another shape or a second suffix is a hit', () => {
  assert.deepEqual(numberHits(`Fix the scan${suffix()} again`), [1]);
  assert.deepEqual(numberHits(`Fix the scan${suffix()} `), [1]);
  assert.deepEqual(numberHits(`Fix the scan${suffix()}.`), [1]);
  assert.deepEqual(numberHits(`Fix the scan (${number('100')} )`), [1]);
  assert.deepEqual(numberHits(`Fix the scan(${number('100')})`), [1]);
  assert.deepEqual(numberHits(`Fix the scan  (${number('100')})`), []); // one space is the suffix
  assert.deepEqual(numberHits(`Fix the scan (${number('0100')})`), [1]);
  assert.deepEqual(numberHits(`Fix the scan${suffix()}${suffix()}`), [1]);
  assert.deepEqual(numberHits(`Fix the scan${suffix('100')}${suffix('101')}`), [1]);
});

test('only line 1 carries the suffix: a suffix closing line 2 is a hit', () => {
  assert.deepEqual(numberHits(`Fix the scan\nsecond line${suffix()}`), [2]);
});

test('rules of every other class still read the suffix', () => {
  const list: SearchList = {
    rules: [
      ...parseRules('Z10 - #[0-9]{3,4}\\b\n', 'own list', 'general'),
      ...parseRules('Z3 - #[0-9]+\n', 'private list', 'private'),
    ],
    exceptions: new Set(),
    privatePartActive: true,
  };

  const findings = scanCommitMessage(list, `Fix the scan${suffix()}`, 'message');

  assert.deepEqual(
    findings.map((finding) => [finding.list, finding.ruleClass, finding.line]),
    [['private list', 'Z3', 1]],
  );
});

test('the suffix does not change what a rule sees around another match', () => {
  const list: SearchList = {
    rules: [
      ...parseRules('Z10 - #[0-9]{5}(?= )\n', 'private list', 'private'),
      ...parseRules('Z10 - [0-9] \\(#\n', 'private general list', 'general'),
      ...parseRules('Z10 - (?<=\\(#)[0-9]+(?=\\)$)\n', 'own list', 'general'),
    ],
    exceptions: new Set(),
    privatePartActive: true,
  };
  const hits = (message: string) =>
    scanCommitMessage(list, message, 'message').map((finding) => [finding.list, finding.line]);

  // A number before the suffix keeps the space after it, so the lookahead still finds it; the
  // digit-space-parenthesis rule starts before the suffix and is a hit too.
  assert.deepEqual(hits(`Subject ${number('12345')}${suffix()}`), [
    ['private list', 1],
    ['private general list', 1],
  ]);
  // A match that starts before the suffix and reaches into it is a hit.
  assert.deepEqual(hits(`Subject 9${suffix()}`), [['private general list', 1]]);
  // A match wholly inside the suffix is not.
  assert.deepEqual(hits(`Subject${suffix()}`), []);
});

test('a pull request number rule of the private part takes the same suffix only', () => {
  const list: SearchList = {
    rules: parseRules('Z10 - #[0-9]{3,4}\\b\n', 'private general list', 'general'),
    exceptions: new Set(),
    privatePartActive: true,
  };

  assert.deepEqual(numberHits(`Fix the scan${suffix()}`, list), []);
  assert.deepEqual(numberHits(`Fix the scan${suffix()} again`, list), [1]);
});
