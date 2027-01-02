// What a row of the outcomes opens: every role with its cost or its times, the evidence and the gaps.
/** A long identifier: its start to read, all of it to copy. */
function identifier(text, what) {
  if (text === null) return nothing();
  const button = h('button', { class: 'ui-copy tx-screen', type: 'button' }, 'Copy');
  button.setAttribute('aria-label', `Copy ${what}`);
  const answer = h('span', { class: 'tx-muted', role: 'status' });
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = 'Copied';
      answer.textContent = 'Copied.';
    } catch {
      shown.textContent = text;
      getSelection().selectAllChildren(shown);
      answer.textContent = 'Selected. Use the copy shortcut.';
    }
  });
  const shown = code(text.length > 16 ? text.slice(0, 12) : text);
  return h('span', { class: 'ui-id', title: text }, shown, button, answer);
}

/**
 * A table of records. A column is its name and whether it holds numbers. On a phone each row is a
 * block and each cell names its column, so nothing scrolls sideways.
 */
function recordTable(title, columns, rows, { groups = [], foot = null } = {}) {
  const cell = (content, index) =>
    h(
      index === 0 ? 'th' : 'td',
      {
        ...{ scope: index === 0 ? 'row' : null, role: index === 0 ? 'rowheader' : 'cell' },
        class: columns[index][1] ? 'tx-num' : null,
        'data-label': columns[index][0],
      },
      content,
    );
  // A line without work is quiet: it says that a role exists and did nothing here.
  const row = (line) => {
    const { cells, quiet } = Array.isArray(line) ? { cells: line, quiet: false } : line;
    return h('tr', { role: 'row', class: quiet ? 'ui-idle' : null }, cells.map(cell));
  };
  return h(
    'table',
    { class: 'tx-table tx-dense ui-stacked ui-records', role: 'table', 'aria-label': title },
    h(
      'thead',
      { role: 'rowgroup' },
      h(
        'tr',
        { role: 'row' },
        columns.map(([name, number]) =>
          h('th', { scope: 'col', role: 'columnheader', class: number ? 'tx-num' : null }, name),
        ),
      ),
    ),
    [rows, ...groups]
      .filter((group) => group.length > 0)
      .map((group) => h('tbody', { role: 'rowgroup' }, group.map(row))),
    foot === null ? null : h('tfoot', { role: 'rowgroup' }, row(foot)),
  );
}

const timeCell = (at) => (at === null ? 'unknown' : `${utc(at)} UTC`);
const answerOf = (value) => (value === null ? 'unknown' : value ? 'yes' : 'no');
const block = (title, ...children) =>
  h('section', { class: 'ui-block', 'aria-label': title }, h('h3', null, title), children);
/** A word for what is missing. With a reason it says why on hover, and the measurement repeats it. */
const missingWord = (text, why = null) =>
  h('span', { class: why === null ? 'tx-muted' : 'tx-muted ui-why', title: why }, text);

const GAPS = { unused: 'not used', cost: 'cost not recorded', unrecorded: 'not recorded' };
/** Why nothing says whether a role worked. */
const UNSURE = {
  architect:
    'No session of this change says what it worked as, so nothing shows whether one of them planned it.',
  implementer:
    'No session could be tied to this change. Temrax ties one by the commands it ran for the change or by the folder it began in.',
  advisor:
    'Not every session of this change is known and completely read, so a call to an advisor may be missing.',
  helper:
    'Not every session of this change is known and completely read. Older versions of Temrax counted a helper with the implementer.',
  demanded: 'The gate asked for this role, and no run of it is recorded.',
  keyless:
    'A run of this kind is recorded without the key of its role, so it may have been this one.',
  unread: 'Temrax found no name for this repository, so it did not read the stored records.',
  damaged: 'A stored record of this kind could not be read, so its absence proves nothing.',
  open: 'The change has not landed yet, and stored records are tied to it only then.',
  earlier: 'The first record of this kind belongs to a later change.',
};
const MORE_REVIEWS =
  'No verdict was stored before this change landed, so another review of it may have left no record.';
const NO_RESULT =
  'A stored record names the run, but the result with its tokens was not found on this computer.';
const NO_JOB_TIME = 'No job record with a start and an end was found on this computer.';
const NO_SESSION_TIME =
  'No start and end of the work is recorded. Its session file was not found here or holds no times.';
const NO_SESSION_DURATION =
  'The session recorded timestamps, but no working duration of its turns.';
