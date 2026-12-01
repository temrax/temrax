import assert from 'node:assert/strict';
import test from 'node:test';
import { frame, Frames } from '../src/frames.ts';
test('WSL framing survives split transport chunks and refuses unframed or truncated output', () => {
  const bytes = frame({ id: 'fixture', stdout: 'ordinary JSON is only payload' }),
    decoder = new Frames();
  assert.deepEqual(decoder.push(bytes.subarray(0, 3)), []);
  assert.deepEqual(decoder.push(bytes.subarray(3)), [
    { id: 'fixture', stdout: 'ordinary JSON is only payload' },
  ]);
  decoder.end();
  assert.throws(() => new Frames().push(Buffer.from('diagnostic')), /frame/);
  const partial = new Frames();
  partial.push(bytes.subarray(0, 8));
  assert.throws(() => partial.end(), /truncated/);
});
