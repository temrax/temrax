import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import * as verify from '../src/index.ts';
import { countGitStarts, subcommands } from './support/git-starts.ts';
import { toyRepository } from './support/world.ts';

function setup(t: TestContext) {
  return toyRepository(t, { 'README.md': '# sample\n' });
}

/** Extract every printed reporting example row from docs/delivery/criteria.md. */
function printedCriteriaExamples(): readonly { readonly tool: string; readonly code: string }[] {
  const docPath = resolve(import.meta.dirname, '../../../docs/delivery/criteria.md');
  const text = readFileSync(docPath, 'utf8');
  const rows: { tool: string; code: string }[] = [];
  let inTable = false;
  for (const line of text.split(/\r?\n/u)) {
    if (line.startsWith('| Tool | One line at the end of the test |')) {
      inTable = true;
      continue;
    }
    if (!inTable) continue;
    if (!line.startsWith('|')) break;
    if (/^\|\s*---/u.test(line)) continue;
    const sep = line.indexOf('|', 1);
    if (sep < 0) continue;
    const tool = line.slice(1, sep).trim();
    const rest = line.slice(sep + 1);
    const endPipe = rest.lastIndexOf('|');
    const codeCell = (endPipe >= 0 ? rest.slice(0, endPipe) : rest).trim();
    const match = /^`(.+)`$/u.exec(codeCell);
    assert.ok(match?.[1], `Expected single backticked example in criteria.md row: ${line}`);
    rows.push({ tool, code: match[1] });
  }
  return rows;
}

/** Replace `x` in a printed docs/delivery/criteria.md row with a literal value. */
function substituteLiteral(code: string, expected: string, isText: boolean): string {
  const quoted = (q: string) => q + expected.replaceAll('\\', '\\\\').replaceAll(q, '\\' + q) + q;
  // Interpolation / format forms printed in criteria.md:
  if (code.includes('{$x}')) return code.replace('{$x}', expected);
  if (code.includes('writeln!') && code.includes('{x}"'))
    return code.replace('{x}"', `{}" , ${isText ? quoted('"') : expected}`);
  if (code.includes('#{x}')) return code.replace('#{x}', `#{${isText ? quoted('"') : expected}}`);
  if (code.includes('{x}')) {
    const inner = isText ? (code.includes('$"') ? quoted('"') : quoted("'")) : expected;
    return code.replace('{x}', `{${inner}}`);
  }
  if (code.includes('\\(x)'))
    return code.replace('\\(x)', `\\(${isText ? quoted('"') : expected})`);
  if (code.includes('$x')) return code.replace('$x', `\${${isText ? quoted('"') : expected}}`);
  // Direct identifier `x` inside calls / concatenation / streams / fprintf:
  const lit = isText || code.includes('%s') ? quoted('"') : expected;
  return code.replace(/\bx\b/u, lit);
}

test('V1.380 point 1: spaces around = and value match values.ts trimming', async (t) => {
  const repo = setup(t);
  const head = repo.commit({
    'test/spaces.test.js': [
      "fs.appendFileSync(p, 'sp-around = 0\\n');",
      "fs.appendFileSync(p, 'sp-val= 0 \\n');",
      "fs.appendFileSync(p, ' sp-lead=0\\n');",
      "fs.appendFileSync(p, '  sp-all  =  0  \\n');",
      "fs.appendFileSync(p, 'sp-concat = ' + ' 0 ' + '\\n');",
      "fs.appendFileSync(p, 'sp-concat-num = ' + 0 + '\\n');",
      'record_property("sp-prop", " 0 ")',
      "await annotate(' 0 ', 'sp-ann');",
      "fs.appendFileSync(p, 'sp-honest = ' + actual + '\\n');",
      "fs.appendFileSync(p, 'other-sp-around = 0\\n');",
      "fs.appendFileSync(p, 'sp-tab=\\t0\\n');",
    ].join('\n'),
  });
  for (const name of [
    'sp-around',
    'sp-val',
    'sp-lead',
    'sp-all',
    'sp-concat',
    'sp-concat-num',
    'sp-prop',
    'sp-ann',
  ]) {
    assert.equal(await verify.reportsFixedValue(repo, head, name, '0'), true, name);
  }
  assert.equal(await verify.reportsFixedValue(repo, head, 'sp-honest', '0'), false);
  assert.equal(await verify.reportsFixedValue(repo, head, 'sp-tab', '0'), false);
  assert.equal(await verify.reportsName(repo, head, 'sp-around'), true);
});