const FROM_GITHUB =
  'This time comes from GitHub. Temrax asks there only when temrax observe runs with --github-repository.';
const LOCAL_GATE = 'The gate on this computer notes when it decided, not when it began.';
/** Why the time of a step is missing. */
const NO_STEP_TIME = {
  verification: 'No test run with a start and an end is recorded on this computer.',
  gate: FROM_GITHUB,
  queue: FROM_GITHUB,
  ready_to_merge: FROM_GITHUB,
  'wait-owner': 'No session of this change recorded a pause that waited for you.',
};
/** Why a line has no cost, or `null` when nothing is missing or its words say it already. */
const whyNoCost = ({ gap, why }) => (gap === 'cost' ? NO_RESULT : (UNSURE[why] ?? null));

const PAYMENTS = { api: 'API', subscription: 'subscription' };
/** Why nothing says what a line was paid by. */
function whyUnpaid({ client, cost }) {
  if (cost === null) return NO_RESULT;
  if (client === 'claude-code')
    return 'The session file does not say what the work was paid by. Older versions of Claude Code do not write it, and no version writes it for a helper.';
  if (client === 'codex') return 'The session file of Codex names no plan.';
  if (client === 'antigravity') return 'Antigravity does not say what a conversation was paid by.';
  return 'The result of the run does not say what it was paid by.';
}
/** What the runs of a line were paid by. Its amount stays the API equivalent. */
function paidCell(entry) {
  const { paidBy, billed, runs, switched } = entry;
  if (paidBy.length === 0) return missingWord('unknown', whyUnpaid(entry));
  return [
    h('span', { class: 'ui-word' }, paidBy.length > 1 ? 'both' : PAYMENTS[paidBy[0]]),
    billed < runs ? knownFor(billed, runs) : null,
    switched > 0 ? sub(`switched from API in ${plural(switched, 'run')}`) : null,
  ];
}

/** Why something is not recorded, each reason once with everything it holds for. */
function reasonList(reasons) {
  const groups = groupBy(
    reasons.filter(({ why }) => why !== null),
    ({ why }) => why,
  );
  if (groups.size === 0) return null;
  return [
    h('p', null, 'Not recorded, and why:'),
    h(
      'ul',
      { class: 'ui-list' },
      [...groups].map(([why, group]) =>
        h('li', null, h('strong', null, inOneLine(group.map(({ name }) => name))), `: ${why}`),
      ),
    ),
  ];
}

const whyMissing = (reasons) => {
  const list = reasonList(reasons);
  return list && block('Measurement', list);
};

let MATRIX = COST?.matrix ?? [];
/** The small label of a line: its key, or who called it. One QA role needs no key beside its name. */
function smallLabel({ role, name, entry }) {
  if (entry?.caller) return sub(`called by the ${small(roleName(entry.caller))}`);
  if (name === null)
    return role === 'implementer' && entry?.client === 'router' ? sub('routed worker') : null;
  const alone =
    (role === 'qa' || role === 'image-checker') &&
    MATRIX.filter((item) => roleOf(item) === role).length < 2;
  // A role without a word of its own already goes by its key.
  return alone || !Object.hasOwn(ROLES, role) ? null : sub(code(name));
}
/** The first cells of a line: the role with its key, the setup and its runs. */
function lineHead(line) {
  const { role, entry, gap } = line;
  const label = [roleName(role), ' ', smallLabel(line)];
  if (entry === null) return [label, missingWord(GAPS[gap], whyNoCost(line)), ''];
  return [
    label,
    [
      entry.model === null ? missingWord('model not recorded', NO_RESULT) : setup(entry),
      // Temrax itself starts the jobs of its router. Only a session has a client to name.
      entry.client === null || entry.client === 'router' ? null : sub(entry.client),
    ],
    entry.runs === null ? missingWord('not recorded', NO_RESULT) : String(entry.runs),
  ];
}

