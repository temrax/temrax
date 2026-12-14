import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { HookBlocked } from '../lib/process.ts';
import {
  PUBLIC_LIST_FOLDER,
  loadSearchList,
  parseExceptions,
  parseRules,
  scanText,
  type SearchList,
} from '../lib/search-list.ts';
import {
  createSandbox,
  fakeRequirementId,
  fakeSessionId,
  fakeTicketId,
  fakeGithubToken,
  writePrivateList,
  PRIVATE_WORD,
} from './sandbox.ts';

const publicOnly = (): SearchList =>
  loadSearchList({ publicFolder: PUBLIC_LIST_FOLDER, privateFile: undefined });

test('only a configured private ticket prefix blocks an ordinary identifier', () => {
  const ticket = fakeTicketId();
  const text = [
    ticket,
    fakeRequirementId(),
    fakeSessionId(),
    ['#', '312'].join(''),
    ['Ubuntu', '22.04'].join('-'),
  ].join(' ');
  const shared = publicOnly();
  assert.deepEqual(scanText(shared, text, 'text'), []);
  const rules = parseRules('Z8 - ^ABC-[0-9]+', 'private list', 'private');
  const local = { ...shared, rules: [...shared.rules, ...rules], privatePartActive: true };
  assert.equal(scanText(local, text, 'text')[0]?.list, 'private list');
});

test('a secret finding names the rule and location without exposing the value', () => {
  const token = fakeGithubToken();
  const [finding] = scanText(publicOnly(), `token = ${token}`, 'text');
  assert.ok(finding);
  assert.equal(finding.list, 'general.txt');
  assert.match(finding.rule, /^rule line \d+$/);
  assert.equal(finding.ruleClass, 'Z0');
  assert.ok(!JSON.stringify(finding).includes(token));
});

test('the shared list does not match its own patterns', () => {
  const text = readFileSync(path.join(PUBLIC_LIST_FOLDER, 'general.txt'), 'utf8');
  assert.deepEqual(scanText(publicOnly(), text, 'general.txt'), []);
});

test('a file template holds no account path until the drive or server is present', () => {
  const list = publicOnly();
  const profile = ['Users', 'example', 'notes.txt'].join('/');
  const template = 'file:///' + '${volume}' + '/' + profile;
  assert.deepEqual(scanText(list, template, 'text'), []);
  for (const root of [
    'file:///T:',
    'file://server',
    'file:////server',
    'file://///server',
    '//files',
  ]) {
    const path = root + '/' + profile;
    assert.ok(
      scanText(list, path, 'text').some((hit) => hit.ruleClass === 'Z5'),
      path,
    );
  }
});

test('Windows profile paths disclose a user even without a drive letter or a data folder', () => {
  const list = publicOnly();
  const data = ['App', 'Data'].join('');
  const variable = 'LOCAL' + data.toUpperCase();
  const windows = ['Users', 'someone', 'Documents'].join('\\');
  const unix = windows.replaceAll('\\', '/');
  for (const value of [
    'C:\\' + windows,
    'c:/' + unix,
    '/c/' + unix,
    '/cygdrive/C/' + unix,
    '\\' + windows,
    'root="\\' + windows + '"',
    '\\\\host\\c$\\' + windows,
    '//host/C$/' + unix,
    '\\\\host\\' + windows,
    '//host/' + unix,
    '\\Device\\HarddiskVolume4\\' + windows,
    '/Device/HarddiskVolume4/' + unix,
    '\\\\?\\Volume{sample}\\' + windows,
    ('D:\\' + windows).replaceAll('\\', '\\\\'),
    ['Users', 'someone', data, 'Local'].join('/'),
  ]) {
    assert.ok(
      scanText(list, value, 'text').some((hit) => hit.ruleClass === 'Z5'),
      value,
    );
  }
  for (const label of [data, variable, 'process.env.' + variable, '%' + variable + '%']) {
    assert.deepEqual(scanText(list, label, 'text'), []);
  }
});

