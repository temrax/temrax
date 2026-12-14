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
  hashAlgorithmName,
  writePrivateList,
  PRIVATE_WORD,
} from './sandbox.ts';

const publicOnly = (): SearchList =>
  loadSearchList({ publicFolder: PUBLIC_LIST_FOLDER, privateFile: undefined });

test('a full requirement ID passes the ticket rule', () => {
  const findings = scanText(publicOnly(), `see ${fakeRequirementId()} for the reason`, 'text');

  assert.deepEqual(findings, []);
});

test('a bare ticket-style ID is blocked by the ticket rule', () => {
  const findings = scanText(publicOnly(), `see ${fakeTicketId()} for the reason`, 'text');

  assert.deepEqual(
    findings.map((finding) => finding.ruleClass),
    ['Z8'],
  );
});

test('a ticket-style ID glued to more letters is not a full requirement ID', () => {
  const findings = scanText(publicOnly(), `see ${fakeRequirementId()}A here`, 'text');

  assert.equal(findings.length, 1);
});

test('a ticket-style ID beside a full requirement ID is still blocked', () => {
  const line = `${fakeRequirementId()} and ${['XYZ', '987'].join('-')}`;

  assert.equal(scanText(publicOnly(), line, 'text').length, 1);
});

test('a literal exception passes, the same shape with another word does not', () => {
  assert.deepEqual(scanText(publicOnly(), `uses ${hashAlgorithmName()}`, 'text'), []);
  assert.equal(scanText(publicOnly(), `uses ${['SHX', '256'].join('-')}`, 'text').length, 1);
});

test('a finding names list, rule line and class, never the matched text', () => {
  const sessionId = fakeSessionId();

  const [finding] = scanText(publicOnly(), `session ${sessionId}`, 'text');

  assert.ok(finding);
  assert.equal(finding.list, 'general.txt');
  assert.match(finding.rule, /^rule line \d+$/);
  assert.equal(finding.ruleClass, 'Z12');
  assert.ok(!JSON.stringify(finding).includes(sessionId));
});

test('the lists of this repository do not match themselves', () => {
  const list = publicOnly();
  for (const file of ['general.txt', 'exceptions.txt']) {
    const text = readFileSync(path.join(PUBLIC_LIST_FOLDER, file), 'utf8');

    assert.deepEqual(scanText(list, text, file), [], file);
  }
});

test('a file template holds no account path until the drive or server is present', () => {
  const list = publicOnly();
  const profile = ['Users', 'example', 'notes.txt'].join('/');
  const template = 'file:///' + '${volume}' + '/' + profile;
  assert.deepEqual(scanText(list, template, 'text'), []);
  for (const root of ['file:///T:', 'file://server', '//files']) {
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

test('a missing or empty public exceptions file blocks', (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const folder = path.join(sandbox.root, 'public');
  sandbox.write('../public/general.txt', 'Z8 - \\b[A-Z]{2,5}-[0-9]{3}\\b\n');
  const load = () => loadSearchList({ publicFolder: folder, privateFile: undefined });

  assert.throws(load, HookBlocked);
  sandbox.write('../public/exceptions.txt', '# no entries\n');
  assert.throws(load, HookBlocked);
  sandbox.write('../public/exceptions.txt', 'WORD reason\n');
  assert.equal(load().exceptions.size, 1);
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
  sandbox.write('../private/exceptions.txt', `${fakeTicketId()} reason for the test\n`);

  const list = loadSearchList({ publicFolder: PUBLIC_LIST_FOLDER, privateFile });

  assert.equal(list.privatePartActive, true);
  assert.equal(scanText(list, `a ${PRIVATE_WORD} b`, 't')[0]?.list, 'private list');
  assert.equal(scanText(list, `${'moonwalk'}7`, 't')[0]?.list, 'private general list');
  assert.deepEqual(scanText(list, fakeTicketId(), 't'), []);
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
