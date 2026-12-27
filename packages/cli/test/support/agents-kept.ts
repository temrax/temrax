import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT } from '../../src/outcome.ts';
import { makeProject } from './agents-world.ts';

// Shared helpers for agents-kept*.test.ts (no test registrations).
export type Project = ReturnType<typeof makeProject>;
export const place = ({ folder }: Project) => join(folder, 'temrax.config.json');
export const textOf = (project: Project) => readFileSync(place(project), 'utf8');
export const fileOf = (project: Project) => JSON.parse(textOf(project));
export const call = (project: Project, ...options: string[]) =>
  project.run('agents', 'apply', '--repository', project.folder, ...options);
export async function apply(project: Project, ...options: string[]) {
  const { exit, text } = await call(project, ...options);
  assert.equal(exit, EXIT.passed, text);
  return text;
}
/** The refusal of a call that must leave the file as it is. */
export async function refused(project: Project, ...options: string[]) {
  const before = textOf(project);
  const { exit, text } = await call(project, ...options);
  assert.equal(exit, EXIT.refused, text);
  assert.equal(textOf(project), before);
  return JSON.parse(text) as { refusal: string; message: string };
}
export const review = ['--setup', 'review'];
export const second = {
  ...{ id: 'claude-second', provider: 'anthropic', family: 'claude' },
  ...{ model: 'claude-fable-5-2', effort: 'high' },
};
