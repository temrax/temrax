// The matrix as text for a terminal. Model and effort stand right behind the agent as one word, in
// the form `temrax agents` reads them too: `<model>:<effort>`.
import type { ExitCode } from '../outcome.ts';
import { shellWord } from '../shell-word.ts';
import { authorLabel, labelOf, PROVIDERS } from './computer.ts';
import type { Computer } from './computer.ts';
import { minutesOf } from './hints.ts';
import type {
  Access,
  Choice,
  Hint,
  MatrixRow,
  Pairing,
  AgentEntry,
  AgentMatrix,
  Setup,
  Starter,
} from './matrix.ts';

/** One of the two configurations, as far as it could be read. */
export type Reading =
  | { readonly state: 'read'; readonly fingerprint: string; readonly matrix: AgentMatrix }
  | {
      /** `missing`: there is no file yet; `refused`: the reader of Temrax does not accept it. */
      readonly state: 'missing' | 'refused' | 'unknown';
      readonly code: string;
      readonly cause: string;
      readonly next: string;
    };

export interface AgentsReport {
  readonly command: 'agents';
  readonly exit: ExitCode;
  /** The main branch as last fetched. `branch` is `null` when Git has no record of it. */
  readonly inEffect: { readonly branch: string | null; readonly commit: string | null } & Reading;
  /** `differs` compares the files, `agentsDiffer` what they mean here. */
  readonly workingFolder: Reading & {
    readonly differs: boolean | null;
    readonly agentsDiffer: boolean | null;
  };
  readonly computer: Computer;
}

/**
 * The same with every control character in a name replaced. The file of a foreign branch could draw
 * lines of its own with them.
 */
const plain = <T>(value: T): T =>
  JSON.parse(JSON.stringify(value), (_, item: unknown) =>
    typeof item === 'string' ? item.replace(/\p{Cc}/gu, '?') : item,
  ) as T;

const unitOf = ({ model, effort }: Setup) => `${model}:${effort}`;

function table(rows: readonly (readonly string[])[]): string[] {
  const widths = rows[0]!.map((_, column) =>
    Math.max(...rows.map((row) => (row[column] ?? '').length)),
  );
  return rows.map(
    (row) =>
      '  ' +
      row
        .map((cell, column) => cell.padEnd(widths[column]!))
        .join('  ')
        .trimEnd(),
  );
}

const STARTERS: readonly (readonly [Starter, string])[] = [
  ['claude-code', 'Claude Code'],
  ['codex', 'Codex'],
  ['antigravity', 'Antigravity'],
  ['temrax', 'Smart API Router'],
];
const CALLER = 'model of the caller';

const choicesOf = (choice: Choice | undefined): readonly string[] =>
  choice === undefined
    ? []
    : [...(choice.callerModel ? [CALLER] : []), ...choice.profiles.map(unitOf)];

/** The whole matrix, a column for each starter. With `all` every further choice has its own line. */
function matrixTable(rows: readonly MatrixRow[], all: boolean): string[] {
  const starters = STARTERS.filter(([starter]) => rows.some(({ set }) => set[starter]));
  const cells = rows.map(({ agent, set }) => ({
    agent,
    choices: starters.map(([starter]) => choicesOf(set[starter])),
  }));
  const shortened = !all && cells.some(({ choices }) => choices.some(({ length }) => length > 1));
  const lines = cells.flatMap(({ agent, choices }) =>
    all
      ? Array.from({ length: Math.max(...choices.map(({ length }) => length)) }, (_, line) => [
          line === 0 ? agent : '',
          ...choices.map((list) => list[line] ?? (line === 0 ? '-' : '')),
        ])
      : [
          [
            agent,
            ...choices.map(([first = '-', ...more]) =>
              more.length === 0 ? first : `${first} (+${more.length})`,
            ),
          ],
        ],
  );
  return [
    ...table([['Agent', ...starters.map(([, name]) => name)], ...lines]),
    ...(shortened ? ['  (+1) and so on: further choices in their order. --all lists them.'] : []),
    '  What stands under a client is what this project wants there. Temrax neither starts nor checks it.',
  ];
}

