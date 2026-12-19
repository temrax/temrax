// Claim 8 at the folder option of `temrax observe --verify-results`: a missing, a relative or a
// linked folder (and a file in place of a folder) is refused at the command line with its own
// code before anything is read or written, beside its valid twin, a real folder that is read.
// The file cases of the folder are in `observe.test.ts` and `telemetry/test/verify-result.test.ts`.
// Every name and value is invented; no network, no port.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { MAIN, observed, PATTERN } from './support/observed.ts';
import { makeWorld, type World } from './support/world.ts';

const V2 = { schemaVersion: 2, observation: { predicate: 'merged-router-approval' } };

const last = (world: World) => JSON.parse(world.lines.at(-1)!) as Record<string, unknown>;

test('claim 8 at `--verify-results`: a folder that is missing, relative or linked is refused, the real folder is read', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, V2);
  const fixture = readFileSync(
    new URL('../../telemetry/test/fixtures/verify-result-v1.json', import.meta.url),
    'utf8',
  );
  const results = join(world.root, 'verify-results');
  mkdirSync(join(results, 'merged'), { recursive: true });
  writeFileSync(
    join(results, 'merged', 'verify-result.json'),
    fixture.replace('1'.repeat(40), project.merged),
  );
  const argv = (...folders: string[]) => [
    'observe',
    '--repository',
    project.repository,
    '--main',
    MAIN,
    '--root',
    project.store,
    '--delivery-pattern',
    PATTERN,
    '--router-results',
    project.runs,
    ...folders.flatMap((folder) => ['--verify-results', folder]),
  ];
  // What a refused line must leave alone: the namespace below the external root and the results.
  const namespace = join(project.store, '.temrax');
  rmSync(namespace, { recursive: true, force: true });
  const resultsBefore = world.listing(results);

  // A link, a junction on Windows, to the real folder, and a link among the parents of one.
  const linked = join(world.root, 'results-link');
  symlinkSync(results, linked, 'junction');
  const file = join(world.root, 'results-file');
  writeFileSync(file, 'not a folder\n');
  const refused: [string, string[], string, number][] = [
    ['a missing folder', [join(world.root, 'missing')], 'source_missing', EXIT.refused],
    ['a relative folder', ['verify-results'], 'invalid_option', EXIT.refused],
    [
      'a relative folder with a parent step',
      [`..${sep}verify-results`],
      'invalid_option',
      EXIT.refused,
    ],
    ['a linked folder', [linked], 'source_refused', EXIT.refused],
    [
      'a linked folder with a trailing separator',
      [`${linked}${sep}`],
      'source_refused',
      EXIT.refused,
    ],
    ['a linked folder spelled with a dot', [`${linked}${sep}.`], 'source_refused', EXIT.refused],
    ['a folder below a link', [join(linked, 'merged')], 'source_refused', EXIT.refused],
    ['a file in place of the folder', [file], 'source_refused', EXIT.refused],
    // One bad folder among valid ones refuses the whole line.
    [
      'a valid folder and a missing one',
      [results, join(world.root, 'missing')],
      'source_missing',
      EXIT.refused,
    ],
    ['a valid folder and a linked one', [results, linked], 'source_refused', EXIT.refused],
  ];
  for (const [name, folders, code, exit] of refused) {
    assert.equal(await run(argv(...folders), world.host), exit, name);
    assert.equal(last(world).refusal, code, name);
    assert.equal(existsSync(namespace), false, `${name}: nothing is written`);
  }
  assert.deepEqual(world.listing(results), resultsBefore, 'the folder is untouched');

  // The valid twin: the real folder is read, the result of the merged head is one outcome.
  assert.equal(await run(argv(results), world.host), EXIT.passed);
  assert.equal(existsSync(namespace), true);
  const report = JSON.parse(
    readFileSync(join(project.store, last(world).reportJson as string), 'utf8'),
  );
  assert.deepEqual(
    report.run.sources.find((source: { adapter: string }) => source.adapter === 'verify-result'),
    { adapter: 'verify-result', read: 1, refused: 0, lines: 0, outside: 0, outsideMembers: [] },
  );
  assert.deepEqual(world.listing(results), resultsBefore, 'the folder is only read');
});
