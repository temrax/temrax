// Admission against Git status in a real clone for each mode of autocrlf. The clones and the oracle
// are in support/checkout-eol.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { lf, crlf, fixture } from './support/checkout-eol.ts';

for (const mode of ['true', 'input', 'false']) {
  test('admission agrees with git status in a real autocrlf=' + mode + ' clone', async (t) => {
    const f = await fixture(t, {
      '.gitattributes': 'raw -text\nwin text eol=crlf\n',
      plain: lf,
      raw: lf,
      win: lf,
      binary: 'a\0\nb\n',
      existing: crlf,
    });
    f.clone('core.autocrlf=' + mode);
    assert.equal(f.run('cat-file', 'blob', ':existing'), crlf);
    assert.equal(f.read('plain'), mode === 'true' ? crlf : lf);
    const mixed = 'first\r\nsecond\n';
    const endings = 'dirty_tree_line_endings';
    const plain = mode === 'false' ? endings : 'admitted';
    const rows = [
      ['plain', lf, 'admitted'],
      ['plain', crlf, plain],
      ['plain', mixed, plain],
      ['plain', 'first\rsecond\n', 'dirty_tree'],
      ['plain', 'first\r\nSECOND\n', 'dirty_tree'],
      ['raw', mixed, endings],
      ['win', mixed, 'admitted'],
      ['binary', 'a\0\r\nb\n', endings],
      ['existing', crlf, 'admitted'],
      ['existing', mixed, endings],
      ['existing', lf, endings],
    ] as const;
    for (const [name, bytes, expected] of rows) {
      const before = f.read(name);
      f.write(name, bytes);
      await f.check(expected);
      f.write(name, before);
    }
  });
}