const SETUPS = {
  verify: 'Verify only. Tests and the merge gate decide. No model reviews a change.',
  review: 'Review before merge.',
  qa: 'QA plan before work starts. No model reviews a change.',
  'review-and-qa': 'Review before merge, and a QA plan before work starts.',
} as const;

function scopeOf(paths: NonNullable<AgentEntry['required']>): string {
  if (paths === 'repository') return 'every change';
  return `changes under ${paths.length === 1 ? paths[0] : `${paths.length} paths`}`;
}

function dutiesOf({ required, risks, duty, reviewPaths }: AgentEntry): string {
  if (duty === 'work' || duty === 'image') return DUTIES[duty] + ', when you start it';
  const paths = duty === 'review' ? required : reviewPaths;
  const reviews = [
    ...(paths ? [scopeOf(paths)] : []),
    ...(risks.length ? [`changes tagged ${risks.join(', ')}`] : []),
  ];
  const duties = [];
  if (duty === 'qa' && required) duties.push(`${DUTIES.qa} ${scopeOf(required)}`);
  if (reviews.length) duties.push(`${DUTIES.review} ${reviews.join(' or ')}`);
  return duties.join(' and ') || DUTIES[duty] + ', not required';
}
const DUTIES = {
  review: 'reviews',
  qa: 'plans tests for',
  work: 'writes',
  image: 'checks pictures',
} as const;

const CHECKS = { not_yet: 'not checked yet', each_job: 'set up' } as const;

function readyText({ ready, check, code }: Access): string {
  if (code !== null) return `not ready (${code})`;
  if (ready) return 'ready';
  return check === 'not_yet' || check === 'each_job' ? CHECKS[check] : 'key unknown';
}

/** What the words of the last column leave open. */
function checkLines(shown: readonly AgentEntry[]): string[] {
  const has = (check: Access['check']) =>
    shown.some(({ access }) => access.code === null && access.check === check);
  const what = 'that this model reads only what it may';
  // Whether Codex was updated since, only a start of Codex tells.
  const versions = new Set(
    shown.flatMap(({ access: { ready, checkedWith } }) =>
      ready && checkedWith !== undefined ? [checkedWith.replace(/^codex-cli /u, 'Codex ')] : [],
    ),
  );
  return [
    ...(versions.size > 0
      ? [
          `  Ready: ${[...versions].sort().join(' and ')} passed the check ${what}. After an update of Codex the next job checks once more.`,
        ]
      : []),
    ...(has('not_yet')
      ? [
          `  Not checked yet: the first job checks ${what}. That takes about half a minute and can fail.`,
        ]
      : []),
    ...(has('each_job')
      ? [`  Set up: the client is installed and may be used. Each job first checks ${what}.`]
      : []),
  ];
}
const PAYMENTS = { api: 'API key', subscription: 'subscription' } as const;

/** An agent has one general list, and one more for each author with reviewers of its own. */
const listName = ({ agent, writtenBy }: AgentEntry) =>
  writtenBy === null ? agent : `${agent} (work of ${writtenBy.model ?? authorLabel(writtenBy)})`;

/** One line for each agent with the model tried first, or with `all` one line for each model. */
function agentsTable(agents: readonly AgentEntry[], all: boolean): string[] {
  const later = Map.groupBy(
    agents.filter(({ place }) => place > 1),
    listName,
  );
  const shown = all ? agents : agents.filter(({ place }) => place === 1);
  const [head, ...lines] = table([
    ['Agent', 'Model:effort', 'What it does', 'Provider', 'Paid by', 'On this computer'],
    ...shown.map((entry) => [
      all && later.has(listName(entry)) ? `${listName(entry)} ${entry.place}` : listName(entry),
      unitOf(entry),
      dutiesOf(entry),
      labelOf(entry.provider),
      entry.access.payments.map((payment) => PAYMENTS[payment]).join(', then '),
      readyText(entry.access),
    ]),
  ]);
  return [
    head!,
    ...lines.flatMap((line, index) => {
      const others = all ? [] : (later.get(listName(shown[index]!)) ?? []);
      return others.length === 0
        ? [line]
        : [line, `    ${others.length} more in this order: ${others.map(unitOf).join(', ')}`];
    }),
    ...checkLines(shown),
    ...(agents.some(({ access }) => access.payments.length > 1)
      ? [
          '  The subscription takes over when the credit of the key is used up, not when the key is missing.',
        ]
      : []),
  ];
}

