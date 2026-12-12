// Claim 20 (REQ-OBS-006, REQ-OBS-009): canaries in free text, paths and session identifiers stay
// absent from every written byte while the allowed fields are kept. Each refusal has its twin.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { filterEvent, filterStored, readJournal, type FilterSettings } from '../src/index.ts';
import { pseudonym } from '../src/digest.ts';
import { canaries } from './support/canaries.ts';
import {
  allBytes,
  git,
  intervention,
  objectsText,
  observation,
  settings,
  world,
} from './support/world.ts';

const on: FilterSettings = { freeText: true, paths: 'pseudonymize' };
const off: FilterSettings = { freeText: false, paths: 'pseudonymize' };
const shorten: FilterSettings = { freeText: true, paths: 'shorten' };
const c: Readonly<Record<string, string>> & typeof canaries = canaries;

function kept(candidate: unknown, chosen: FilterSettings) {
  const outcome = filterEvent(candidate, chosen);
  assert.equal(outcome.status, 'kept', JSON.stringify(outcome));
  if (outcome.status !== 'kept') throw new Error('unreachable');
  return outcome;
}
const noteOf = (line: string): unknown =>
  (JSON.parse(line) as { payload: { note?: unknown } }).payload.note;

test('free text switched off: the note goes, the record and its allowed fields stay', () => {
  for (const note of [
    'owner asked to split',
    `see ${c.winpath}`,
    `session ${c.uuid}`,
    `key ${c.sk}`,
  ]) {
    const outcome = kept(intervention({ note, eventId: pseudonym('identifier', 'off') }), off);
    assert.equal(outcome.changes.note, 'dropped_free_text');
    assert.equal(noteOf(outcome.line), undefined);
    for (const canary of [note, c.winpath, c.uuid, c.sk, 'canary-person'])
      assert.ok(!outcome.line.includes(canary));
    const twin = kept(intervention({ eventId: pseudonym('identifier', 'off') }), off);
    assert.equal(outcome.line, twin.line, 'the record equals its twin without the note');
    assert.equal(outcome.event.kind, 'intervention');
    assert.deepEqual(outcome.event.payload, { class: 'clarification', count: 2 });
  }
});

test('free text counts as switched on only when it is exactly true', () => {
  for (const freeText of ['true', 1, {}, null] as unknown[]) {
    const outcome = kept(intervention({ note: 'plain words' }), {
      freeText,
      paths: 'pseudonymize',
    } as FilterSettings);
    assert.equal(outcome.changes.note, 'dropped_free_text');
  }
  const twin = kept(intervention({ note: 'plain words' }), on);
  assert.equal(noteOf(twin.line), 'plain words');
  assert.equal(twin.changes.note, 'kept');
});

const pathForms = ['winpath', 'winpath-fwd', 'posixhome', 'share', 'tilde', 'fileurl', 'weburl'];

test('every path form in a note is pseudonymized and absent; the note and record stay', () => {
  for (const form of pathForms) {
    const path = c[form]!;
    const outcome = kept(intervention({ note: `see ${path} now` }), on);
    assert.match(String(noteOf(outcome.line)), /^see path-[0-9a-f]{12} now$/u, form);
    assert.ok(!outcome.line.includes(path), form);
    assert.ok(
      !outcome.line.includes('canary-person') && !outcome.line.includes('canary-host'),
      form,
    );
    assert.equal(outcome.changes.paths, 1, form);
    assert.equal(outcome.changes.note, 'rewritten');
  }
});

test('shortening keeps only the last segment of each path form', () => {
  const expected: Record<string, string> = {
    winpath: '…/plan.txt',
    'winpath-fwd': '…/plan.txt',
    posixhome: '…/plan.txt',
    share: '…/plan.txt',
    tilde: '…/canary-plan.txt',
    fileurl: '…/plan.txt',
    weburl: '…/plan',
  };
  for (const form of pathForms) {
    const outcome = kept(intervention({ note: `(${c[form]}).` }), shorten);
    assert.equal(noteOf(outcome.line), `(${expected[form]}).`, form);
    assert.ok(!outcome.line.includes('canary-person') && !outcome.line.includes('private'), form);
  }
});

