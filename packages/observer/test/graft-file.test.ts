// V1.195: `info/grafts` of a repository gives a commit other parents, for every Git that reads it. The
// observer reads the parents that the commits themselves name. Repositories and events are invented.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseObserverEvent } from '@temrax/schema/observer-event';
import { journalLines, openDestination, readJournal, streamLayout } from '../src/index.ts';
import { isAncestor, mergedTrees, offMainGraph, rangeGraph } from '../src/local-git.ts';
import { git, intervention, settings, world } from './support/world.ts';

function graft(root: string, line: string) {
  mkdirSync(join(root, '.git', 'info'), { recursive: true });
  writeFileSync(join(root, '.git', 'info', 'grafts'), line);
}
const ask = (root: string, ...args: string[]) => git(root, ...args).trim();

test('the parents and merges that the observer reads are those of the commits, whatever a graft file says', async (t) => {
  const root = world(t);
  const commit = (name: string, text: string) => {
    writeFileSync(join(root, name), text);
    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '--no-gpg-sign', '-m', name);
    return ask(root, 'rev-parse', 'HEAD');
  };
  const fork = commit('price.txt', 'price 1\n');
  const base = commit('price.txt', 'price 2\n');
  git(root, 'checkout', '--quiet', '-b', 'topic', fork);
  const head = commit('cart.txt', 'cart 2\n');
  const answers = async () => ({
    graph: (await offMainGraph(root, [head], base)).get(head)?.parents,
    range: (await rangeGraph(root, head, [])).get(head),
    merged: await mergedTrees(root, [{ onto: base, head }]),
    ancestor: await isAncestor(root, base, head),
  });
  const without = await answers();
  const merge = () => ask(root, 'merge-tree', '--write-tree', base, head);
  const tree = merge();
  assert.deepEqual(without, { graph: [fork], range: [fork], merged: [tree], ancestor: false });
  graft(root, `${head} ${base}\n`);
  // Git by itself takes the other parent from it, and its merge loses what main has changed.
  assert.equal(ask(root, 'rev-list', '--parents', '-n', '1', head), `${head} ${base}`);
  assert.notEqual(merge(), tree);
  assert.deepEqual(await answers(), without);
});

test("the journal's chain is that of its commits, whatever a graft file says", async (t) => {
  const root = world(t);
  const layout = streamLayout(root, settings(), 'operational');
  const append = async () => {
    const destination = openDestination(layout, 'git-ref');
    const event = parseObserverEvent(JSON.stringify(intervention()));
    const { tip } = await readJournal(destination);
    await destination.appendAll(journalLines(tip, [event], '2026-01-02T03:05:00Z', false).lines);
  };
  const read = async () => {
    const lines: string[] = [];
    for await (const line of openDestination(layout, 'git-ref').lines()) lines.push(line);
    return lines;
  };
  await append();
  await append();
  const lines = await read();
  assert.equal(lines.length, 2);
  const tip = ask(root, 'rev-parse', layout.ref);
  const start = ask(root, 'rev-parse', 'toy-main');
  const first = ask(root, 'rev-parse', `${tip}~1`);
  const count = () => ask(root, 'rev-list', '--count', tip);
  assert.equal(count(), '2');
  // The tip without a parent, and with one that is no part of the journal.
  for (const [line, listed] of [
    [`${tip}\n`, '1'],
    [`${tip} ${start} ${first}\n`, '3'],
  ] as const) {
    graft(root, line);
    assert.equal(count(), listed);
    assert.deepEqual(await read(), lines);
  }
  await append();
  assert.deepEqual((await read()).slice(0, 2), lines);
  assert.equal((await read()).length, 3);
});
