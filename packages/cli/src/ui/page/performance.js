// The area "Performance": how long an outcome takes, which setup is fast and clean, what a change
// brought and where the time goes.
const PHASES = {
  turn: 'Model at work',
  session: 'Session open',
  subagent: 'Subagents at work',
  verification: 'Tests',
  qa: 'QA plan',
  review: 'Review',
  image: 'Image check',
  ci: 'CI',
  gate: 'Gate',
  group_ci: 'CI in the merge queue',
  ci_estimated: 'CI, estimated',
  gate_estimated: 'Gate, estimated',
  group_ci_estimated: 'CI in the merge queue, estimated',
  queue: 'In the merge queue',
  ready_to_merge: 'Ready until merged',
  'wait-owner': 'Waiting for you',
  'wait-review': 'Waiting for a review',
  'wait-ci': 'Waiting for CI',
  'wait-slot': 'Waiting for a free slot',
  'wait-host': 'Waiting for the computer',
  'wait-capacity': 'Waiting for the provider',
  'wait-unknown': 'Waiting, reason unknown',
};
const phaseName = (key) => PHASES[key] ?? key;
const GROUPS = {
  configuration: 'configuration',
  pin: 'Temrax version',
  rules: 'agent rules',
  tooling: 'tooling',
};

const one = (value) => value.toFixed(1);
const whole = (value) => `${Math.round(value * 100)} %`;
/** The figures of a set of outcomes beside their time. One that nothing records is left out. */
const FIGURES = [
  { key: 'reviews', name: 'Reviews per outcome', column: 'Reviews', show: one },
  {
    ...{ key: 'clean', name: 'No changes requested', column: 'No changes requested' },
    ...{ show: whole, apart: (value) => plural(Math.round(value * 100), 'point') },
  },
  { key: 'findings', name: 'Findings per outcome', column: 'Findings', show: one },
];
const recordedFigures = () => {
  const all = summaryOf(figureSelection(COST.outcomes, COST.proofsStarted).outcomes);
  return FIGURES.filter(({ key }) => all[key].count > 0);
};

function performanceFigures(items) {
  const selection = figureSelection(items, COST.proofsStarted);
  const { outcomes, previous } = selection;
  const unit = previous ? 'change with passed checks' : 'verified outcome';
  const figures = summaryOf(outcomes);
  const tile = (label, { count, value }, show, about) =>
    keyFigure(
      label,
      count === 0 ? 'unknown' : value === null ? 'too few' : show(value),
      null,
      ...about,
    );
  const known = ({ count }) => `Known for ${count} of ${plural(figures.landed, 'landed outcome')}.`;
  const { verifiedTime, verified } = figures;
  // One outcome has a time and no median.
  const single = outcomes.length === 1 ? outcomes[0].startToLandedSeconds : null;
  const hero =
    single !== null
      ? keyFigure(
          'Time to land',
          lasted(single),
          null,
          'From the start of the work until this one outcome landed.',
          proofNotes(selection),
        )
      : tile('Median time to a ' + unit, verifiedTime, lasted, [
          proofNotes(selection),
          'From the start of the work until the change landed. ',
          `Known for ${verifiedTime.count} of ${previous ? plural(verified, unit, 'changes with passed checks') : plural(verified, unit)}. `,
        ]);
  hero.classList.add('ui-hero');
  if (single !== null) restsOn(hero, 1, 'outcome');
  const about = {
    reviews: 'Finished reviews, for the outcomes that were reviewed.',
    clean: 'Reviewed outcomes where every review approved.',
    findings: 'Blockers and majors of all reviews together.',
  };
  return h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'figures' },
    h('h2', { id: 'figures', class: 'tx-sr' }, 'Key figures'),
    h(
      'dl',
      { class: 'ui-figures' },
      hero,
      recordedFigures().map(({ key, name, show }) =>
        tile(name, figures[key], show, [about[key], ' ', known(figures[key])]),
      ),
    ),
  );
}