test('a path with spaces continues over words with separators; key= and parentheses start one', () => {
  const spaced = kept(intervention({ note: `open ${c['winpath-spaces']} today` }), shorten);
  assert.equal(noteOf(spaced.line), 'open …/plan.txt today');
  for (const fragment of ['Canary Person', 'Canary', 'My Notes'])
    assert.ok(!spaced.line.includes(fragment));
  const keyed = kept(intervention({ note: `file=${c.posixhome}; done` }), shorten);
  assert.equal(noteOf(keyed.line), 'file=…/plan.txt; done');
  const plain = kept(intervention({ note: 'either/or and 3/4 stay words' }), shorten);
  assert.equal(noteOf(plain.line), 'either/or and 3/4 stay words');
  assert.equal(plain.changes.note, 'kept');
});

test('a rooted or home path starts after any character but a letter, digit or underscore', () => {
  const before = [
    String.fromCharCode(0xa0),
    '>',
    '|',
    '-',
    String.fromCharCode(0xff1a),
    String.fromCharCode(0x2192),
    '_',
    '*',
    '.',
  ];
  for (const mark of before)
    for (const form of ['posixhome', 'tilde']) {
      const outcome = kept(intervention({ note: `voir${mark}${c[form]} fin` }), on);
      assert.ok(!outcome.line.includes(c[form]!), `${form} after ${mark.codePointAt(0)}`);
      assert.ok(!outcome.line.includes('canary-person') && !outcome.line.includes('private/'));
      // The path itself is recognized and replaced; the note stays.
      assert.equal(outcome.changes.note, 'rewritten', `${form} after ${mark.codePointAt(0)}`);
      assert.equal(outcome.changes.paths, 1);
    }
  // After a letter or digit of any script the slash stays a separator inside a word: no change.
  const words = kept(intervention({ note: 'either/or, 3/4, é/x and n/a stay' }), on);
  assert.equal(noteOf(words.line), 'either/or, 3/4, é/x and n/a stay');
});

test('anything left that looks like part of a path drops the note', () => {
  const back = String.fromCharCode(92);
  const leftovers = [`Project${back}client${back}plan.txt is cut`, `a${back}b`];
  for (const note of leftovers) {
    const outcome = kept(intervention({ note }), on);
    assert.equal(outcome.changes.note, 'dropped_shape', note);
    assert.ok(!outcome.line.includes('canary-person'));
  }
});

test('filtering a filtered record changes nothing (the collector filters again)', () => {
  const note = `see ${c['winpath-spaces']} and ${c.tilde}, thread ${c.uuid}`;
  for (const chosen of [on, shorten]) {
    const once = kept(intervention({ note, session: c.uuid2 }), chosen);
    const twice = filterStored(once.event, chosen);
    assert.equal(twice.status, 'kept');
    if (twice.status !== 'kept') return;
    assert.equal(twice.line, once.line);
    assert.deepEqual(
      [twice.changes.session, twice.changes.note, twice.changes.paths, twice.changes.identifiers],
      ['kept', 'kept', 0, 0],
    );
  }
});

test('the same path always gets the same pseudonym; another path another one', () => {
  const first = noteOf(kept(intervention({ note: c.winpath }), on).line);
  const again = noteOf(kept(intervention({ note: c.winpath }), on).line);
  const other = noteOf(kept(intervention({ note: c.posixhome }), on).line);
  assert.equal(first, again);
  assert.notEqual(first, other);
  assert.equal(first, `path-${pseudonym('path', c.winpath!).slice(0, 12)}`);
});

test('identifiers of the UUID form in a note become pseudonyms', () => {
  for (const value of [c.uuid!, c.UUID!]) {
    const outcome = kept(intervention({ note: `thread ${value} stalled` }), on);
    assert.equal(
      noteOf(outcome.line),
      `thread id-${pseudonym('identifier', c.uuid!).slice(0, 12)} stalled`,
    );
    assert.ok(!outcome.line.toLowerCase().includes(c.uuid!));
    assert.equal(outcome.changes.identifiers, 1);
  }
});

