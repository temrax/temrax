import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Use the same real search entries for each consumer, including a path back into the project.
export function excludedPrograms(project: string, names: readonly string[], cwd = project) {
  const root = dirname(project);
  const subfolder = join(project, 'tools');
  const above = join(root, 'node_modules', '.bin');
  const folders = new Set([cwd, project, subfolder, join(project, 'node_modules', '.bin'), above]);
  const witnesses: string[] = [];
  for (const folder of folders) {
    mkdirSync(folder, { recursive: true });
    for (const name of names) {
      const file = join(folder, name);
      if (process.platform === 'win32')
        copyFileSync(join(process.env.SystemRoot!, 'System32', 'where.exe'), file);
      else {
        const result = name === 'xdg-mime' ? 'echo other_browser.desktop' : 'exit 2';
        writeFileSync(file, '#!/bin/sh\n: > "$0.started"\n' + result + '\n', { mode: 0o755 });
        witnesses.push(file + '.started');
      }
    }
  }
  const alias = join(root, 'project-alias');
  const linked = join(root, 'package-alias');
  symlinkSync(subfolder, alias, 'junction');
  symlinkSync(above, linked, 'junction');
  const entries = ['', '.', cwd === project ? 'tools' : '../tools', ...folders, alias, linked];
  return {
    entries,
    untouched() {
      assert.deepEqual(
        witnesses.filter((path) => existsSync(path)),
        [],
      );
    },
  };
}