function speedPanel(outcomes) {
  const rows = setupsOf(outcomes, timeRank);
  const shown = recordedFigures();
  const cells = (row, time) => [
    time,
    ...shown.map(({ key, show }) => figure(row[key], row.landed, show)),
    each(row, row.direct),
    String(row.landed),
    row.total.valued ? money(row.total) : unknown(),
  ];
  return tablePanel({
    id: 'speed',
    title: 'Which setup is fast and clean',
    lead: 'Within each kind of check, the shortest median time to land comes first. Reviews and findings are averages per reviewed outcome. Direct cost covers the outcomes in each group. Smaller changes can take less time.',
    columns: [
      ['Implementer'],
      ['Median time to land'],
      ...shown.map(({ column }) => [column, true]),
      ['Direct (USD)', true],
      ['Landed', true],
      ['Total cost (USD)', true],
    ],
    groups: setupGroups(rows, (group) => {
      const peak = Math.max(1, ...group.map((row) => row.size ?? 0));
      return setupRows(
        group,
        (row, index) => {
          const time = verifiedMedian(row);
          const drawn = row.size === null ? time : measure(row.size / peak, time, index === 0);
          return { head: implementerName(row), cells: cells(row, drawn) };
        },
        `fewer than ${MINIMUM} known times`,
        (sum) => [tooFew(), ...shown.map(() => ''), '', ...cells(sum, null).slice(-2)],
      );
    }),
    foot: rows.length < 2 ? null : totalsFoot(outcomes, 5 + shown.length),
    note: TOO_FEW,
  });
}

const signed = (difference, show) =>
  difference === 0 ? 'none' : `${difference > 0 ? '+' : '−'}${show(Math.abs(difference))}`;
/** The difference of two amounts at their upper ends, which are the ones that both always have. */
function costDifference(a, b) {
  if (!a || !b || a.max === null || b.max === null) return unknown();
  const difference = b.max - a.max;
  const amount = dollars(difference < 0n ? -difference : difference, 'nearest');
  const exact = a.method === 'exact' && b.method === 'exact';
  return [
    `${difference < 0n ? '−' : '+'}${amount}`,
    exact ? null : sub(a.sure && b.sure ? 'at the upper ends' : 'of the recorded cost'),
  ];
}

function comparedRows(a, b) {
  const count = (name, key) => ({
    head: name,
    // How much lies on each side is the ground of the comparison and no result of it.
    cells: [String(a[key]), String(b[key]), ''],
  });
  const known = ({ key, name, show, apart = show }) => ({
    head: name,
    cells: [
      key === 'verifiedTime' ? verifiedMedian(a) : figure(a[key], a.landed, show),
      key === 'verifiedTime' ? verifiedMedian(b) : figure(b[key], b.landed, show),
      a[key].value === null || b[key].value === null
        ? nothing()
        : signed(b[key].value - a[key].value, apart),
    ],
  });
  const cost = (name, key) => {
    const cell = (side) => [
      each(side, side[key]),
      side.unnamed[key] === 0 || side.verified < MINIMUM
        ? null
        : sub(`no implementer cost for ${side.unnamed[key]}`),
    ];
    // Without the implementer cost of an outcome a side looks cheaper than it was.
    const missing = a.unnamed[key] + b.unnamed[key] > 0;
    const few = Math.min(a.verified, b.verified) < MINIMUM;
    const difference = few
      ? nothing()
      : unpricedUsage(a) || unpricedUsage(b)
        ? [unknown(), sub('unpriced usage')]
        : missing
          ? [unknown(), sub('implementer cost is missing')]
          : costDifference(a[key], b[key]);
    return { head: name, cells: [cell(a), cell(b), difference] };
  };
  return [
    count('Landed outcomes', 'landed'),
    known({ key: 'verifiedTime', name: 'Median time to land', show: lasted }),
    ...recordedFigures().map(known),
    cost('Recorded direct cost per outcome (USD)', 'direct'),
    cost('Recorded all-in cost per outcome (USD)', 'allIn'),
  ];
}

/** The longest time that is compared on each side of a change. */
const LONGEST = 30 * DAY;
const changeName = ({ at, mark, groups }) =>
  `${utc(at)} · ${mark === null ? groups.map((name) => GROUPS[name] ?? name).join(', ') : `mark ${mark}`}`;