test('a candidate session identifier always becomes its pseudonym, whatever its shape', () => {
  for (const value of [c.uuid!, 'toy-session-7', 'e'.repeat(64), pseudonym('session', c.uuid!)]) {
    const outcome = kept(intervention({ session: value }), on);
    assert.equal(outcome.event.context.session, pseudonym('session', value));
    assert.ok(!outcome.line.includes(value));
    assert.equal(outcome.changes.session, 'pseudonymized');
  }
  assert.equal(kept(intervention(), on).changes.session, 'absent');
  // The collector's second pass keeps the pseudonym the emitter wrote.
  const stored = kept(intervention({ session: c.uuid }), on);
  const again = filterStored(stored.event, on);
  assert.equal(again.status === 'kept' && again.line, stored.line);
});

test('secret shapes in a note drop the whole note and keep the record', () => {
  const secrets = [
    'sk',
    'ghp',
    'aws',
    'pem',
    'bearer',
    'urlcred',
    'urlquery',
    'jwt',
    'email',
    'longtoken',
    'assign',
  ];
  for (const name of secrets) {
    const outcome = kept(intervention({ note: `note ${c[name]} end` }), on);
    assert.equal(outcome.changes.note, 'dropped_secret', name);
    assert.equal(noteOf(outcome.line), undefined, name);
    assert.ok(!outcome.line.includes(c[name]!), name);
    assert.deepEqual(outcome.event.payload, { class: 'clarification', count: 2 }, name);
  }
});

test('a note that is empty, too long, multi-line or holds a control character is dropped', () => {
  const notes = [
    '',
    'x'.repeat(4097),
    'line one\nline two',
    `bell${String.fromCharCode(7)}`,
    `sep${String.fromCharCode(0x2028)}x`,
    `${'word '.repeat(60)}`,
  ];
  for (const note of notes) {
    const outcome = kept(intervention({ note }), on);
    assert.equal(outcome.changes.note, 'dropped_shape', JSON.stringify(note.slice(0, 20)));
    assert.equal(noteOf(outcome.line), undefined);
  }
  assert.equal(noteOf(kept(intervention({ note: 'x'.repeat(256) }), on).line), 'x'.repeat(256));
});

test('a secret or path in an identifier field refuses the record; its twin is kept', () => {
  const candidate = intervention();
  for (const [field, value, reason] of [
    ['delivery', c.sk, 'secret_value'],
    ['run', c.winpath, 'invalid_document'],
    ['client', c.posixhome, 'invalid_document'],
    ['cut', c.urlcred, 'secret_value'],
  ] as const) {
    const bad = structuredClone(candidate);
    (bad.context as Record<string, unknown>)[field] = value;
    assert.deepEqual(filterEvent(bad, on), { status: 'refused', reason }, field);
  }
  kept(candidate, on);
});

test('an extended secret shape in any field outside the note refuses the record', () => {
  const tail = 'Cn4ry7Tk9QCn4ry7Tk9Q';
  const tokens = [
    `${'gl'}pat-${tail}`,
    `${'xo'}xb-${tail}`,
    `${'np'}m_${tail}`,
    `${'AI'}za${tail}`,
    `${'ey'}J${tail.slice(0, 12)}.${'ey'}J${tail.slice(0, 12)}.${tail.slice(0, 10)}`,
  ];
  for (const token of tokens)
    for (const field of ['run', 'delivery', 'cut'] as const) {
      const candidate = intervention();
      (candidate.context as Record<string, unknown>)[field] = token;
      assert.deepEqual(filterEvent(candidate, off), { status: 'refused', reason: 'secret_value' });
      const twin = intervention();
      (twin.context as Record<string, unknown>)[field] = 'toy-plain-value';
      kept(twin, off);
    }
  const span = {
    ...intervention(),
    kind: 'time_span',
    payload: {
      span: tokens[0],
      edge: 'start',
      phase: 'toy-phase',
      activity: 'work',
      waitReason: null,
    },
  };
  assert.deepEqual(filterEvent(span, off), { status: 'refused', reason: 'secret_value' });
});

