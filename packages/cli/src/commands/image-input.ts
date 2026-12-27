import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { MAX_PICTURE_BYTES, releaseRules, type SecurityRules } from '@temrax/router';
import { CliRefusal } from '../outcome.ts';

export function imageFiles(repository: string, security: SecurityRules) {
  const rules = releaseRules({
    ...security,
    exclude: [...security.exclude, ...(security.providerExclude ?? []), 'auth.json', '.local'],
  });
  const root = realpathSync.native(repository);
  const withheld = (path: string) => {
    const name = relative(root, path);
    return rules.excluded(
      (name.startsWith('..' + sep) || isAbsolute(name) ? path : name).split(sep).join('/'),
    );
  };
  function read(file: string, kind: 'image' | 'expectation', limit: number): Buffer {
    const unreadable = () =>
      new CliRefusal(
        kind + '_unreadable',
        'Supply a readable regular file outside excluded paths.',
      );
    const path = resolve(file);
    try {
      if (withheld(path)) throw unreadable();
      const actual = realpathSync.native(path);
      const entry = lstatSync(path);
      if (!entry.isFile() || withheld(actual)) throw unreadable();
      const fd = openSync(
        path,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      );
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino || stat.nlink !== 1)
          throw unreadable();
        if (stat.size > limit)
          throw new CliRefusal(kind + '_too_large', 'The input exceeds the byte limit.');
        const bytes = Buffer.alloc(stat.size + 1);
        let offset = 0;
        while (offset < bytes.length) {
          const n = readSync(fd, bytes, offset, bytes.length - offset, null);
          if (!n) break;
          offset += n;
        }
        if (offset !== stat.size) throw unreadable();
        return bytes.subarray(0, offset);
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (error instanceof CliRefusal) throw error;
      throw unreadable();
    }
  }
  return {
    report: (file: string) => read(file, 'expectation', 16 * 1024),
    excluded: rules.excluded,
    secret: rules.secret,
    picture: (file: string) => read(file, 'image', MAX_PICTURE_BYTES),
    expectations: (value: string) => {
      let text = value;
      if (value.startsWith('@')) {
        const bytes = read(value.slice(1), 'expectation', 1024 * 1024);
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
          throw new CliRefusal('expectation_unreadable', 'Supply a UTF-8 expectation file.');
        }
      } else if (Buffer.byteLength(value, 'utf8') > 1024 * 1024) {
        throw new CliRefusal('expectation_too_large', 'The input exceeds the byte limit.');
      }
      const lines = text
        .split(/\r\n|[\r\n\u0085\u2028\u2029]/u)
        .map((line) => line.trim())
        .filter(Boolean);
      if (!lines.length || text.includes('\0'))
        throw new CliRefusal('expectation_invalid', 'Supply at least one nonblank expectation.');
      if (rules.secret(text) || lines.some((line) => rules.secret(line)))
        throw new CliRefusal('expectation_secret', 'Remove secret-like content from expectations.');
      return lines;
    },
  };
}