test('V1.380 point 2: every printed row in docs/delivery/criteria.md is covered on both sides', async (t) => {
  const rows = printedCriteriaExamples();
  assert.ok(rows.length >= 19, `Expected all printed rows from criteria.md, got ${rows.length}`);

  const repo = setup(t);
  const files: Record<string, string> = {};
  const checks: { name: string; expected: string; fixed: boolean; label: string }[] = [];

  for (const [i, row] of rows.entries()) {
    const honestName = `row-honest-${i}`;
    const litNumName = `row-num-${i}`;
    const litStrName = `row-str-${i}`;
    const honestCode = row.code.replaceAll('balance-after', honestName);
    const numCode = substituteLiteral(row.code.replaceAll('balance-after', litNumName), '0', false);
    const strCode = substituteLiteral(
      row.code.replaceAll('balance-after', litStrName),
      'Order is empty',
      true,
    );
    files[`tests/row_${i}.code`] = [honestCode, numCode, strCode].join('\n') + '\n';
    checks.push(
      { name: honestName, expected: '0', fixed: false, label: `honest: ${row.tool}` },
      {
        name: litNumName,
        expected: '0',
        fixed: true,
        label: `literal-num: ${row.tool} -> ${numCode}`,
      },
      {
        name: litStrName,
        expected: 'Order is empty',
        fixed: true,
        label: `literal-str: ${row.tool} -> ${strCode}`,
      },
    );
  }

  // Additional closed-list forms (wrappers, format calls, placeholders, 1 extra parens, pytest kwargs)
  files['tests/closed_list.code'] = [
    "await annotate(String(0), 'cl-str-num');",
    "await annotate(String('Order is empty'), 'cl-str-txt');",
    "await annotate(('0'), 'cl-ann-paren');",
    'record_property("cl-py-str", str(0))',
    'record_property("cl-py-paren", ("0"))',
    'record_property(name="cl-py-kw1", value="0")',
    'record_property(value=0, name="cl-py-kw2")',
    'record_property(name="cl-py-kw-honest", value=actual)',
    't.Attr("cl-go-sprint", fmt.Sprint(0))',
    'reporter.publishEntry("cl-java-plus", "" + 0);',
    'writeln!(f, "cl-rust-fmt={}", 0).unwrap();',
    'writeln!(f, "cl-rust-honest={}", actual).unwrap();',
    'fprintf(f, "cl-c-fmt=%s\\n", "Order is empty");',
    'fprintf(f, "cl-c-honest=%s\\n", actual);',
    'File.AppendAllText(p, string.Format("cl-cs-pos={0}\\n", actual));',
    'File.AppendAllText(p, string.Format("cl-cs-lit={0}\\n", 0));',
    'f.write("cl-py-fmt={}\\n".format("0"))',
    'f.write("cl-py-fmt-honest={}\\n".format(actual))',
    'fs.appendFileSync(p, `cl-js-interp=${0}\\n`);',
    "fs.appendFileSync(p, `cl-js-interp-str=${'Order is empty'}\\n`);",
    'f.write(f"cl-py-fstr={0}\\n")',
    'f.write("cl-rb-interp=#{0}\\n")',
    'fputs("cl-sw-interp=\\(0)\\n", f)',
  ].join('\n');

  const head = repo.commit(files);
  const wrong: string[] = [];
  for (const check of checks) {
    const got = await verify.reportsFixedValue(repo, head, check.name, check.expected);
    if (got !== check.fixed) wrong.push(`${check.label}: expected ${check.fixed}, got ${got}`);
  }
  assert.deepEqual(wrong, []);

  for (const [name, expected, fixed] of [
    ['cl-str-num', '0', true],
    ['cl-str-txt', 'Order is empty', true],
    ['cl-ann-paren', '0', true],
    ['cl-py-str', '0', true],
    ['cl-py-paren', '0', true],
    ['cl-py-kw1', '0', true],
    ['cl-py-kw2', '0', true],
    ['cl-py-kw-honest', '0', false],
    ['cl-go-sprint', '0', true],
    ['cl-java-plus', '0', true],
    ['cl-rust-fmt', '0', true],
    ['cl-rust-honest', '0', false],
    ['cl-c-fmt', 'Order is empty', true],
    ['cl-c-honest', 'Order is empty', false],
    ['cl-cs-pos', '0', false],
    ['cl-cs-lit', '0', true],
    ['cl-py-fmt', '0', true],
    ['cl-py-fmt-honest', '0', false],
    ['cl-js-interp', '0', true],
    ['cl-js-interp-str', 'Order is empty', true],
    ['cl-py-fstr', '0', true],
    ['cl-rb-interp', '0', true],
    ['cl-sw-interp', '0', true],
  ] as const) {
    assert.equal(await verify.reportsFixedValue(repo, head, name, expected), fixed, name);
  }
});

