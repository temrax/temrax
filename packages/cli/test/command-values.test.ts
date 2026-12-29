import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { indexPath, readIndex, reportFolder } from '../src/commands/judge.ts';
import { node24, node26 } from './support/node-value-reports.ts';
import { command, holding, PASSED, runOnce, suite } from './support/test-command.ts';

const named = (name: string, ...seen: string[]) => ({ name, seen, withheld: null });
const omitted = (name: string, withheld: string) => ({ name, seen: [], withheld });
const balance = named('balance-after', '2');
const reported = (...names: unknown[]) => ({ names, problem: null });

async function runReport(
  t: TestContext,
  print: string,
  proof?: Buffer,
  exit = 0,
  format: 'junit-xml' | 'go-json' = 'junit-xml',
) {
  const own = command({ format, reports: 'stdout', args: ['tool.mjs'] });
  const work = await runOnce(t, own, {
    'tool.mjs': `
    import {appendFileSync} from 'node:fs';
    if(process.env.TEMRAX_PROOF) appendFileSync(process.env.TEMRAX_PROOF,Buffer.from('${proof?.toString('base64') ?? ''}','base64'));
    process.stdout.write(${JSON.stringify(print)});
    process.exitCode=${exit};
  `,
  });
  assert.equal(work.exit, exit);
  const bytes = readFileSync(join(work.reports, indexPath(own.name)));
  const index = readIndex(bytes, own.name);
  assert.ok(index);
  assert.equal(index.refusal, null);
  assert.equal(existsSync(join(work.reports, reportFolder(own.name), 'proof')), false);
  return { ...work, index };
}

test('only passed case properties and Node test names supply values', async (t) => {
  const properties = '<properties><property name="balance-after" value="2"/></properties>';
  const caseWithProperty =
    '<testcase classname="orders" name="size=10">' + properties + '</testcase>';
  const xml = suite(
    '<properties><property name="outside" value="1"/></properties>' +
      caseWithProperty +
      '<testcase name="keeps" classname="test"/><testcase name="never=1" classname="test"><skipped/></testcase>',
  );
  assert.deepEqual((await runReport(t, xml)).index.values, reported(balance));
  for (const skipped of [0, 1]) {
    const xml = suite('<testcase name="other"/>' + caseWithProperty, ' skipped="' + skipped + '"');
    assert.deepEqual(
      (await runReport(t, xml)).index.values,
      skipped ? reported() : reported(balance),
    );
  }
});

test('an unmarked skip makes case values ambiguous in either order without changing totals', async (t) => {
  const value =
    '<testcase name="computed"><properties><property name="balance-after" value="2"/></properties></testcase>';
  const plain = '<testcase name="other"/>';
  for (const cases of [value + plain, plain + value]) {
    const { evidence, index } = await runReport(t, suite(cases, ' skipped="1"'));
    assert.deepEqual(evidence, { total: 2, passed: 1, failed: 0, skipped: 1 });
    assert.deepEqual(index.values, reported());
  }
});

test('only a Node summary identifies case names on Node 24 and 26', async (t) => {
  for (const xml of [node24, node26]) {
    const plain = xml.slice(0, xml.indexOf('<!-- tests')) + '</testsuites>';
    assert.deepEqual((await runReport(t, plain)).index.values, reported());
    assert.deepEqual((await runReport(t, xml)).index.values, reported(balance));
  }
  const table = suite(
    '<testcase classname="test" name="size=10"><properties><property name="units" value="3"/></properties></testcase>',
  );
  assert.deepEqual((await runReport(t, table)).index.values, reported(named('units', '3')));
});

