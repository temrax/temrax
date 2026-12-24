// The invented tool of the review-path tests of the starter. It notes every call with its arguments,
// the author set it was handed and what its environment names as temporary folder in
// `FIXTURE_CALLS`, and answers with the exit that `FIXTURE_EXITS` names for the call.
// `FIXTURE_LEAVE` makes it leave files in that folder (`files`), or leave the folder so that it
// cannot be removed (`blocked`).
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const call = args[0] === 'review' ? `review ${args[1]}` : args[0];
const authors = args.includes('--authors') ? args[args.indexOf('--authors') + 1] : null;
const handed =
  authors !== null && existsSync(authors) ? JSON.parse(readFileSync(authors, 'utf8')) : null;
// Every spelling of the three names, and what the folder held before this tool wrote anything.
const named = Object.entries(process.env).filter(([name]) => /^(?:temp|tmp|tmpdir)$/iu.test(name));
const folder = process.env.TEMP ?? null;
const held = folder !== null && existsSync(folder) ? readdirSync(folder) : null;
appendFileSync(
  process.env.FIXTURE_CALLS,
  JSON.stringify({ call, args, authors: handed, named, held }) + '\n',
);

const leave = process.env.FIXTURE_LEAVE ?? '';
if (leave !== '' && folder !== null) {
  mkdirSync(join(folder, 'nested'));
  writeFileSync(join(folder, 'nested', 'left.txt'), 'left by the client');
  writeFileSync(join(folder, 'left.txt'), 'left by the client');
  // Says that the files were really written: a tool that failed here would end like a review.
  writeFileSync(process.env.FIXTURE_CALLS + '.left', folder);
}
if (leave === 'blocked' && folder !== null) {
  if (process.platform === 'win32') {
    // Windows removes no folder that a living process stands in.
    const holder = spawn(process.execPath, ['--eval', 'setInterval(() => {}, 1000)'], {
      cwd: folder,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    holder.unref();
    writeFileSync(process.env.FIXTURE_HOLDER, String(holder.pid));
  } else {
    // Elsewhere nobody may look into this folder, so what lies in it cannot be removed.
    chmodSync(join(folder, 'nested'), 0);
  }
}

const exits = JSON.parse(process.env.FIXTURE_EXITS || '{}');
process.exitCode = exits[call] ?? 0;