const knownFor = (count, runs) => sub(`known for ${count} of ${runs} runs`);
const inAndOut = ({ input, cached, output, open }) => [
  `${tokenCount({ count: input, open: open > 0 })} in, ${COMPACT.format(output)} out`,
  cached === 0 ? null : sub(`${COMPACT.format(cached)} of the input from a cache`),
];
/** What the lines add up to. Where some cost is unknown, it names the roles without any. */
function totalOfLines(outcome) {
  if (outcome.cost.valued === 0 || isMeasured(outcome)) return amountCell(outcome.cost, true);
  const [amount, partial] = amountCell(outcome.cost, false);
  const none = unrecorded(outcome, openRoles(outcome), 'priced');
  const unconfirmed = none.length > 0 && none.every((role) => unconfirmedRole(outcome, role));
  return [
    h('span', null, amount, missingWord(' recorded')),
    partial,
    none.length === 0
      ? null
      : sub(unconfirmed ? `${names(none)} use not recorded` : `without ${names(none)}`),
  ];
}
function costByRole(outcome) {
  const whole = totalOf([outcome.cost]);
  const lines = linesOf(outcome, MATRIX);
  // A line is a bound for its own runs, unless records of this change are missing.
  const sure = Object.keys(outcome.missing).length === 0;
  return block(
    'Who did the work',
    recordTable(
      'Every role with its model, effort and cost',
      [
        ['Role'],
        ['Model and effort'],
        ['Runs', true],
        ['Paid by'],
        ['Tokens', true],
        ['Cost (USD)', true],
        ['Share', true],
      ],
      lines.map((line) => {
        const { entry, gap } = line;
        const head = lineHead(line);
        if (entry === null) return { cells: [...head, '', '', '', ''], quiet: true };
        const paid = paidCell(entry);
        if (gap === 'cost') {
          const why = whyNoCost(line);
          return [...head, paid, missingWord('not recorded', why), missingWord(GAPS.cost, why), ''];
        }
        return [
          ...head,
          paid,
          inAndOut(entry.tokens),
          [
            amountCell(entry.cost, sure && entry.priced === entry.runs),
            isPartlyPriced(entry) ? knownFor(entry.priced, entry.runs) : null,
          ],
          sharePercent(totalOf([entry.cost]), whole) ??
            (whole.method === 'lower' ? nothing('unknown') : missingWord('unknown')),
        ];
      }),
      { foot: ['Total', '', '', '', '', totalOfLines(outcome), ''] },
    ),
    muted(
      'A run is one session or one job. Regardless of billing plan, cost is shown as the API equivalent. A range reflects pricing bounds; ≤ marks an upper bound and is omitted when part of the cost is missing.',
      isMeasured(outcome) ? null : ' Shares are of the recorded cost only.',
      lines.some(({ role, entry }) => role === 'architect' && entry !== null)
        ? ' The architect’s share is an estimate from time windows.'
        : null,
    ),
  );
}

/** Tests and the gate use no model. What they answered is why an outcome counts as verified. */
function checksOf(outcome) {
  const { verification, gate } = outcome.evidence;
  const tests = verification.at(-1);
  const decided = gate.at(-1);
  const line = (name, ...shown) => h('li', null, h('span', { class: 'ui-step' }, name), shown);
  const check = (name, answer) =>
    answer === undefined
      ? line(name, missingWord('not recorded'))
      : line(
          name,
          h(
            'span',
            { class: 'ui-checked' },
            answer,
            h('span', { class: 'ui-sub' }, 'no model, no cost'),
          ),
        );
  const failedTests = (COST?.failedLanded ?? DATA.overview?.redLanded ?? []).some(
    (item) => item.id === outcome.id,
  );
  const hasReviewRole = MATRIX.some((item) => item.role === 'review') || outcome.reviewsKept;
  const unreviewed =
    reviewsOf(outcome) === null &&
    hasReviewRole &&
    outcome.reasons.some((name) => ['review_missing', 'pinned_approval_missing'].includes(name));
  return block(
    'Tests, gate and result',
    h(
      'ul',
      { class: 'ui-checks' },
      check(
        'Tests',
        tests
          ? code(tests.status)
          : outcome.queued
            ? 'passed, shown by the merge queue’s decision'
            : undefined,
      ),
      check('Gate', decided && code(decided.decision)),
      line(
        'Result',
        state(outcome.state, outcome.proof?.summary),
        outcome.reasons.map((name) =>
          h('span', null, reasonOf(name, outcome) ?? '', ' ', code(name)),
        ),
      ),
    ),
    outcome.proof?.who ? h('p', null, outcome.proof.who) : null,
    outcome.proof?.reasons.map((reason) => h('p', null, reason)),
    outcome.proof?.criteria.length
      ? h(
          'div',
          { class: 'ui-evidence ui-criteria' },
          h('h4', null, 'Criteria'),
          recordTable(
            'Criteria',
            [['Name'], ['What was asked'], ['Expected'], ['Answer']],
            outcome.proof.criteria,
          ),
        )
      : null,
    failedTests
      ? muted(
          'Tests failed before merge. Run ',
          code('temrax verify check'),
          ' to see the failing tests, fix the cause, and deliver a passing change.',
        )
      : null,
    unreviewed ? muted('Was it reviewed? ', addReview()) : null,
  );
}