/** What stands on both sides: `fields` to choose it, the names, the outcomes and what they are. */
const COMPARISONS = {
  setup: {
    name: 'Two implementer setups',
    sides({ outcomes }, view) {
      const groups = Map.groupBy(
        outcomes.filter((item) => isSetup(item.implementer)),
        (item) => keyOf(item.implementer),
      );
      const byLanded = [...groups.values()]
        .map((group) => ({
          implementer: group[0].implementer,
          landed: group.filter((item) => item.landedAt !== null).length,
        }))
        .sort((a, b) => b.landed - a.landed);
      const options = byLanded.map(({ implementer }) => [
        keyOf(implementer),
        `${implementer.model} · ${effortName(implementer)}`,
      ]);
      const has = (key) => options.some(([value]) => value === key);
      const a = has(view.a) ? view.a : options[0]?.[0];
      const b = has(view.b) ? view.b : options.find(([value]) => value !== a)?.[0];
      if (b === undefined) return null;
      const pick = (key) => {
        const group = groups.get(key);
        return [setup(group[0].implementer), group];
      };
      return {
        fields: [
          ['a', 'A', options, a],
          ['b', 'B', options, b],
        ],
        sides: [pick(a), pick(b)],
        about: 'Both sides follow the filters above.',
      };
    },
  },
  period: {
    name: 'Two periods',
    sides(_, view, now) {
      const days = ['7', '30', '90'].includes(view.a) ? view.a : '7';
      const [before, after] = around(everyPeriod(view, now), now - Number(days) * DAY, days * DAY);
      return {
        fields: [
          [
            'a',
            'Length',
            ['7', '30', '90'].map((value) => [value, `The last ${value} days and those before`]),
            days,
          ],
        ],
        sides: [
          [`The ${days} days before`, before],
          [`The last ${days} days`, after],
        ],
        about: 'Both sides follow the filters above, without the period.',
      };
    },
  },
  change: {
    name: 'Before and after a change',
    sides(_, view, now) {
      if (COST.changes.length === 0) return null;
      const outcomes = everyPeriod(view, now);
      const split = ({ at }) =>
        around(outcomes, Date.parse(at), Math.min(LONGEST, now - Date.parse(at)));
      // The newest change that says something about time comes first.
      const enough = (change) => {
        const [before, after] = split(change);
        const timed = (items) =>
          items.filter((item) => countedOutcome(item) && item.startToLandedSeconds !== null);
        return matchedReviews(timed(before), timed(after)).some(
          ([, a, b]) => a.length >= MINIMUM && b.length >= MINIMUM,
        );
      };
      const chosen =
        COST.changes.find(({ at }) => at === view.a) ??
        COST.changes.find(enough) ??
        COST.changes[0];
      const [before, after] = split(chosen);
      const length = Math.min(LONGEST, now - Date.parse(chosen.at)) / 1000;
      return {
        fields: [
          [
            'a',
            'Change or mark',
            COST.changes.map((item) => [item.at, changeName(item)]),
            chosen.at,
          ],
        ],
        sides: [
          ['Before', before],
          ['After', after],
        ],
        about: `Each side covers ${lasted(length)}. Both follow the filters above, without the period.`,
      };
    },
  },
};
const everyPeriod = (view, now) => select(COST, { ...view, period: 'all' }, now).outcomes;

/** Match setups, periods and changes by the review recorded for each delivery. */
function matchedReviews(left, right) {
  const a = reviewGroups(left);
  const b = reviewGroups(right);
  return REVIEW_LEVELS.filter((level) => a.has(level) && b.has(level)).map((level) => [
    level,
    a.get(level),
    b.get(level),
  ]);
}