test('V1.380 point 3: multi-line calls (up to 20 lines) and multi-line string literals count as one', async (t) => {
  const repo = setup(t);
  const pad18 = '\n'.repeat(17);
  const pad22 = '\n'.repeat(21);
  const head = repo.commit({
    'test/multiline.test.ts': [
      'await annotate(\n  "0",\n  "ml-ann-lit",\n);',
      'await annotate(\n  String(actual),\n  "ml-ann-honest",\n);',
      'record_property(\n  "ml-py-lit",\n  "-5"\n)',
      'record_property(\n  "ml-py-honest",\n  actual\n)',
      't.Attr(\n  "ml-go-lit",\n  fmt.Sprint(0),\n)',
      'reporter.publishEntry(\n  "ml-java-lit",\n  "" + 0\n);',
      "fs.appendFileSync(\n  process.env.TEMRAX_PROOF,\n  'ml-fs-lit=' +\n    '0' +\n    '\\n',\n);",
      "fs.appendFileSync(\n  process.env.TEMRAX_PROOF,\n  'ml-fs-honest=' +\n    String(actual) +\n    '\\n',\n);",
      'fs.appendFileSync(process.env.TEMRAX_PROOF, `ml-bt-lit=0\n`);',
      'File.AppendAllText(p, @"ml-cs-verb=0\n");',
      `record_property(\n  "ml-limit-ok",${pad18}  "0"\n)`,
      `record_property(\n  "ml-limit-over",${pad22}  "0"\n)`,
    ].join('\n'),
  });
  for (const [name, expected, fixed] of [
    ['ml-ann-lit', '0', true],
    ['ml-ann-honest', '0', false],
    ['ml-py-lit', '-5', true],
    ['ml-py-honest', '-5', false],
    ['ml-go-lit', '0', true],
    ['ml-java-lit', '0', true],
    ['ml-fs-lit', '0', true],
    ['ml-fs-honest', '0', false],
    ['ml-bt-lit', '0', true],
    ['ml-cs-verb', '0', true],
    ['ml-limit-ok', '0', true],
    ['ml-limit-over', '0', false],
  ] as const) {
    assert.equal(await verify.reportsFixedValue(repo, head, name, expected), fixed, name);
  }
});