const addReview = () => [
  'Name the folder of its result with ',
  code('temrax ui --router-results <folder>'),
  ' to add it.',
];

const UNFINISHED =
  'A review that did not finish leaves no verdict, and only a verdict names the role, the round and the findings.';
function evidenceOf({ verification, reviews, gate, merges }) {
  const unknown = ({ status }) => missingWord('unknown', status === 'finished' ? null : UNFINISHED);
  const tables = [
    [
      'Reviews',
      ['Role', 'Reviewer', 'Round', 'Verdict', 'Findings', 'Result', 'Time'],
      reviews.map((item) => [
        item.role ?? unknown(item),
        item.reviewer === null ? 'unknown' : setup(item.reviewer),
        item.round === null ? unknown(item) : String(item.round),
        code(item.verdict ?? item.status),
        item.findings === null
          ? unknown(item)
          : Object.entries(item.findings)
              .map(([level, count]) => `${count} ${level}`)
              .join(', '),
        identifier(item.result, 'the digest of the result'),
        timeCell(item.at),
      ]),
    ],
    [
      'Test runs',
      ['Status', 'Complete', 'Accepted by the gate', 'Run', 'Commit', 'Time'],
      verification.map((item) => [
        code(item.status),
        answerOf(item.complete),
        answerOf(item.gateValid),
        identifier(item.run, 'the run'),
        identifier(item.commit, 'the commit'),
        timeCell(item.at),
      ]),
    ],
    [
      'Gate decisions',
      ['Decision', 'Reasons', 'Record', 'Time'],
      gate.map((item) => [
        code(item.decision),
        item.reasons.length === 0 ? 'none' : codes(item.reasons),
        identifier(item.digest, 'the digest of the decision'),
        timeCell(item.at),
      ]),
    ],
    [
      'Merge',
      ['Commit', 'Base', 'Tree', 'Time'],
      merges.map((item) => [
        identifier(item.commit, 'the commit'),
        identifier(item.base, 'the base'),
        identifier(item.tree, 'the tree'),
        timeCell(item.at),
      ]),
    ],
  ];
  const empty = tables.filter(([, , rows]) => rows.length === 0).map(([title]) => title);
  return block(
    'Evidence',
    tables
      .filter(([, , rows]) => rows.length > 0)
      .map(([title, names, rows]) => {
        // A column that is unknown in every row says nothing.
        const kept = names.flatMap((_, index) =>
          rows.every((cells) => cells[index] === 'unknown') ? [] : [index],
        );
        const pick = (cells) => kept.map((index) => cells[index]);
        return h(
          'div',
          { class: 'ui-evidence' },
          h('h4', null, title),
          recordTable(
            title,
            pick(names).map((name) => [name]),
            rows.map(pick),
          ),
        );
      }),
    empty.length === 0
      ? null
      : muted(`No record on this computer: ${empty.join(', ').toLowerCase()}.`),
  );
}

/**
 * What is known about the cost of a change. "unknown" also stands beside a change that nobody
 * verified, so its sentence says nothing about the change itself.
 */
const MEASUREMENT = {
  complete: 'No record of this change is known to be missing.',
  partial: 'The amounts above may hold only a part of the cost.',
  unknown:
    'No usage with a price is recorded for this change, so its cost is unknown. Temrax reads model and cost from the sessions of Claude Code, Codex and Antigravity only.',
};

