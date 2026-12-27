import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  defaultTestConcept,
  qaEngineerIntent,
  qaEngineerRole,
  qaImageGuidance,
} from '../src/qa-engineer.ts';
import { demands } from '../src/commands/image-delivery.ts';

test('the QA demand example is readable and omitted from the unconditional role', () => {
  assert.deepEqual(demands(qaEngineerRole), []);
  assert.deepEqual(demands(qaImageGuidance), [
    { id: 'hero', picture: 'hero.png', expectation: 'The full heading is visible' },
  ]);
});

const EXPECTED_INTENT_LABELS: readonly string[] = [
  'Objective',
  'Intent',
  'Constraints',
  'Completion',
];

const EXPECTED_ROLE_HEADINGS: readonly string[] = [
  'Reasoning Intent — QA Engineer',
  'Purpose',
  'Planning a package',
  'The existing suite',
  'During a delivery',
  'Authority',
  'Duties',
  'Limits',
  'Handing over',
  'Each call',
  'Precedence',
];

const DRIVE_OR_PROFILE_PATTERNS: readonly RegExp[] = [
  /\b[A-Za-z][:$][\\/]/u,
  /[\\/][Uu]sers[\\/]/u,
  /\/[Hh]ome\/[A-Za-z0-9._-]+/u,
  /\/(?:[Mm]nt|[Cc]ygdrive)\/[A-Za-z]\//u,
  /(?:^|[\s"'`(])~[\\/]/u,
];

const FORBIDDEN_WORDS: readonly string[] = [
  'Claude',
  'Gemini',
  'GPT',
  'Codex',
  'Antigravity',
  'Fable',
  'Astra',
  'Neon',
  'Carbon',
];

const DELETED_EQUIVALENCE_CLAUSE =
  /\ba\s+few\s+equivalence[\s\p{Pd}_]*class(?:es|[\s\p{Pd}_]+cases?)?\b/iu;

function intentLabels(text: string): string[] {
  return [...text.matchAll(/^\*\*([A-Za-z]+)\*\*$/gmu)].map((match) => match[1] ?? '');
}

function levelTwoHeadings(text: string): string[] {
  return [...text.matchAll(/^## (.+)$/gmu)].map((match) => match[1] ?? '');
}

function hasDriveOrProfilePath(text: string): boolean {
  return DRIVE_OR_PROFILE_PATTERNS.some((pattern) => pattern.test(text));
}

function hasForbiddenWord(text: string): boolean {
  return FORBIDDEN_WORDS.some((word) => new RegExp(`\\b${word}\\b`, 'iu').test(text));
}

function hasNoDeletedEquivalenceClause(text: string): boolean {
  return !DELETED_EQUIVALENCE_CLAUSE.test(text);
}

// SHA-256 of the adopted reasoning intent, computed from the adopted text, not from this code.
const ADOPTED_INTENT_SHA256 = 'e240b9f13b48be60620e1f38184b15992718e5b03512ff5b1363c78df1903cab';

test('qaEngineerIntent is exactly the adopted reasoning intent', () => {
  assert.equal(createHash('sha256').update(qaEngineerIntent).digest('hex'), ADOPTED_INTENT_SHA256);
  assert.notEqual(
    createHash('sha256').update(`${qaEngineerIntent} `).digest('hex'),
    ADOPTED_INTENT_SHA256,
  );
});

test('qaEngineerRole starts with the QA engineer heading followed by qaEngineerIntent', () => {
  assert.ok(qaEngineerRole.startsWith(`# QA engineer\n\n${qaEngineerIntent}\n\n`));
});

test('qaEngineerIntent lists Objective, Intent, Constraints and Completion in order', () => {
  assert.deepEqual(intentLabels(qaEngineerIntent), EXPECTED_INTENT_LABELS);
});

test('the role tells the QA engineer to describe an address with a user or a password in words', () => {
  const planning = qaEngineerRole.slice(
    qaEngineerRole.indexOf('## Planning a package'),
    qaEngineerRole.indexOf('## The existing suite'),
  );
  assert.ok(
    planning.includes(
      'The plan is sent to the review as text. Describe an address that carries a user or a password in words. Write no example key, token or such address, also no invented one: a plan that holds one cannot be sent.',
    ),
  );
});

test('qaEngineerRole carries its level-2 headings in the required order', () => {
  assert.deepEqual(levelTwoHeadings(qaEngineerRole), EXPECTED_ROLE_HEADINGS);
});

test('role text and test concept carry no drive letters, profile paths or forbidden words', () => {
  for (const text of [qaEngineerRole, qaImageGuidance, defaultTestConcept]) {
    assert.equal(hasDriveOrProfilePath(text), false);
    assert.equal(hasForbiddenWord(text), false);
  }
});

test('the role omits the deleted clause and refuses a copy that restores it', () => {
  assert.equal(hasNoDeletedEquivalenceClause(qaEngineerRole), true);
  for (const clause of [
    'a few equivalence-class cases',
    'A few equivalence class cases',
    'a few equivalence\u2013class cases',
  ]) {
    assert.equal(hasNoDeletedEquivalenceClause(`${qaEngineerRole}\n${clause}`), false, clause);
  }
});

test('both instructions use the report state identifier', () => {
  assert.doesNotMatch(qaEngineerRole, /owner needed/iu);
  assert.match(qaEngineerRole, /Escalation:.*"owner_needed"/u);
  assert.match(qaEngineerRole, /Return:.*"finished", "owner_needed" or "blocked"/u);
});
