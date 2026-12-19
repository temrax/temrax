import assert from 'node:assert/strict';
import { test } from 'node:test';
import { githubOrder, type GitHubRunner } from '../src/index.ts';
import { adapter, REPOSITORY } from './support/world.ts';

const title = 'V9.9 TITLE-MARK';
const template =
  'PACKAGE-MARK one\r\n- ACCEPT-MARK two  \r\n\r\n## Evidence \t\r\n\r\n- CI: EVID-MARK\r\n\r\n## Owner words  \r\n\r\nWORDS-MARK\r\n\r\n';
const expected =
  'V9.9 TITLE-MARK\n\nPACKAGE-MARK one\n- ACCEPT-MARK two\n\n## Owner words\n\nWORDS-MARK';

function read(body: string | null, heading = title, graphql = false) {
  const pullRequest = { title: heading, body };
  const runner: GitHubRunner = {
    async run(args) {
      assert.equal(args[1] === 'graphql', graphql);
      const reply = graphql ? { data: { repository: { pullRequest } } } : pullRequest;
      return { exit: 0, stdout: Buffer.from(JSON.stringify(reply)) };
    },
  };
  return githubOrder(
    graphql ? adapter(runner, { repository: 'unused', git: 'unused' }) : runner,
    REPOSITORY,
    7,
  );
}

test('REST normalizes the template before excluding delivery evidence', async () => {
  assert.equal(await read(template), expected);
});

test('the GraphQL adapter returns the same literal QA order', async () => {
  assert.equal(await read(template, title, true), expected);
});

test('the next heading and all later sections remain part of the order', async () => {
  const body =
    'PACKAGE-MARK\n\n## Evidence\n\nEVID-MARK\n\n### Follow-up\n\nNEXT-MARK\n\n## Owner words\n\nWORDS-MARK\n\n## Appendix\n\nLAST-MARK';
  assert.equal(
    await read(body),
    'V9.9 TITLE-MARK\n\nPACKAGE-MARK\n\n### Follow-up\n\nNEXT-MARK\n\n## Owner words\n\nWORDS-MARK\n\n## Appendix\n\nLAST-MARK',
  );
  for (const heading of ['# More', '## More', '   #### More', '#####\tMore', '###### More']) {
    assert.equal(
      await read('P\n## Evidence\nE\n' + heading + '\nNext\n## Owner words\nW'),
      title + '\n\nP\n' + heading + '\nNext\n## Owner words\nW',
    );
  }
});

test('only body lines delimit evidence', async () => {
  assert.equal(
    await read('P\n\n## Owner words\n\nW', '## Evidence'),
    '## Evidence\n\nP\n\n## Owner words\n\nW',
  );
  assert.equal(
    await read('P\n## Evidence\nE\n## Owner words\nW', '## Evidence'),
    '## Evidence\n\nP\n## Owner words\nW',
  );
});

for (const [name, body] of [
  ['duplicate evidence', 'P\n## Evidence\nEVID-MARK\n## Evidence\nE2\n## Owner words\nW'],
  ['duplicate owner words', 'P\n## Evidence\nEVID-MARK\n## Owner words\nW\n## Owner words\nW2'],
  ['missing owner words', 'P\n## Evidence\nEVID-MARK\n## Notes\nW'],
  ['missing evidence', 'P\nEVID-MARK\n## Owner words\nW'],
  ['wrong level', 'P\n### Evidence\nEVID-MARK\n## Owner words\nW'],
  ['wrong case', 'P\n## evidence\nEVID-MARK\n## Owner words\nW'],
  ['altered label', 'P\n## Evidence:\nEVID-MARK\n## Owner words\nW'],
  ['altered owner words', 'P\n## Evidence\nEVID-MARK\n## Owner Words\nW'],
  ['reversed', 'P\n## Owner words\nW\n## Evidence\nEVID-MARK'],
  ['missing package', '## Evidence\nEVID-MARK\n## Owner words\nW'],
  ['blank package', '\n\n## Evidence\nEVID-MARK\n## Owner words\nW'],
  ['mixed markers', 'P\n## Evidence\nEVID-MARK\n### Evidence\nE2\n## Owner words\nW'],
  ['underlined heading', 'P\n## Evidence\nEVID-MARK\n\nNotes\n=====\nNext\n## Owner words\nW'],
  ['commented marker', 'P\n<!--\n## Evidence\nEVID-MARK\n-->\n## Owner words\nW'],
  ['commented boundary', 'P\n## Evidence\nEVID-MARK\n<!--\n## Notes\n-->\n## Owner words\nW'],
  ['fenced owner words', 'P\n## Evidence\nEVID-MARK\n### Next\n~~~\n## Owner words\nW\n~~~'],
  ['fenced marker', 'P\n~~~md\n## Evidence\nEVID-MARK\n~~~\n## Owner words\nW'],
] as const) {
  test('keep the entire order for ' + name, async () => {
    assert.equal(await read(body), title + '\n\n' + body);
    const edited = body.replace('EVID-MARK', 'Updated');
    assert.equal(await read(edited), title + '\n\n' + edited);
  });
}

test('an empty section still has a boundary and ordinary fenced examples remain bound', async () => {
  assert.equal(
    await read('# Package\n## Evidence\nE\n## Owner words\nW'),
    title + '\n\n# Package\n## Owner words\nW',
  );
  const body = 'P\n~~~\nexample\n~~~\n## Evidence\n## Owner words\nW';
  assert.equal(await read(body), title + '\n\nP\n~~~\nexample\n~~~\n## Owner words\nW');
});

test('keep normalization and input checks for absent, ambiguous and malformed text', async () => {
  assert.equal(await read(null), title);
  assert.equal(
    await read('P  \r\n## Evidence\r\nEVID-MARK \t\r\n'),
    title + '\n\nP\n## Evidence\nEVID-MARK',
  );
  assert.equal(await read(template.replace('EVID-MARK', '\ud800')), null);
});

for (const [name, prefix, example] of [
  ['an inline backtick span', '```foo```', '```'],
  ['an inline comment opener', 'Use `<!--` here', '```md\n-->'],
] as const) {
  test(name + ' leaves real template headings visible', async () => {
    const body = prefix + '\n## Evidence\nE\n## Owner words\nW';
    assert.equal(await read(body), title + '\n\n' + prefix + '\n## Owner words\nW');
  });

  test(name + ' cannot hide prose between two fenced examples', async () => {
    const body = [
      prefix,
      example,
      '## Evidence',
      'E',
      '```',
      'Acceptance',
      '```',
      '## Owner words',
      'W',
      '```',
    ].join('\n');
    assert.equal(await read(body), title + '\n\n' + body);
    const edited = body.replace('Acceptance', 'Changed');
    assert.equal(await read(edited), title + '\n\n' + edited);
  });
}