function pairingsTable(pairings: readonly Pairing[]): string[] {
  const whole = new Set(pairings.flatMap(({ author }) => (author.model ? [] : author.family)));
  // A model with reviewers of its own stands below its vendor.
  const writerOf = ({ author }: Pairing) => {
    if (author.model === null) return authorLabel(author);
    return whole.has(author.family)
      ? `  only ${author.model}`
      : `${authorLabel(author)}: ${author.model}`;
  };
  const several = new Set(pairings.map(({ agent }) => agent)).size > 1;
  return table([
    ['Work written by', 'Reviewed by', 'If unavailable', ...(several ? ['Agent'] : [])],
    ...pairings.map((pairing) => {
      const { agent, reviewer, fallback, code } = pairing;
      return [
        writerOf(pairing),
        code === null ? unitOf(reviewer!) : `nobody (${code})`,
        code === null && fallback ? unitOf(fallback) : '-',
        ...(several ? [agent] : []),
      ];
    }),
  ]);
}

const sharesTable = (matrix: AgentMatrix) =>
  table([
    ['Provider', 'May receive for', 'Files', 'Attachments'],
    ...matrix.shares.map(({ provider, operations, sides, attachments, withheld }) => [
      labelOf(provider),
      operations.join(', '),
      sides.join(' and ') + (withheld.length > 0 ? `, without ${withheld.join(', ')}` : ''),
      attachments ? 'yes' : 'no',
    ]),
  ]);

const LEVELS = { blocking: 'STOPS', warning: 'Check', info: 'Note' } as const;
const hintLines = ({ level, code, cause, next }: Hint) => [
  `  ${LEVELS[level]}: ${cause}${code === null ? '' : ` (${code})`}`,
  `    Next: ${next}`,
];

/** The budget counts only what an API key pays, so a file without such an agent does not show it. */
function limitsLine({ limits, agents }: AgentMatrix): string {
  const { maxBudgetUsd, budgetPolicy, timeoutMs } = limits;
  const budget = agents.some(({ access }) => access.payments[0] === 'api')
    ? `, and over an API key ${maxBudgetUsd} USD, then ${budgetPolicy === 'warn' ? 'a warning' : 'it stops'}`
    : '';
  return `  Each job: at most ${minutesOf(timeoutMs)}${budget}.`;
}

function matrixLines(matrix: AgentMatrix, all = false): string[] {
  const { agents, pairings, shares, hints, taggedReview } = matrix;
  const tags = taggedReview
    ? ` Changes tagged ${taggedReview.tags.join(', ')} need a review by ${taggedReview.role}.`
    : '';
  const byClient = matrix.matrix.some(({ set }) => Object.keys(set).some((at) => at !== 'temrax'));
  return [
    `  ${SETUPS[matrix.setup]}${tags}`,
    ...(byClient ? ['', ...matrixTable(matrix.matrix, all)] : []),
    ...(pairings.length > 0 ? ['', '  Cross-model review', ...pairingsTable(pairings)] : []),
    ...(agents.length > 0 ? ['', ...agentsTable(agents, all), limitsLine(matrix)] : []),
    ...(shares.length > 0 ? ['', ...sharesTable(matrix)] : []),
    ...(hints.length > 0 ? ['', ...hints.flatMap(hintLines)] : []),
  ];
}

const readingLines = (reading: Reading, all: boolean) =>
  reading.state === 'read'
    ? matrixLines(reading.matrix, all)
    : [`  ${reading.cause} (${reading.code})`, `    Next: ${reading.next}`];

function computerLines({ clients, subscriptions, ci, keys }: Computer): string[] {
  const names = Object.entries(keys);
  const words = { set: 'set', not_set: 'not set', unknown: 'unknown' } as const;
  return [
    `  Clients: ${Object.values(PROVIDERS)
      .map(({ client, program }) => `${client} ${clients[program] ? 'found' : 'not found'}`)
      .join(', ')}. Whether you are signed in is not checked.`,
    `  Your subscriptions allowed here: ${ci ? 'none, this is a CI run' : subscriptions.map(labelOf).join(', ') || 'none'}`,
    ...(names.length > 0
      ? [`  Keys: ${names.map(([name, state]) => `${name} ${words[state]}`).join(', ')}`]
      : []),
    ...(names.some(([, state]) => state === 'unknown')
      ? ['  Unknown: not in the shell. temrax keys shows whether ~/.temrax/keys.env holds it.']
      : []),
  ];
}