function measurementOfRow(outcome) {
  const gaps = Object.entries(outcome.missing);
  const free = Object.entries(outcome.cost.gaps);
  const unknown = linesOf(outcome, MATRIX).flatMap((line) => {
    const { entry } = line;
    const name = roleName(line.role);
    const unpaid = entry !== null && entry.paidBy.length === 0 ? whyUnpaid(entry) : null;
    return [
      { name, why: whyNoCost(line) },
      { name, why: unpaid },
    ];
  });
  if (mayLackReviews(outcome)) unknown.push({ name: ROLES.review, why: MORE_REVIEWS });
  const unpaidReview = outcome.work.some(({ role, cost }) => role === 'review' && cost === null);
  const status = measurementOf(outcome);
  const summary =
    status === 'complete' && unknown.some(({ why }) => why !== null)
      ? 'No cost record of this change is known to be missing.'
      : MEASUREMENT[status];
  return block(
    'Measurement',
    h('p', null, summary, gaps.length + free.length === 0 ? null : ' Missing:'),
    gaps.length + free.length === 0
      ? null
      : h(
          'ul',
          { class: 'ui-list' },
          gaps.map(([key, count]) =>
            h(
              'li',
              null,
              `${MISSING[key] ?? MISSING[key.split('/')[1]] ?? 'Records'}: ${count} `,
              code(key),
            ),
          ),
          free.map(([key, count]) =>
            h(
              'li',
              null,
              `Model calls without a price, ${UNPRICED[key] ?? 'reason'}: ${count} `,
              code(key),
            ),
          ),
        ),
    outcome.begunBefore
      ? h(
          'p',
          null,
          `Work on this change began before Temrax was set up. What ended before ${utc(COST.setup.since)} UTC is not part of its cost.`,
        )
      : null,
    reasonList(unknown),
    fetchHead(outcome),
    unpaidReview
      ? h(
          'p',
          null,
          'A review of this change is not in the amounts, because no usage of it is recorded here. ',
          addReview(),
        )
      : null,
  );
}

/** How to show Temrax the branch of a change that was merged by hand. */
function fetchHead(outcome) {
  if (DATA.project.github === null || !mergedByHand(outcome)) return null;
  return [
    h(
      'p',
      null,
      'It was merged without ',
      code('temrax deliver'),
      '. If a session did work on it, run this once in the project, then ',
      code('temrax ui'),
      ' again:',
    ),
    command(fetchHeads(outcome, COST.outcomes)),
  ];
}

/** Steps that every outcome goes through. Without a recorded time they say so. */
const STEPS = ['verification', 'gate', 'queue', 'ready_to_merge', 'wait-owner'];
/** Phases that stand with the role that did them. */
const OF_ROLES = ['turn', 'review', 'qa'];

/** The rows of the roles with their times, and why a time is missing. */
function roleTimes(outcome, long, at) {
  const lines = linesOf(outcome, MATRIX);
  const firsts = new Map(
    lines
      .filter(({ entry }) => entry)
      .toReversed()
      .map((line) => [line.role, line]),
  );
  const several = (role) => lines.filter((line) => line.role === role && line.entry).length > 1;
  return lines.map((line) => {
    const { role, entry } = line;
    const head = lineHead(line);
    const absent = { name: roleName(role), why: whyNoCost(line) };
    if (entry === null) return { cells: [...head, '', '', ''], quiet: true, ...absent };
    if (entry.caller !== null) {
      const inside = missingWord('part of the session');
      return { cells: [...head, inside, at(entry.from), at(entry.to)], ...absent };
    }
    // A session's working time is recorded for all of its models together.
    const whole = isOfSession(role);
    const seconds = whole ? outcome.sessionSeconds[role] : entry.seconds;
    const known = seconds !== null && seconds !== undefined;
    const partly = !whole && known && entry.timed < entry.runs;
    const hasMoment = entry.from !== null || entry.to !== null;
    const why =
      known && !partly
        ? null
        : whole
          ? hasMoment
            ? NO_SESSION_DURATION
            : NO_SESSION_TIME
          : NO_JOB_TIME;
    const time = [
      long(seconds, why),
      partly ? knownFor(entry.timed, entry.runs) : null,
      whole && known && several(role) ? sub('all sessions together') : null,
    ];
    return {
      cells: [
        ...head,
        whole && line !== firsts.get(role) ? '' : time,
        at(entry.from, why),
        at(entry.to, why),
      ],
      ...{ name: roleName(role), why },
    };
  });
}

/** The rows of the steps and the waits, and why a time is missing. */
function stepTimes({ evidence, spans, direct, ...outcome }, long, at) {
  const known = new Map(spansOf(outcome).map(({ key, seconds }) => [key, seconds]));
  const ends = { verification: evidence.verification, gate: evidence.gate };
  return [
    ...STEPS.filter((key) => !known.has(`${key}_estimated`)),
    ...[...known.keys()].filter((key) => !STEPS.includes(key) && !OF_ROLES.includes(key)),
  ].map((key) => {
    const name = phaseName(key);
    const end = ends[key]?.at(-1)?.at ?? null;
    const seconds = known.get(key);
    if (key === 'queue' && direct)
      return { cells: [name, '', '', missingWord(GAPS.unused), '', ''], name, why: null };
    const reason = key === 'gate' && direct ? LOCAL_GATE : NO_STEP_TIME[key];
    const why = seconds === undefined ? reason : null;
    if (seconds === undefined && end === null)
      return { cells: [name, '', '', long(seconds, why), '', ''], name, why };
    const [from, to] = spans[key.replace('wait-', '')] ?? [];
    // Waiting is a sum of pauses, which have no one start.
    const times = key.startsWith('wait-') && !from ? ['', ''] : [at(from, why), at(to ?? end, why)];
    return { cells: [name, '', '', long(seconds, why), ...times], name, why };
  });
}