test('a zero-length match is a hit and cannot be an exception', () => {
  const rules = parseRules('Z0 - (?=x)', 'general.txt', 'general');

  const findings = scanText(
    { rules, exceptions: new Set(['']), privatePartActive: false },
    'x',
    't',
  );

  assert.equal(findings.length, 1);
});

test('private rules with lookbehind and lookahead let only the exact authorised form pass', () => {
  const rules = parseRules(
    ['Z1 - (?<!\\bQuill )Feather\\b', 'Z1 i \\bQuill\\b(?! Feather\\b)'].join('\n'),
    'private.txt',
    'private',
  );
  const list: SearchList = { rules, exceptions: new Set(), privatePartActive: true };
  const blocked = (text: string) => scanText(list, text, 'text').length > 0;

  assert.equal(blocked('Maintainer: Quill Feather'), false);
  assert.equal(blocked('Quill Feather, founder'), false);
  assert.equal(blocked('Feather alone'), true);
  assert.equal(blocked('Quill alone'), true);
  assert.equal(blocked('Quill  Feather'), true);
  assert.equal(blocked('Quill Featherstone'), true);
  assert.equal(blocked('Quill Feather and Quill'), true);
});

test('exceptions never apply to a private rule', () => {
  const rules = parseRules(`Z3 i ${PRIVATE_WORD}`, 'private.txt', 'private');

  const findings = scanText(
    { rules, exceptions: new Set([PRIVATE_WORD]), privatePartActive: true },
    PRIVATE_WORD,
    'text',
  );

  assert.equal(findings.length, 1);
});

test('a malformed rule, an invalid pattern and an empty list block', () => {
  assert.throws(() => parseRules('Z0 x pattern', 'l', 'general'), HookBlocked);
  assert.throws(() => parseRules('Z0 - (unclosed', 'l', 'general'), HookBlocked);
  assert.throws(() => parseRules('# only a comment\n', 'l', 'general'), HookBlocked);
});

test('an exception without a reason blocks', () => {
  assert.throws(() => parseExceptions('WORD\n', 'exceptions.txt'), HookBlocked);
  assert.deepEqual([...parseExceptions('WORD reason\n', 'exceptions.txt')], ['WORD']);
});

test('without a private file only the general part loads', () => {
  const list = publicOnly();

  assert.equal(list.privatePartActive, false);
  assert.ok(list.rules.every((rule) => rule.kind === 'general'));
  assert.deepEqual(scanText(list, PRIVATE_WORD, 'text'), []);
});

test('a named private file adds its rules and its sibling lists', (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const privateFile = writePrivateList(path.join(sandbox.root, 'private'));
  sandbox.write('../private/general.txt', 'Z9 - \\bmoonwalk[0-9]\\b\n');
  sandbox.write('../private/exceptions.txt', 'moonwalk8 example allowed by the project\n');

  const list = loadSearchList({ publicFolder: PUBLIC_LIST_FOLDER, privateFile });

  assert.equal(list.privatePartActive, true);
  assert.equal(scanText(list, `a ${PRIVATE_WORD} b`, 't')[0]?.list, 'private list');
  assert.equal(scanText(list, `${'moonwalk'}7`, 't')[0]?.list, 'private general list');
  assert.deepEqual(scanText(list, 'moonwalk8', 't'), []);
  assert.equal(scanText(list, 'moonwalk8 moonwalk7', 't').length, 1);
});

test('a named private file that is missing or empty blocks', (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());

  assert.throws(
    () =>
      loadSearchList({
        publicFolder: PUBLIC_LIST_FOLDER,
        privateFile: path.join(sandbox.root, 'absent', 'private.txt'),
      }),
    HookBlocked,
  );
  assert.throws(
    () => loadSearchList({ publicFolder: PUBLIC_LIST_FOLDER, privateFile: '' }),
    HookBlocked,
  );
});