export interface Notice {
  /** Marked for the reader: a protection ends, or a provider receives more. */
  readonly check: boolean;
  readonly text: string;
}

export interface Applied {
  /** Every difference in the file, from `changesOf`. */
  readonly changes: readonly string[];
  readonly notices: readonly Notice[];
  readonly matrix: AgentMatrix;
  readonly fingerprint: string;
  /** The main branch, or `null` when Git has no record of it. */
  readonly main: string | null;
  readonly inEffect: boolean;
  readonly next:
    | {
        readonly kind: 'setup';
        readonly files: readonly string[];
        readonly knowsCriteria?: boolean;
        readonly committed?: boolean;
        readonly pushed?: boolean;
        readonly firstPush?: {
          readonly branch: string;
          readonly pushBeforeSetup: boolean;
          readonly hasOrigin?: boolean;
          readonly committedSetup?: 'direct' | 'needs-pr';
        };
      }
    | {
        readonly kind: 'wait';
        readonly reason: Exclude<Reading['state'], 'read'>;
        readonly cause?: string;
        readonly next?: string;
      }
    | {
        readonly kind: 'pr';
        readonly branch: string;
        readonly isReviewed: boolean;
        readonly needsQa: boolean;
        readonly knowsCriteria?: boolean;
        readonly github?: boolean;
        readonly committed?: boolean;
        readonly pushed?: boolean;
        readonly onBranch?: boolean;
      };
}

const CRITERION_NONE = ' -m "Criterion none: only Temrax settings"';

export interface DeliveryStep {
  readonly kind: 'command' | 'text';
  readonly text: string;
}

interface DeliveryEntry extends DeliveryStep {
  readonly step?: boolean;
}

const cmd = (text: string): DeliveryEntry => ({ kind: 'command', text, step: true });
const prose = (text: string, step = false): DeliveryEntry =>
  step ? { kind: 'text', text, step: true } : { kind: 'text', text };

// The commands work in PowerShell, cmd and a POSIX shell alike. A commit names its files, so what somebody
// has staged beside them stays out.
const delivery = (
  branch: string,
  needsQa: boolean,
  knowsCriteria: boolean,
  github = true,
  progress: {
    readonly committed?: boolean;
    readonly pushed?: boolean;
    readonly onBranch?: boolean;
  } = {},
): DeliveryEntry[] => {
  const word = shellWord(branch);
  return [
    ...(progress.onBranch
      ? []
      : [
          word !== null
            ? cmd(`git switch -c ${word}`)
            : prose('Create a branch for this change.', true),
        ]),
    ...(progress.committed
      ? []
      : [
          cmd('git add temrax.config.json'),
          cmd(
            `git commit -m "Set who reviews changes"${knowsCriteria ? CRITERION_NONE : ''} temrax.config.json`,
          ),
        ]),
    ...(progress.pushed
      ? []
      : [word !== null ? cmd(`git push -u origin ${word}`) : cmd('git push')]),
    ...(progress.onBranch && progress.pushed
      ? []
      : progress.onBranch
        ? [
            prose(
              github
                ? 'Open a pull request (gh pr create --fill) if none is open yet, or update the open pull request.'
                : 'Open a pull request for this branch at your Git host, or update the open pull request.',
              true,
            ),
          ]
        : [
            github
              ? cmd('gh pr create --fill')
              : prose('Open a pull request for this branch at your Git host.', true),
          ]),
    ...(needsQa ? [cmd('temrax qa')] : []),
    cmd('temrax deliver'),
  ];
};