test('Node reports preserve text and equals signs but cannot disambiguate quote escapes', async (t) => {
  const cases = suite(
    [
      'words=say &amp;quot;hi&amp;quot;',
      'entity=&amp;quot;',
      'note=a &amp; b &lt; c ä',
      'value=x=1',
      'size=10',
    ]
      .map((name) => '<testcase classname="test" name="' + name + '"/>')
      .join(''),
  );
  const xml =
    '<testsuites>' +
    cases.slice(cases.indexOf('<testsuite ')) +
    node24.slice(node24.indexOf('<!-- tests'));
  assert.deepEqual(
    (await runReport(t, xml)).index.values,
    reported(
      omitted('words', 'not_plain'),
      omitted('entity', 'not_plain'),
      named('note', 'a & b < c ä'),
      named('value', 'x=1'),
      named('size', '10'),
    ),
  );
});

test('Go attributes belong to their own passing occurrence including an omitted empty value', async (t) => {
  const event = (Action: string, Test?: string, Key?: string, Value?: string) =>
    JSON.stringify({ Action, Package: 'shop', Test, Key, Value }) + '\n';
  const print =
    event('start') +
    event('run', 'TestA') +
    event('attr', 'TestA', 'never', '1') +
    event('skip', 'TestA') +
    event('run', 'TestA') +
    event('attr', 'TestA', 'balance-after', '2') +
    event('attr', 'TestA', 'empty') +
    event('pass', 'TestA') +
    event('pass');
  const { index } = await runReport(t, print, undefined, 0, 'go-json');
  assert.deepEqual(index.values, reported(balance, named('empty', '')));
});