test('a secret next to an underscore or hyphen, or in the source, is still found', () => {
  const tail = 'Cn4ry7Tk9QCn4ry7Tk9Q';
  const wrapped = [
    `run_${'gl'}pat-${tail}`,
    `run_${'s'}k-${tail}`,
    `x-${'gh'}p_${tail}`,
    `id_${'ey'}J${tail.slice(0, 12)}.${'ey'}J${tail.slice(0, 12)}.${tail.slice(0, 10)}`,
    `key_${'AK'}IA${'CANARY7QCANARY7Q'}`,
  ];
  for (const token of wrapped) {
    const inContext = intervention();
    (inContext.context as Record<string, unknown>).run = token;
    assert.deepEqual(
      filterEvent(inContext, off),
      { status: 'refused', reason: 'secret_value' },
      token,
    );
    const inSource = intervention();
    (inSource.source as Record<string, unknown>).formatVersion = token;
    assert.deepEqual(
      filterEvent(inSource, off),
      { status: 'refused', reason: 'secret_value' },
      token,
    );
    const inNote = kept(intervention({ note: `see ${token} here` }), on);
    assert.equal(inNote.changes.note, 'dropped_secret', token);
    assert.ok(!inNote.line.includes(tail.slice(0, 12)));
  }
  // Words that only contain such letters stay: a shape must not continue a letter or digit.
  for (const value of [
    'task-review-2026-12-03-toy',
    'risk-assessment-for-toy-delivery',
    'toy-npm_build',
  ]) {
    const twin = intervention();
    (twin.context as Record<string, unknown>).run = value;
    assert.equal(kept(twin, off).event.context.run, value);
  }
});

test('secret-named keys written with a space or a colon drop the note', () => {
  for (const key of [
    'api key',
    'access key',
    'private key',
    'client secret',
    'session key',
    'API_KEY',
    'Token',
  ]) {
    for (const mark of [':', ' =', '=']) {
      const outcome = kept(intervention({ note: `set ${key}${mark} toy-value now` }), on);
      assert.equal(outcome.changes.note, 'dropped_secret', `${key}${mark}`);
      assert.ok(!outcome.line.includes('toy-value'));
    }
  }
  const twin = kept(intervention({ note: 'the api key rotation is planned' }), on);
  assert.equal(twin.changes.note, 'kept');
});

test('a path holding spaces of any kind and words without a separator is replaced whole', () => {
  const nbsp = String.fromCharCode(0xa0);
  const narrow = String.fromCharCode(0x202f);
  const paths = [
    ['', 'Users', 'canary-person', 'Clients', 'Acme Corp Inc', 'Q3 plan', 'budget.xlsx'].join('/'),
    ['', 'Users', 'canary-person', `Acme${nbsp}Corp`, 'budget.xlsx'].join('/'),
    ['', 'Users', 'canary-person', `Acme${narrow}Corp Inc`, 'budget.xlsx'].join('/'),
  ];
  for (const path of paths) {
    const pseudonymized = kept(intervention({ note: `see ${path} today` }), on);
    assert.match(String(noteOf(pseudonymized.line)), /^see path-[0-9a-f]{12} today$/u, path);
    const short = kept(intervention({ note: `see ${path} today` }), shorten);
    assert.equal(noteOf(short.line), 'see …/budget.xlsx today', path);
    for (const fragment of ['canary-person', 'Corp', 'Inc', 'Q3', 'Clients'])
      assert.ok(!pseudonymized.line.includes(fragment) && !short.line.includes(fragment), fragment);
  }
  // A later path is a path of its own; plain words after the last segment stay.
  const two = kept(
    intervention({ note: `from ${paths[0]} to ${canaries.posixhome} done` }),
    shorten,
  );
  assert.equal(noteOf(two.line), 'from …/budget.xlsx to …/plan.txt done');
});

