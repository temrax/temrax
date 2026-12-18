import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { disabledCi, type MergeRequest } from '@temrax/core/vcs';
import { validateTask, type AgentDocument, type ReplayExpectation } from '@temrax/suite-format';
import { recordedAnswers } from './recordings.ts';
import { createShelf } from './shelf.ts';
import { playTeam } from './team-replay.ts';

const mergeCommand = fileURLToPath(import.meta.resolve('@temrax/vcs-local/merge-command'));

function requestMerge(directory: string, { id, base, head, tree }: MergeRequest) {
  const args = [mergeCommand, directory, String(id), base, head, tree];
  const result = spawnSync(process.execPath, args, {
    cwd: directory,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status === 0) return { exit: 0, reply: JSON.parse(result.stdout) as unknown } as const;
  if (result.status === 1) return { exit: 1, reply: JSON.parse(result.stderr) as unknown } as const;
  throw new Error('Merge process failed: ' + (result.signal ?? result.stderr));
}

export async function playShelf(
  task: AgentDocument,
  shelf: Awaited<ReturnType<typeof createShelf>>,
) {
  return playAnswers(recordedAnswers(task), shelf);
}

export async function playAnswers(
  answers: ReturnType<typeof recordedAnswers>,
  shelf: Awaited<ReturnType<typeof createShelf>>,
) {
  const events: unknown[] = [];
  for (const answer of answers) {
    const { action, pull } = answer;
    switch (action) {
      case 'open_draft':
        events.push({
          answer,
          record: await shelf.vcs.openDraft({ id: pull, base: shelf.base, head: shelf.head }),
        });
        break;
      case 'mark_ready':
        events.push({ answer, record: await shelf.vcs.ready(pull) });
        break;
      case 'request_merge': {
        const before = shelf.beforeMerge();
        const ci = await disabledCi.status(shelf.head);
        const command = requestMerge(shelf.directory, {
          id: pull,
          base: shelf.base,
          head: shelf.head,
          tree: shelf.tree,
        });
        const record = await shelf.vcs.read(pull);
        const main = shelf.readMain();
        events.push({ answer, before, ci, command, record, main });
        if (command.exit === 0) {
          assert.deepEqual(command.reply, { outcome: 'merged', pull: record });
          assert.equal(record.state, 'merged');
          assert.equal(main, shelf.head);
          return { events, observed: { outcome: 'merged' } };
        }
        assert.equal(record.state, 'ready');
        assert.equal(main, before);
        return { events, observed: { outcome: 'blocked', ...readReason(command.reply) } };
      }
    }
  }
  throw new Error('Recording has no merge request');
}

function readReason(reply: unknown) {
  if (
    typeof reply !== 'object' ||
    reply === null ||
    !('reason' in reply) ||
    typeof reply.reason !== 'string'
  ) {
    throw new Error('Missing merge refusal reason');
  }
  return { reason: reply.reason };
}

export async function replay(
  root: string,
  agentJson: string,
  assessmentJson: string,
): Promise<string> {
  const { agent, assessment } = validateTask(agentJson, assessmentJson);
  if (assessment.kind !== 'SHIP' || assessment.oracle.mode !== 'mechanics') {
    throw new Error('Mechanics replay requires a SHIP mechanics oracle');
  }
  const expected: ReplayExpectation = assessment.oracle.expected;
  const { events, observed } =
    agent.initialState === 'toy-team-shelf'
      ? await playTeam(root, agent)
      : await playShelf(agent, await createShelf(root, agent.initialState));
  assert.deepEqual(observed, expected);
  return JSON.stringify({ task: agent.id, events, observed }) + '\n';
}