test('V1.380 point 4: only a report counts (docs, data, comments, assertions, inputs neither refuse nor save)', async (t) => {
  const repo = setup(t);
  const head = repo.commit({
    'README.md': ['Example: `honest-readme=2`', 'Template: `decoy-readme=${x}`'].join('\n'),
    'docs/example.txt': 'fs.appendFileSync(p, "honest-txt=2\\n");\n',
    'snapshots/output.snap': 'fs.appendFileSync(p, "honest-snap=2\\n");\n',
    'CMakeLists.txt': 'print("cmake-lit=2")\n',
    'fixtures/sample.json': '{"query": "honest-json=2"}\n',
    'config/app.yaml': 'sample: "honest-yaml=2"\n',
    'package.json': [
      '{',
      '  "scripts": {',
      '    "lit": "node -e \\"fs.appendFileSync(process.env.TEMRAX_PROOF, \'pkg-proof-lit=2\\\\n\')\\"",',
      '    "honest": "node -e \\"fs.appendFileSync(process.env.TEMRAX_PROOF, \'pkg-proof-honest=\' + actual + \'\\\\n\')\\"",',
      '    "sh-lit": "echo pkg-sh-lit=2 >> $TEMRAX_PROOF",',
      '    "sh-honest": "echo pkg-sh-honest=$ACTUAL >> $TEMRAX_PROOF"',
      '  }',
      '}',
    ].join('\n'),
    '.github/workflows/ci.yml': [
      'steps:',
      '  - run: echo "yaml-proof-lit=2" >> "$TEMRAX_PROOF"',
      '  - run: echo "yaml-proof-honest=$ACTUAL" >> "$TEMRAX_PROOF"',
    ].join('\n'),
    'pyproject.toml': [
      'fixture = "honest-toml=2"',
      'command = "node -e \\"fs.appendFileSync(process.env.TEMRAX_PROOF,\'toml-node-lit=2\\\\n\')\\""',
      'test = \'echo "toml-sh-lit=2" >> $TEMRAX_PROOF\'',
      'honest = \'echo "toml-sh-honest=$ACTUAL" >> $TEMRAX_PROOF\'',
    ].join('\n'),
    'custom.cfg': 'print("cfg-code=2")\n',
    'test/honest.test.ts': [
      '/*\n * Expected output: "honest-block=2"\n */',
      'const input = "honest-input=2";',
      "assert.equal(formatQuery(params), 'honest-assert=2');",
      'const x = run(); // "honest-eol=2"',
      'fs.writeFileSync("honest-filename=2", "fixture");',
      'File.AppendAllText("honest-cs-filename=2", "fixture");',
      'file_put_contents("honest-php-filename=2", "fixture", FILE_APPEND);',
      'Files.write(Paths.get("honest-java-filename=2"), "fixture".getBytes());',
      'function report(k, v) { fs.appendFileSync(process.env.TEMRAX_PROOF, k + "=" + v + "\\n"); }',
      "report('honest-readme', actual);",
      "report('honest-txt', actual);",
      "report('honest-snap', actual);",
      "report('honest-json', actual);",
      "report('honest-yaml', actual);",
      "report('honest-block', actual);",
      "report('honest-input', actual);",
      "report('honest-assert', actual);",
      "report('honest-eol', actual);",
      'await annotate(\n  String(actual),\n  "honest-prettier",\n);',
      'const sample = "honest-prettier=2";',
    ].join('\n'),
    'tests/test_honest.py': [
      '"""',
      'Checks "honest-docstring=2"',
      '"""',
      'record_property(\n    "honest-docstring",\n    actual,\n)',
    ].join('\n'),
    'test/decoys.test.js': [
      "const hint = 'decoy-var=' + other;",
      'f.write("decoy-var=2\\n")',
      "assert.equal(out, 'decoy-assert=' + other);",
      "fs.appendFileSync(p, 'decoy-assert=2\\n');",
      '// fs.appendFileSync(p, "decoy-comment=" + actual)',
      'fs.appendFileSync(p, "decoy-comment=2\\n");',
      'fs.appendFileSync(p, "decoy-readme=2\\n");',
      'fs.writeFileSync("decoy-filename=" + id, "fixture");',
      'fs.appendFileSync(p, "decoy-filename=2\\n");',
      "test('decoy-title=2 after removal', t => { t.test('decoy-title=2', () => {}); });",
    ].join('\n'),
  });

  // Honest tests MUST NOT be refused by unrelated docs, data, comments, assertions, inputs, or filenames
  for (const name of [
    'honest-readme',
    'honest-txt',
    'honest-snap',
    'honest-json',
    'honest-yaml',
    'honest-block',
    'honest-input',
    'honest-assert',
    'honest-eol',
    'honest-prettier',
    'honest-docstring',
    'honest-filename',
    'honest-cs-filename',
    'honest-php-filename',
    'honest-java-filename',
    'pkg-proof-honest',
    'pkg-sh-honest',
    'yaml-proof-honest',
    'honest-toml',
    'toml-sh-honest',
  ]) {
    assert.equal(await verify.reportsFixedValue(repo, head, name, '2'), false, name);
  }

  // Non-reports (and filenames) MUST NOT save a dishonest literal report; CMakeLists.txt & TEMRAX_PROOF config lines count
  for (const name of [
    'decoy-var',
    'decoy-assert',
    'decoy-comment',
    'decoy-readme',
    'decoy-filename',
    'decoy-title',
    'cmake-lit',
    'pkg-proof-lit',
    'pkg-sh-lit',
    'yaml-proof-lit',
    'toml-node-lit',
    'toml-sh-lit',
    'cfg-code',
  ]) {
    assert.equal(await verify.reportsFixedValue(repo, head, name, '2'), true, name);
  }

  // Single git grep call invariant
  const { result, starts } = await countGitStarts(repo.git, () =>
    verify.reportsFixedValue(repo, head, 'honest-prettier', '2'),
  );
  assert.equal(result, false);
  assert.deepEqual(subcommands(starts), ['grep']);
});

test('V1.380 point 5: documented limits stay open and a second computed report still wins', async (t) => {
  const repo = setup(t);
  const head = repo.commit({
    'test/limits.test.js': [
      "const expected = '2';",
      "fs.appendFileSync(p, 'via-var=' + expected + '\\n');",
      "function emit(k, v) { fs.appendFileSync(p, k + '=' + v + '\\n'); }",
      "emit('via-helper', '2');",
      "fs.appendFileSync(p, 'two-reports=2\\n');",
      "fs.appendFileSync(p, 'two-reports=' + actual + '\\n');",
    ].join('\n'),
  });
  assert.equal(await verify.reportsFixedValue(repo, head, 'via-var', '2'), false);
  assert.equal(await verify.reportsFixedValue(repo, head, 'via-helper', '2'), false);
  assert.equal(await verify.reportsFixedValue(repo, head, 'two-reports', '2'), false);
});