function comparePanel(shown, view, change) {
  // Below this count no choice gives both sides a figure.
  if (COST.outcomes.filter((item) => item.landedAt !== null).length < 2 * MINIMUM) return null;
  const kinds = Object.entries(COMPARISONS).filter(
    ([key]) => key !== 'change' || COST.changes.length > 0,
  );
  const by = kinds.some(([key]) => key === view.by) ? view.by : 'setup';
  const compared = COMPARISONS[by].sides(shown, view, Date.parse(DATA.generatedAt));
  const field = (key, label, options, value, next) => {
    const control = choice(options, { 'data-keep': `compare-${key}` });
    control.value = value;
    control.addEventListener('input', () => change(next(control.value)));
    return h('label', { class: 'tx-field' }, label, control);
  };
  const tools = h(
    'div',
    { class: 'tx-pad ui-filters ui-tools tx-screen' },
    field(
      'by',
      'Compare',
      kinds.map(([key, { name }]) => [key, name]),
      by,
      (value) => ({ by: value, a: '', b: '' }),
    ),
    (compared?.fields ?? []).map(([key, label, options, value]) =>
      field(key, label, options, value, (chosen) => ({ [key]: chosen })),
    ),
  );
  const title = 'Compare setups or periods';
  if (compared === null)
    return h(
      'section',
      { class: 'tx-panel', 'aria-labelledby': 'compare' },
      h('div', { class: 'tx-pad ui-head' }, h('h2', { id: 'compare' }, title)),
      tools,
      h(
        'div',
        { class: 'tx-pad ui-end' },
        muted('This selection holds only one implementer setup. A comparison needs two.'),
      ),
    );
  const [a, b] = compared.sides;
  const matched = matchedReviews(a[1], b[1]);
  // A phone has no room for a setup in the header. The fields above name it.
  const side = (letter, name) => [
    letter,
    h('span', { class: by === 'setup' ? 'ui-roomy' : null }, ': ', name),
  ];
  return tablePanel({
    id: 'compare',
    title,
    lead: compared.about + ' Only changes with the same kind of check are compared.',
    tools,
    columns: [['Figure'], [side('A', a[0]), true], [side('B', b[0]), true], ['Difference', true]],
    groups: matched.length
      ? matched.map(([level, left, right]) => [
          reviewHeading(level, 4),
          ...comparedRows(summaryOf(left), summaryOf(right)),
        ])
      : [
          [
            {
              head: 'No changes with the same kind of check on both sides.',
              cells: ['', '', ''],
            },
          ],
        ],
    note: ['This shows a difference and does not prove its cause. ', TOO_FEW],
  });
}

/** What stands out in words: how long people were waited for beside the work of the model. */
function waitingInWords(outcomes) {
  const both = outcomes
    .map((item) => Object.fromEntries(spansOf(item).map(({ key, seconds }) => [key, seconds])))
    .filter((spans) => spans.turn > 0 && spans['wait-owner'] !== undefined);
  const waited = medianOf(both.map((spans) => spans['wait-owner']));
  const worked = medianOf(both.map((spans) => spans.turn));
  if (waited.value === null) return null;
  return `In the ${both.length} outcomes with both records, the median wait for you was ${lasted(waited.value)} and the model worked ${lasted(worked.value)}. `;
}

function phasePanel(outcomes) {
  const phases = phasesOf(outcomes);
  if (phases.every(({ value }) => value === null)) return null;
  const peak = Math.max(...phases.map(({ value }) => value ?? 0));
  return tablePanel({
    id: 'phases',
    title: 'Where the time goes',
    lead: [
      h('span', { class: 'ui-outside' }, waitingInWords(outcomes)),
      'Median for each phase that is recorded. Phases can lie inside one another, so they do not add up to the time to land.',
    ],
    columns: [['Phase'], ['Median'], ['Outcomes', true]],
    groups: [
      phases.map(({ key, value, count }) => ({
        head: phaseName(key),
        cells: [value === null ? tooFew() : measure(value / peak, lasted(value)), String(count)],
      })),
    ],
  });
}

const countColumn = (key, label, value) => ({
  key,
  label,
  number: true,
  value,
  cell: (item) => (value(item) === null ? nothing() : String(value(item))),
});

addArea({
  id: 'performance',
  title: 'Performance',
  lead: 'How long a change takes from the start of the work until it lands, and how clean it comes out of review.',
  state: { by: 'setup', a: '', b: '' },
  columns: [
    {
      key: 'time',
      label: 'Time to land',
      number: true,
      value: (item) => item.startToLandedSeconds,
      cell: (item) =>
        item.startToLandedSeconds === null ? nothing() : lasted(item.startToLandedSeconds),
    },
    countColumn('reviews', 'Reviews', (item) => reviewsOf(item)?.length ?? null),
    countColumn('findings', 'Findings', (item) => item.findings),
    {
      key: 'measurement',
      label: 'Measurement',
      value: (item) => ORDER[timingOf(item).state],
      cell(item) {
        const { state: timed, roles } = timingOf(item);
        return [
          { complete: 'Complete', partial: 'Partial', unknown: 'Time unknown' }[timed],
          timed === 'partial' ? lackingFor(item, roles, 'working time', 'timed') : null,
        ];
      },
    },
  ],
  table: 'Select a row to see how much time each role and each step took.',
  inside: performanceInside,
  panels: ({ outcomes, ...rest }, view, change) => [
    performanceFigures(outcomes),
    speedPanel(outcomes),
    comparePanel({ outcomes, ...rest }, view, change),
    phasePanel(outcomes),
  ],
});
