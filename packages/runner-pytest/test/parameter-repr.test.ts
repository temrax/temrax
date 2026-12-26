import assert from 'node:assert/strict';
import test from 'node:test';
import { listedCaseIds, readPytestEvidence, stripMemoryAddress } from '../src/evidence.ts';
import { bytes, pytestReport } from './support/kettle.ts';

function compare(listed: string, reported: string) {
  const name = reported.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return readPytestEvidence({
    members: ['test_units.py'],
    listing: bytes(`test_units.py::test_scale[${listed}]\n\n1 test collected in 0.02s\n`),
    report: bytes(
      pytestReport([`<testcase classname="test_units" name="test_scale[${name}]" time="0.001"/>`]),
    ),
    exit: 0,
    exact: true,
  });
}

function identity(parameter: string) {
  const name = `test_units.py::test_scale[${parameter}]`;
  const id = listedCaseIds([name])?.get(name);
  assert.ok(id);
  return id;
}

test('literal comparisons and incomplete representations keep their exact case identity', () => {
  for (const value of [
    'size < limit at 0x1234; cm',
    'weight < factor at 0x1234: grams',
    '<not a Python representation at 0x1234>',
    '<cell at 0x1234: unfinished',
    '<function scale at 0x1234; note>',
    '<label at 0x1234>',
  ]) {
    const changed = value.replace('0x1234', '0x9876');
    assert.equal(compare(value, value).outcome, 'read', value);
    const different = compare(value, changed);
    assert.equal(different.outcome === 'refused' && different.reason, 'foreign_case', value);
    assert.notEqual(identity(value), identity(changed), value);
    assert.equal(stripMemoryAddress(`test_scale[${value}]`), `test_scale[${value}]`);
  }
});

test('whole Python representations can change address without changing the case', () => {
  for (const value of [
    '<function factory.<locals>.<lambda> at 0x1234>',
    '<units.Scale object at 0x1234>',
    '<Scale at 0x1234>',
    '<bound method Scale.read of <Scale object at 0x1234>>',
    '<cell at 0x1234: int object at 0x5678>',
  ]) {
    const changed = value.replace('0x1234', '0xABCD').replace('0x5678', '0x8765');
    assert.equal(compare(value, changed).outcome, 'read', value);
    assert.equal(identity(value), identity(changed), value);
  }
});

test('one parameter may contain both a literal and a representation', () => {
  const value = 'a < b at 0x1234; <function f at 0x5678>';
  assert.equal(
    stripMemoryAddress(`test_scale[${value}]`),
    'test_scale[a < b at 0x1234; <function f>]',
  );
  const damaged = 'test_scale[<function f at 0x1234>';
  assert.equal(stripMemoryAddress(damaged), damaged);
});