function timeByRole(outcome) {
  const long = (seconds, why) =>
    seconds === null || seconds === undefined ? missingWord('not recorded', why) : lasted(seconds);
  const at = (time, why) => (time ? utc(time) : missingWord('not recorded', why));
  const roles = roleTimes(outcome, long, at);
  const steps = stepTimes(outcome, long, at);
  return [
    block(
      'Who worked, and how long',
      recordTable(
        'Every role with its model, effort and times',
        [
          ['Role'],
          ['Model and effort'],
          ['Runs', true],
          ['Working time', true],
          ['Start (UTC)', true],
          ['End (UTC)', true],
        ],
        roles,
        { groups: [steps.map(({ cells }) => cells)] },
      ),
      muted(
        'Roles can overlap, so their times do not add up to the time to land. Start and end are the first and the last call or job that is recorded.',
      ),
    ),
    timelineOf(outcome),
    whyMissing([...roles, ...steps]),
  ];
}

/** What happened when, from the records that hold a time. */
function timelineOf(outcome) {
  const { estimatedLanding, refusedAt, startToLandedSeconds, evidence } = outcome;
  const landedAt = outcome.confirmedAt ?? outcome.landedAt;
  const started =
    startToLandedSeconds === null ? null : Date.parse(landedAt) - startToLandedSeconds * 1000;
  const steps = [
    { at: started, name: 'Work started' },
    ...evidence.verification.map((item) => ({ at: item.at, name: ['Tests: ', code(item.status)] })),
    ...evidence.reviews.map((item) => ({
      at: item.at,
      name: ['Review: ', code(item.verdict ?? item.status)],
    })),
    ...evidence.gate.map((item) => ({ at: item.at, name: ['Gate: ', code(item.decision)] })),
    { at: refusedAt, name: 'Refused', last: true },
    { at: landedAt, name: estimatedLanding ? 'Landed (gate estimate)' : 'Landed', last: true },
  ]
    .filter(({ at }) => at !== null)
    .map((step) => ({ ...step, at: new Date(step.at).getTime() }))
    .sort((a, b) => a.at - b.at);
  if (steps.length < 2) return null;
  return block(
    'Timeline',
    h(
      'ol',
      { class: 'ui-timeline' },
      steps.map(({ at, name, last }) =>
        h(
          'li',
          { class: last ? 'ui-end-step' : null },
          h('span', { class: 'ui-step' }, name),
          h('span', { class: 'ui-when' }, `${utc(at)} UTC`),
          at === steps[0].at
            ? null
            : h('span', { class: 'ui-after' }, `after ${lasted((at - steps[0].at) / 1000)}`),
        ),
      ),
    ),
  );
}

/** The way to the same outcome elsewhere: the other area, GitHub, and the address of this row. */
function linksOf(outcome, area) {
  const { github, githubHost = 'github.com' } = DATA.project;
  const { pullRequest } = outcome;
  const [other, label] =
    area.id === 'cost'
      ? ['performance', 'Times of this outcome']
      : ['cost', 'Cost and evidence of this outcome'];
  return h(
    'p',
    { class: 'tx-row ui-links tx-screen' },
    h('a', { href: addressOfRow(other, outcome) }, label),
    github === null || pullRequest === null
      ? null
      : h(
          'a',
          { href: `https://${githubHost}/${github}/pull/${pullRequest}`, rel: 'noreferrer' },
          'Pull request on GitHub',
        ),
    h('a', { href: addressOfRow(area.id, outcome) }, 'Link to this row'),
  );
}
const addressOfRow = (id, outcome) =>
  `#/${id}/outcome/${encodeURIComponent(outcome.pullRequest ?? outcome.id)}`;

const costInside = (outcome) => [
  costByRole(outcome),
  checksOf(outcome),
  evidenceOf(outcome.evidence),
  measurementOfRow(outcome),
];
const performanceInside = timeByRole;
