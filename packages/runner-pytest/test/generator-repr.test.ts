import assert from 'node:assert/strict';
import test from 'node:test';
import { listedCaseIds, readPytestEvidence } from '../src/evidence.ts';
import { bytes, pytestReport } from './support/kettle.ts';

function generatorCase(value: string, same: boolean) {
  const node = (repr: string) => `test_rows.py::test_each[${repr}]`;
  const changed = value.replace('0x1234', '0xFEDC');
  const id = (repr: string) => listedCaseIds([node(repr)])?.get(node(repr));
  assert.ok(id(value));
  assert.ok(id(changed));
  assert.equal(id(value) === id(changed), same, value);
  const name = changed.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const result = readPytestEvidence({
    members: ['test_rows.py'],
    listing: bytes(`${node(value)}\n\n1 test collected in 0.01s\n`),
    report: bytes(
      pytestReport([`<testcase classname="test_rows" name="test_each[${name}]" time="0.1"/>`]),
    ),
    exit: 0,
    exact: true,
  });
  assert.equal(
    result.outcome === 'read' ? 'matched' : result.reason,
    same ? 'matched' : 'foreign_case',
    value,
  );
}

test('a complete generator repr stays the same case in the listing and the report', () => {
  for (const name of ['rows', 'Table.rows', '<genexpr>', 'sample.<locals>.<genexpr>'])
    generatorCase(`<generator object ${name} at 0x1234>`, true);
  generatorCase('<async_generator object rows at 0x1234>', true);
});

test('partial generator representations and comparisons are literal parameters', () => {
  for (const text of [
    '<generator object rows at 0x1234',
    '<generator object rows at 0x1234; pages>',
    'n < generator object rows at 0x1234>',
    '<generator object two words at 0x1234>',
  ])
    generatorCase(text, false);
});