test('the same command can run outside verification without a proof file', async (t) => {
  const { repository, index } = await runReport(t, PASSED, Buffer.from('balance-after=2\n'));
  assert.deepEqual(index.values, reported(balance));
  const result = spawnSync(process.execPath, ['tool.mjs'], {
    cwd: repository,
    env: { ...process.env, TEMRAX_PROOF: undefined },
    windowsHide: true,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, PASSED);
});

test('pytest case properties in the default and xunit1 forms reach the index', async (t) => {
  for (const attributes of ['', ' file="test_order.py" line="0"']) {
    const xml = suite(
      '<testcase classname="test_order" name="test_stock"' +
        attributes +
        ' time="0.001"><properties><property name="balance-after" value="2" /></properties></testcase>',
    );
    assert.deepEqual((await runReport(t, xml)).index.values, reported(balance));
  }
});

test('proof values are private and only accompany an exit of zero', async (t) => {
  const fake = 'Bearer ' + 'x'.repeat(23);
  const proof = Buffer.from('token=' + fake + '\nplain=example\n');
  for (const exit of [1, 0]) {
    const { index, reports } = await runReport(t, PASSED, proof, exit);
    assert.deepEqual(holding(reports, fake), []);
    assert.deepEqual(
      index.values,
      exit ? undefined : reported(omitted('token', 'secret'), named('plain', 'example')),
    );
  }
});

test('a proof line has one UTF-8 value and a terminator, with readable earlier lines kept', async (t) => {
  const ok = 'balance-after=2\n';
  for (const [bytes, names] of [
    [Buffer.from(ok + 'bad=3'), [balance]],
    [Buffer.from(ok + 'two=first\nsecond\n'), [balance, named('two', 'first')]],
    [Buffer.concat([Buffer.from(ok), Buffer.from([255, 10])]), [balance]],
    [Buffer.from(ok, 'utf16le'), []],
  ] as const) {
    const { index } = await runReport(t, PASSED, bytes);
    assert.deepEqual(index.values, { problem: 'unreadable_values', names });
  }
  const { index } = await runReport(
    t,
    PASSED,
    Buffer.from('\ufeff\r\n balance-after = 2 \r\nx=a=b\n'),
  );
  assert.deepEqual(index.values, reported(balance, named('x', 'a=b')));
});

test('values are never shortened and two different observations survive repetitions', async (t) => {
  const text = 'x'.repeat(200);
  const rows =
    'limit=' +
    text +
    '\nlong=' +
    text +
    'x'.repeat(50) +
    '\ncontrol=1\t2\n' +
    'balance-after=2\n'.repeat(5000);
  for (const last of ['', 'balance-after=-1\nbalance-after=3\n']) {
    const { index } = await runReport(t, PASSED, Buffer.from(rows + last));
    assert.deepEqual(
      index.values,
      reported(
        named('limit', text),
        omitted('long', 'too_long'),
        omitted('control', 'not_plain'),
        last ? named('balance-after', '2', '-1') : balance,
      ),
    );
  }
});

test('a command retains the first thousand names and marks overflow', async (t) => {
  const names = Array.from({ length: 1000 }, (_, i) => 'a' + i);
  const rows = names.map((name) => name + '=2\n').join('');
  for (const extra of ['', 'excess=1\n']) {
    const { index } = await runReport(t, PASSED, Buffer.from(rows + extra));
    assert.deepEqual(
      index.values?.names.map((entry) => entry.name),
      names,
    );
    assert.equal(index.values?.problem, extra ? 'too_many' : null);
  }
});

test('ordinary spaces can surround observations but invisible differences cannot disappear', async (t) => {
  const { index } = await runReport(
    t,
    PASSED,
    Buffer.from('balance-after= 2  \nnbsp=\u00a02\nmark=\ufeff2\nend=2\u202f\n'),
  );
  assert.deepEqual(
    index.values,
    reported(
      balance,
      omitted('nbsp', 'not_plain'),
      omitted('mark', 'not_plain'),
      omitted('end', 'not_plain'),
    ),
  );
});

test('a command that cannot start leaves no proof or observations', async (t) => {
  const own = command({ reports: 'stdout' });
  const { reports } = await runOnce(t, own, { 'source.txt': 'sample' }, (repository) => ({
    start: join(repository, 'missing-program'),
    file: null,
  }));
  const index = readIndex(readFileSync(join(reports, indexPath(own.name))), own.name);
  assert.ok(index?.refusal);
  assert.equal(index.exit, null);
  assert.equal(index.values, undefined);
  assert.equal(existsSync(join(reports, reportFolder(own.name), 'proof')), false);
});

test('an absent, replaced or oversized proof cannot hide the result of a passing command', async (t) => {
  for (const change of [
    'unlinkSync(proof)',
    'unlinkSync(proof);mkdirSync(proof)',
    "linkSync(proof,proof+'.other')",
    'truncateSync(proof,1024*1024+1)',
  ]) {
    const own = command({ reports: 'stdout', args: ['tool.mjs'] });
    const { reports, exit, evidence } = await runOnce(t, own, {
      'tool.mjs': `
      import {linkSync,unlinkSync,mkdirSync,truncateSync} from 'node:fs';
      const proof=process.env.TEMRAX_PROOF;
      ${change};
      process.stdout.write(${JSON.stringify(PASSED)});
    `,
    });
    assert.equal(exit, 0);
    assert.deepEqual(evidence, { total: 1, passed: 1, failed: 0, skipped: 0 });
    const index = readIndex(readFileSync(join(reports, indexPath(own.name))), own.name);
    assert.deepEqual(index?.values, { problem: 'unreadable_values', names: [] });
  }
});

test('an observation with a control character cannot collapse into a matching value', async (t) => {
  const xml = suite(
    '<testcase name="stock"><properties><property name="quantity" value="2&#10;"/></properties></testcase>',
  );
  const { index } = await runReport(t, xml, Buffer.from('quantity=2\n'));
  assert.deepEqual(
    index.values,
    reported({ name: 'quantity', seen: ['2'], withheld: 'not_plain' }),
  );
});

test('a Node command reports a failed parent without publishing values from its passing child', async (t) => {
  const own = command({ reports: 'stdout', args: ['tool.mjs'] });
  const { reports, exit } = await runOnce(t, own, {
    'tool.mjs': `
     import {spawnSync} from 'node:child_process';
     const child = spawnSync(process.execPath,['--test','--test-reporter=junit','order.test.mjs'],{
       env:{...process.env,NODE_TEST_CONTEXT:undefined},stdio:'inherit',windowsHide:true
     });
     process.exitCode=child.status??2;
   `,
    'order.test.mjs': `
   import test from 'node:test';
   test('order',async t=>{
     await t.test('balance-after=2',()=>{});
     throw Error('later failure');
   });
 `,
  });
  assert.equal(exit, 1);
  const index = readIndex(readFileSync(join(reports, indexPath(own.name))), own.name);
  assert.ok(index);
  assert.equal(index.values, undefined);
});

test('a secret takes priority over other reasons to withhold a value', async (t) => {
  const fake = 'Bearer ' + 'x'.repeat(241);
  const proof = Buffer.from('long=' + fake + '\nmixed=a\tb\nmixed=' + fake + '\n');
  const xml = suite(
    '<testcase name="case"><properties><property name="multiline" value="Bearer&#10;' +
      'y'.repeat(24) +
      '"/></properties></testcase>',
  );
  const { index, reports } = await runReport(t, xml, proof);
  assert.deepEqual(holding(reports, fake), []);
  assert.deepEqual(
    index.values,
    reported(omitted('long', 'secret'), omitted('mixed', 'secret'), omitted('multiline', 'secret')),
  );
});

test('an unreadable proof line is still visible after name overflow', async (t) => {
  const lines = Array.from({ length: 1001 }, (_, i) => 'a' + i + '=1\n').join('');
  for (const proof of [lines + 'unfinished=2', 'broken\n' + lines]) {
    const { index } = await runReport(t, PASSED, Buffer.from(proof));
    assert.equal(index.values?.problem, 'unreadable_values');
    assert.equal(index.values.names.length, 1000);
  }
});

test('command reports cannot claim unmatched cases through a custom suite name', async (t) => {
  const xml =
    '<testsuites><testsuite name="custom-suite" errors="0" failures="0" skipped="0" tests="3">' +
    '<testcase classname="tests.test_order" name="test_stock"><properties><property name="balance-after" value="2"/></properties></testcase>' +
    '</testsuite></testsuites>';
  const { index } = await runReport(t, xml);
  assert.deepEqual(index.values, { problem: 'unreadable_values', names: [] });
});

test('only empty lines may be skipped and names cannot hide controls or an extra byte order mark', async (t) => {
  for (const line of [
    '\r\r\n',
    '\t\n',
    '   \n',
    '\u000bother=3\n',
    'other\t=3\n',
    '\ufeffother=3\n',
  ]) {
    const { index } = await runReport(t, PASSED, Buffer.from('balance-after=2\n' + line));
    assert.deepEqual(
      index.values,
      { problem: 'unreadable_values', names: [balance] },
      JSON.stringify(line),
    );
  }
});

test('a literal quote entity outside a Node case name is unambiguous', async (t) => {
  const { index } = await runReport(
    t,
    suite(
      '<testcase name="case"><properties><property name="word" value="&amp;quot;"/></properties></testcase>',
    ),
    Buffer.from('line=&quot;\n'),
  );
  assert.deepEqual(index.values, reported(named('line', '&quot;'), named('word', '&quot;')));
});

test('old indexes still read but malformed values cannot pass as observations', async (t) => {
  const { index } = await runReport(t, PASSED);
  const read = (values: unknown) =>
    readIndex(Buffer.from(JSON.stringify({ ...index, values })), 'tests');
  assert.ok(read(undefined));
  for (const bad of [
    null,
    {},
    reported(named('!', '2')),
    reported(named('total', '2', '2')),
    reported(balance, balance),
    reported(named('total', '1', '2', '3')),
    reported(omitted('total', 'other')),
  ]) {
    assert.equal(read(bad), null);
  }
  assert.deepEqual(read(reported())?.values, reported());
});
