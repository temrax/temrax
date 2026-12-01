import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeNativePath, isPathText } from '../src/path-encoding.ts';

test('path text preserves valid Unicode and refuses every unpaired surrogate before native conversion', () => {
  // The independent oracle is exact text recovery through a UTF-8 encode/decode round trip.
  const candidates = ['plain', '\uFFFD', '\uFEFF', '\uD800\uDC00', '\uDBFF\uDFFF'];
  for (let unit = 0xd800; unit <= 0xdfff; unit++)
    candidates.push('prefix/' + String.fromCharCode(unit) + '/file.md');
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  for (const value of candidates)
    assert.equal(isPathText(value), decoder.decode(encoder.encode(value)) === value);
  for (const value of [null, undefined, 1, {}, []]) assert.equal(isPathText(value), false);
});

test('native path decoding preserves valid bytes and refuses lossy forms in the other direction', () => {
  const valid = ['plain', '\uFFFD', '\uFEFFpath', '\uD800\uDC00', '\uDBFF\uDFFF'];
  for (const value of valid) {
    const bytes = new TextEncoder().encode(value);
    assert.equal(decodeNativePath(bytes), value);
    assert.deepEqual(new TextEncoder().encode(decodeNativePath(bytes)), bytes);
  }
  for (const bytes of [
    [0xff],
    [0xc0, 0xaf],
    [0xed, 0xa0, 0x80],
    [0xf4, 0x90, 0x80, 0x80],
    [0xe2, 0x82],
  ])
    assert.throws(() => decodeNativePath(Uint8Array.from(bytes)), TypeError);
});