test('a path after the ellipsis is still a path; only a shortened single segment is left alone', () => {
  const rooted = canaries.posixhome;
  for (const chosen of [on, shorten]) {
    const outcome = kept(intervention({ note: `Closing …${rooted}` }), chosen);
    assert.ok(!outcome.line.includes('canary-person') && !outcome.line.includes('private/'));
    assert.equal(outcome.changes.note, 'rewritten');
  }
  const shortened = kept(intervention({ note: 'see …/plan.txt' }), shorten);
  assert.deepEqual([shortened.changes.note, noteOf(shortened.line)], ['kept', 'see …/plan.txt']);
});

test('a word with two or more slashes left after the replacement drops the note', () => {
  for (const note of ['look at src/toy/plan.ts', 'a//b', 'x_y/z/w', `${'…'}/a/b`]) {
    const outcome = kept(intervention({ note }), on);
    assert.ok(['dropped_shape', 'rewritten'].includes(outcome.changes.note), note);
    const written = String(noteOf(outcome.line) ?? '');
    assert.ok(
      written.split(/\s+/u).every((word) => word.split('/').length <= 2),
      note,
    );
  }
});

test('a session-like identifier in any identifier field becomes a pseudonym, record kept', () => {
  const candidate = intervention();
  (candidate.context as Record<string, unknown>).run = c.uuid;
  (candidate.context as Record<string, unknown>).delivery = `TOY-${c.uuid2}`;
  const outcome = kept(candidate, off);
  const short = (value: string) => `id-${pseudonym('identifier', value).slice(0, 12)}`;
  assert.equal(outcome.event.context.run, short(c.uuid!));
  assert.equal(outcome.event.context.delivery, `TOY-${short(c.uuid2!)}`);
  assert.ok(!outcome.line.includes(c.uuid!) && !outcome.line.includes(c.uuid2!));
  assert.equal(outcome.changes.identifiers, 2);
  assert.equal(outcome.event.context.cut, 'TOY-CUT');
});

test('a session-like identifier joined by an underscore or a letter is still pseudonymized', () => {
  const short = (value: string) => `id-${pseudonym('identifier', value).slice(0, 12)}`;
  for (const [value, expected] of [
    [`run_${c.uuid}`, `run_${short(c.uuid!)}`],
    [`${c.uuid}_2`, `${short(c.uuid!)}_2`],
    [`${c.uuid}v2`, `${short(c.uuid!)}v2`],
    [`v${c.UUID}`, `v${short(c.uuid!)}`],
  ] as const) {
    for (const field of ['run', 'delivery', 'cut'] as const) {
      const candidate = intervention();
      (candidate.context as Record<string, unknown>)[field] = value;
      const outcome = kept(candidate, off);
      assert.equal(outcome.event.context[field], expected, `${field} ${expected}`);
      assert.ok(!outcome.line.toLowerCase().includes(c.uuid!));
    }
    const span = {
      ...intervention(),
      kind: 'time_span',
      payload: {
        span: value,
        edge: 'start',
        phase: 'toy-phase',
        activity: 'work',
        waitReason: null,
      },
    };
    const outcome = kept(span, off);
    assert.equal((outcome.event.payload as { span: string }).span, expected);
  }
});

test('prompt, answer and transcript fields refuse the record wherever they appear', () => {
  for (const place of ['top', 'context', 'payload'] as const)
    for (const field of ['prompt', 'answer', 'transcript']) {
      const candidate = intervention();
      const target = place === 'top' ? candidate : (candidate[place] as Record<string, unknown>);
      target[field] = 'canary question text';
      const outcome = filterEvent(candidate, on);
      assert.deepEqual(
        outcome,
        { status: 'refused', reason: 'invalid_document' },
        `${place}.${field}`,
      );
    }
  kept(intervention(), on);
});