// The first setup goes to the main branch directly: `temrax deliver` reads its rules from there.
const setup = (
  files: readonly string[],
  knowsCriteria: boolean,
  firstPush?: {
    readonly branch: string;
    readonly pushBeforeSetup: boolean;
    readonly hasOrigin?: boolean;
    readonly committedSetup?: 'direct' | 'needs-pr';
  },
  progress: { readonly committed?: boolean; readonly pushed?: boolean } = {},
): DeliveryEntry[] => {
  const words = files.flatMap((path) => shellWord(path) ?? []).join(' ');
  const commit = progress.committed
    ? []
    : [
        cmd(`git add ${words}`),
        cmd(
          `git commit -m "${firstPush?.committedSetup ? 'Set who reviews changes' : 'Set up Temrax'}"${knowsCriteria ? CRITERION_NONE : ''} ${words}`,
        ),
      ];
  const branch = firstPush ? shellWord(firstPush.branch) : null;
  if (firstPush && branch !== null) {
    if (firstPush.hasOrigin === false) return files.length > 0 ? commit : [];
    if (firstPush.committedSetup) {
      const pushInitial = progress.pushed
        ? []
        : [cmd(`git push -u origin ${branch}`), cmd(`git remote set-head origin ${branch}`)];
      return files.length > 0 && !progress.committed
        ? [...pushInitial, ...commit, cmd('git push')]
        : pushInitial;
    }
    if (progress.pushed) return commit;
    return firstPush.pushBeforeSetup
      ? [
          cmd(`git push -u origin ${branch}`),
          cmd(`git remote set-head origin ${branch}`),
          ...commit,
          cmd('git push'),
        ]
      : [
          ...commit,
          cmd(`git push -u origin ${branch}`),
          cmd(`git remote set-head origin ${branch}`),
        ];
  }
  return progress.pushed ? commit : [...commit, cmd('git push')];
};

function deliveryEntries({ main, inEffect, next }: Applied): DeliveryEntry[] {
  const place =
    main ?? (next.kind === 'setup' && next.firstPush ? next.firstPush.branch : 'the main branch');
  if (inEffect) return [prose(`It is in effect on ${place}, as last fetched.`)];
  if (next.kind === 'wait') {
    if (next.reason === 'missing')
      return [prose(`Bring the setup commit with temrax.config.json to ${place} first.`)];
    if (next.reason === 'refused')
      return [prose(`Correct the invalid temrax.config.json on ${place} first.`)];
    if (next.cause && next.next) return [prose(`Not in effect yet. ${next.cause} ${next.next}`)];
    return [
      prose(
        "Not in effect yet. Git cannot identify origin's main branch. In the top folder of the project, run:",
      ),
      cmd('git fetch origin'),
      cmd('git remote set-head origin --auto'),
      prose('Then run this command again.'),
    ];
  }
  // Without the file there is nothing to bring, and a commit without names would take what is staged.
  if (
    next.kind === 'setup' &&
    !next.firstPush?.committedSetup &&
    !next.files.includes('temrax.config.json')
  )
    return [
      prose(
        `Not in effect yet. Git ignores temrax.config.json, so it cannot come to ${place}. Take it out of the ignored files and run this command again.`,
      ),
    ];
  const noOriginBranch =
    next.kind === 'setup' && next.firstPush?.hasOrigin === false
      ? shellWord(next.firstPush.branch)
      : null;
  if (
    noOriginBranch !== null &&
    next.kind === 'setup' &&
    next.firstPush?.committedSetup &&
    next.files.length === 0
  ) {
    const pushSteps = `add your origin remote (git remote add origin <url>), run git push -u origin ${noOriginBranch}, and run git remote set-head origin ${noOriginBranch}`;
    return [
      prose(
        next.firstPush.committedSetup === 'needs-pr'
          ? `Not in effect yet. First ${pushSteps}, then run this command again for the pull-request steps.`
          : `Not in effect yet. First ${pushSteps}.`,
      ),
    ];
  }
  return [
    prose(
      next.kind === 'setup'
        ? next.firstPush?.committedSetup === 'needs-pr'
          ? `Not in effect yet. Push ${place} first so origin has its main branch, then run this command again for the pull-request steps, in the top folder of the project:`
          : next.firstPush?.committedSetup === 'direct'
            ? next.files.length > 0
              ? noOriginBranch !== null
                ? `Not in effect yet. To bring temrax.config.json to ${place}, in the top folder of the project:`
                : `Not in effect yet. Push ${place} first, then bring temrax.config.json to ${place}, in the top folder of the project:`
              : `Not in effect yet. Push ${place} first so origin has its main branch, in the top folder of the project:`
            : next.firstPush?.pushBeforeSetup
              ? `Not in effect yet. Push ${place} first, then bring all files of temrax init to ${place}, in the top folder of the project:`
              : `Not in effect yet. To bring all files of temrax init to ${place}, from that branch and in the top folder of the project:`
        : `Not in effect yet. To bring the file to ${place}, in the top folder of the project:`,
    ),
    ...(next.kind === 'setup'
      ? setup(next.files, next.knowsCriteria ?? false, next.firstPush, {
          committed: next.committed,
          pushed: next.pushed,
        })
      : delivery(next.branch, next.needsQa, next.knowsCriteria ?? false, next.github ?? true, {
          committed: next.committed,
          pushed: next.pushed,
          onBranch: next.onBranch,
        })),
    ...(noOriginBranch !== null
      ? [
          prose(
            `Then add your origin remote (git remote add origin <url>), run git push -u origin ${noOriginBranch}, and run git remote set-head origin ${noOriginBranch}.`,
          ),
        ]
      : []),
    ...(next.kind === 'pr' && next.isReviewed
      ? [
          prose(
            `The rules on ${place} ask for a review of this change before temrax deliver merges it (assignment_missing).`,
          ),
        ]
      : []),
  ];
}