test('claim 8 at the write boundary: invalid and unknown-version records refused, valid twin kept', () => {
  assert.deepEqual(filterEvent({ ...intervention(), schemaVersion: 3 }, on), {
    status: 'refused',
    reason: 'unsupported_version',
  });
  assert.deepEqual(filterEvent({ ...intervention(), kind: 'toy-kind' }, on), {
    status: 'refused',
    reason: 'invalid_document',
  });
  for (const value of [null, 7, 'text', [intervention()]])
    assert.deepEqual(filterEvent(value, on), { status: 'refused', reason: 'not_an_object' });
  assert.deepEqual(filterEvent({ big: 10n }, on), {
    status: 'refused',
    reason: 'invalid_document',
  });
  kept(intervention(), on);
});

test('the caller object is never changed', () => {
  const candidate = intervention({ note: `see ${c.winpath} ${c.uuid}`, session: c.uuid2 });
  const before = structuredClone(candidate);
  kept(candidate, on);
  kept(candidate, off);
  assert.deepEqual(candidate, before);
});

for (const destination of ['file', 'git-ref'] as const)
  test(`no canary reaches any byte of the namespace or the repository (${destination})`, async (t) => {
    const root = world(t);
    const observer = observation(root, { destination, freeText: true, paths: 'shorten' });
    const quiet = observation(root, { destination, freeText: false }, 'evaluation');
    const notes = [
      `see ${c['winpath-spaces']}`,
      `thread ${c.uuid}`,
      `key ${c.sk}`,
      `mail ${c.email}`,
    ];
    for (const note of notes)
      assert.equal(observer.emit(intervention({ note, session: c.uuid2 })).status, 'written');
    assert.equal(
      quiet.emit(
        intervention({ note: 'evaluation canary words', stream: 'evaluation', session: c.uuid2 }),
      ).status,
      'written',
    );
    assert.equal((await observer.collect()).appended, 4);
    assert.equal((await quiet.collect()).appended, 1);
    let written = allBytes(join(root, '.temrax'));
    if (destination === 'git-ref') written += objectsText(root);
    for (const canary of [
      c['winpath-spaces'],
      'Canary Person',
      'My Notes',
      c.uuid,
      c.uuid2,
      c.sk,
      c.email,
      'evaluation canary words',
    ])
      assert.ok(!written.includes(canary!), canary);
    const journal = await readJournal(observer.destination);
    assert.deepEqual(
      journal.entries.map((entry) => (entry.event.payload as { note?: string }).note),
      [
        'see …/plan.txt',
        `thread id-${pseudonym('identifier', c.uuid!).slice(0, 12)}`,
        undefined,
        undefined,
      ],
    );
    for (const entry of journal.entries) {
      assert.equal(entry.event.context.session, pseudonym('session', c.uuid2!));
      assert.deepEqual(entry.event.context.delivery, 'TOY.1');
    }
  });

test('the object reader the byte checks use misses no text: entry names, blob and commit bytes, ids in hex', (t) => {
  const root = world(t);
  const folder = join(root, 'Canary Person');
  mkdirSync(folder);
  writeFileSync(join(folder, 'plan.txt'), 'My Notes\n');
  git(root, 'add', '--', 'Canary Person');
  git(root, 'commit', '--quiet', '--no-gpg-sign', '-m', 'evaluation canary words');
  const text = objectsText(root);
  for (const value of ['Canary Person', 'plan.txt', 'My Notes', 'evaluation canary words'])
    assert.ok(text.includes(value), value);
  // Each tree entry's id appears as the hex id Git names it by.
  const blob = git(root, 'rev-parse', 'HEAD:Canary Person/plan.txt').trim();
  const tree = git(root, 'rev-parse', 'HEAD:Canary Person').trim();
  assert.ok(text.includes(`100644 plan.txt ${blob}`));
  assert.ok(text.includes(`40000 Canary Person ${tree}`));
  assert.ok(text.includes(`${tree} tree\n`));
});

test('settings come from the observation defaults: free text off, paths pseudonymized', () => {
  const defaults = settings();
  const outcome = kept(intervention({ note: c.winpath }), defaults);
  assert.equal(outcome.changes.note, 'dropped_free_text');
  const allowed = kept(intervention({ note: c.winpath }), { ...defaults, freeText: true });
  assert.match(String(noteOf(allowed.line)), /^path-[0-9a-f]{12}$/u);
});