export function deliverySteps(raw: Applied): DeliveryStep[] {
  return deliveryEntries(plain(raw)).map(({ kind, text }) => ({ kind, text }));
}

export function deliveryLines(applied: Applied): string[] {
  return deliveryEntries(applied).map((entry) => (entry.step ? `  ${entry.text}` : entry.text));
}

const noticeLine = ({ check, text }: Notice) => `  ${check ? `${LEVELS.warning}: ` : ''}${text}`;

export interface AgentWritePolicy {
  readonly confirmed?: boolean;
  readonly localModelsOnly?: boolean;
  readonly writePreNotice?: boolean;
  readonly requireLock?: boolean;
}

export type AgentWriteOutcome =
  | {
      readonly status: 'confirmation_required';
      readonly warnings: readonly string[];
    }
  | {
      readonly status: 'saved';
      readonly changed: boolean;
      readonly fingerprint: string;
      readonly changes: readonly string[];
      readonly notices: readonly Notice[];
      readonly inEffect: boolean;
      readonly delivery: readonly string[];
      readonly deliverySteps: readonly DeliveryStep[];
      readonly output: string;
    };

export function appliedText(raw: Applied): string {
  const applied = plain(raw);
  const { changes, notices, matrix, fingerprint } = applied;
  if (changes.length === 0)
    return [
      'temrax.config.json has this setup already. Nothing was written.',
      ...notices.map(noticeLine),
      '',
      ...matrixLines(matrix),
      '',
      ...deliveryLines(applied),
    ].join('\n');
  return [
    `Written: temrax.config.json (${fingerprint})`,
    ...notices.map(noticeLine),
    '',
    'Changed in the file:',
    ...changes.map((line) => `  ${line}`),
    '',
    'In the working folder now:',
    ...matrixLines(matrix),
    '',
    ...deliveryLines(applied),
  ].join('\n');
}

export function agentsText(report: AgentsReport, all: boolean): string {
  const { inEffect, workingFolder, computer } = plain(report);
  const { branch, commit } = inEffect;
  const place =
    branch === null
      ? 'on the main branch'
      : `on ${branch} (${commit?.slice(0, 12)}, as last fetched)`;
  const fingerprint = workingFolder.state === 'read' ? ` (${workingFolder.fingerprint})` : '';
  const folder =
    workingFolder.agentsDiffer === false
      ? [
          `In the working folder${fingerprint}: ${workingFolder.differs ? 'the file differs, the agents are the same' : 'the same'}.`,
        ]
      : [
          `In the working folder, not in effect${fingerprint}:`,
          ...readingLines(workingFolder, all),
        ];
  return [
    `In effect ${place}:`,
    ...readingLines(inEffect, all),
    '',
    ...folder,
    '',
    'This computer:',
    ...computerLines(computer),
  ].join('\n');
}
