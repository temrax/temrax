// The area "Cost per verified outcome": the key figures, which setup delivers, and what costs most.
const UNBOUND = 'work that belongs to no outcome, such as work before a change began';
const outside = (...words) => h('span', { class: 'ui-outside' }, ...words);

function unboundWarning(total, entries) {
  if (total.sure) return null;
  const models = [...new Set(entries.flatMap((entry) => entry.unpricedModels))];
  const missing = gapsOf(total).map((reason) =>
    reason === 'model_not_in_catalog' && models.length > 0
      ? `no list price for ${models.join(', ')}`
      : unpriced([reason]),
  );
  return outside(
    `Check the provider’s usage report for missing unassigned costs (${missing.join(', ')}).`,
  );
}

function unboundPanel({ unbound }) {
  if (unbound.length === 0) return null;
  const total = unboundTotal(unbound);
  return h(
    'dl',
    { class: 'tx-panel' },
    moneyFigure(
      'Spent without a verified outcome',
      total,
      `Cost of ${UNBOUND}.`,
      unboundWarning(total, unbound),
    ),
  );
}

function keyFigures(figures, all) {
  const { verified, priced, landed, open, refused, allIn, direct, lost, unbound, recorded } =
    figures;
  const { partial, unknown: none, measured } = figures;
  const { previous, legacy, proofOpen } = figures;
  const notChecked = landed - verified - proofOpen;
  const without = previous ? 'Spent without passed checks' : 'Spent without a verified outcome';
  const unit = previous ? 'change with passed checks' : 'verified outcome';
  const units = previous ? 'changes with passed checks' : 'verified outcomes';
  const count = figures.outcomes.length;
  const amount =
    unbound.valued === 0 ? null : `${money(unbound)} USD${unbound.sure ? '' : ' recorded'}`;
  const hero =
    verified === 0
      ? keyFigure('All-in cost per ' + unit, 'none', null, 'No verified outcome in this selection.')
      : moneyFigure(
          'All-in cost per ' + unit,
          allIn,
          // What the figure does not hold stands right below it, all of it in the same weight.
          proofNotes(figures),
          figures.unsure === 0
            ? null
            : outside(
                count === 1
                  ? 'A part of its cost is unknown.'
                  : `Cost ${[
                      none > 0 ? `unknown for ${none}` : null,
                      partial > 0 ? `partly unknown for ${partial}` : null,
                    ]
                      .filter(Boolean)
                      .join(' and ')} of ${count} outcomes.`,
              ),
          count === 1
            ? 'The recorded cost of this one outcome, with everything spent on the way.'
            : `The recorded cost of all ${count} outcomes in this selection, divided by the ${verified} that ${previous ? 'passed their checks' : 'landed verified'}${verified > priced ? ` (including ${verified - priced} with no recorded cost, so this can sit below Direct)` : ''}.`,
          amount === null ? null : outside(`Another ${amount} went into ${UNBOUND}.`),
          unbound.valued > 0 && missingChange() ? outside(missingChange()) : null,
        );
  hero.classList.add('ui-hero');

  restsOn(hero, verified, unit);
  const share = sharePercent(lost, recorded);
  return h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'figures' },
    h('h2', { id: 'figures', class: 'tx-sr' }, 'Key figures'),
    h(
      'dl',
      { class: 'ui-figures' },
      hero,
      verified === 0
        ? null
        : restsOn(
            moneyFigure(
              'Direct cost per ' + unit,
              direct,
              priced === 0
                ? 'No cost is recorded for the ' + units + '.'
                : priced === 1
                  ? 'Only the ' +
                    unit +
                    ' with a recorded cost, with its own failed attempts and review rounds.'
                  : `Only the ${priced} ${units} with a recorded cost, with their own failed attempts and review rounds.`,
              figures.unnamed.direct === 0
                ? null
                : ` For ${figures.unnamed.direct} of them no implementer cost is recorded.`,
            ),
            priced,
            unit,
          ),
      // With everything measured this would repeat the figures beside it.
      measured.count === 0 || measured.count === count
        ? null
        : measured.verified < MINIMUM
          ? keyFigure(
              'All-in, fully measured outcomes only',
              tooFew(),
              null,
              `The cost of ${plural(measured.count, 'outcome')} is fully measured, and ${measured.verified} ${previous ? 'passed their checks' : 'landed verified'}. A figure needs ${MINIMUM}.`,
            )
          : moneyFigure(
              'All-in, fully measured outcomes only',
              measured.allIn,
              `Over ${measured.count} outcomes in whose cost nothing is unknown, ${measured.verified} of them ${previous ? 'with passed checks' : 'verified'}. Direct: ${money(measured.direct)} USD.`,
            ),
      keyFigure(
        previous ? 'Changes with passed checks' : 'Verified outcomes',
        landed === 0 ? 'none landed' : `${verified} of ${landed} landed`,
        null,
        [
          proofOpen
            ? plural(proofOpen, 'change') +
              ' passed ' +
              (proofOpen === 1 ? 'its' : 'their') +
              ' checks with the proof open.'
            : null,
          notChecked > 0 ? notChecked + ' landed without a proof recorded here.' : null,
          refused > 0 ? `${refused} refused.` : null,
          open > 0 ? `${open} still open.` : null,
        ]
          .filter(Boolean)
          .join(' '),
      ),
      previous && !legacy
        ? null
        : lost.valued === 0 && gapsOf(lost).length === 0
          ? keyFigure(without, 'none recorded', null)
          : moneyFigure(
              without,
              lost,
              share === null ? null : `${share} of the recorded cost. `,
              'Outcomes not verified, refused or still open',
              amount === null ? '.' : `, and ${amount} of ${UNBOUND}.`,
              unboundWarning(unbound, all.unbound),
            ),
    ),
  );
}

function setupPanel({ outcomes }) {
  const rows = setupsOf(outcomes);
  const cells = (row, allIn) => [
    [
      allIn,
      row.unsure === 0 ? null : sub(`not fully known for ${row.unsure} of ${row.outcomes.length}`),
      unpricedUsage(row) && isSetup(row.implementer) ? sub('Unranked · unpriced usage') : null,
    ],
    each(row, row.direct),
    verifiedMedian(row),
    String(row.landed),
    row.total.valued === 0 ? unknown() : money(row.total),
  ];
  return tablePanel({
    id: 'setups',
    title: 'Which setup delivers',
    lead: 'Within each kind of check, the lowest recorded all-in cost per outcome comes first. Unpriced usage prevents a cost rank. Shared means more than one implementer setup worked on the change.',
    columns: [
      ['Implementer'],
      ['All-in cost per outcome (USD)'],
      ['Direct (USD)', true],
      ['Median time to land', true],
      ['Landed', true],
      ['Total cost (USD)', true],
    ],
    groups: setupGroups(rows, (group) => {
      const peak = largest(group.map((row) => row.size ?? 0n));
      return setupRows(
        group,
        (row, index) => {
          const allIn = each(row, row.allIn);
          const drawn =
            row.size === null ? allIn : measure(shareOf(row.size, peak), allIn, index === 0);
          return { head: implementerName(row), cells: cells(row, drawn) };
        },
        `fewer than ${MINIMUM} outcomes`,
        (sum) => [...cells(sum, tooFew()).slice(0, 1), '', '', ...cells(sum, null).slice(3)],
      );
    }),
    foot: rows.length < 2 ? null : totalsFoot(outcomes, 6),
    note: rows.some((row) => row.implementer !== null && row.verified < MINIMUM) ? TOO_FEW : null,
  });
}

const isCurrent = (role, { model, effort }) =>
  COST.current.some(
    (item) =>
      (item.role === role || (item.role === 'other' && item.name === role)) &&
      item.model === model &&
      item.effort === effort,
  );

function rolePanel({ outcomes }) {
  const roles = rolesOf(outcomes);
  if (roles.length === 0) return null;
  const total = costOf(outcomes);
  const whole = upperOf(total);
  const peak =
    whole === null
      ? 0n
      : largest(roles.flatMap(({ setups }) => setups.map((row) => upperOf(row.total) ?? 0n)));
  const cells = (row, cost) => [
    cost,
    sharePercent(row.total, total) ?? (total.method === 'lower' ? nothing('unknown') : unknown()),
    String(row.outcomes),
    tokenCount(row.tokens),
  ];
  return tablePanel({
    id: 'roles',
    title: 'Cost by role, model and effort',
    lead: [
      'An outcome counts for each setup that worked on it. Tests and the gate use no tokens, so they have no cost here.',
      outcomes.some((item) => !isMeasured(item)) ? ' Shares are of the recorded cost only.' : null,
      roles.some(({ role }) => role === 'architect')
        ? ' The architect’s share is an estimate from time windows.'
        : null,
    ],
    columns: [
      ['Role, model and effort'],
      ['Recorded cost (USD)'],
      ['Share', true],
      ['Outcomes', true],
      ['Tokens', true],
    ],
    groups: roles.map((group) => [
      {
        group: true,
        head: roleName(group.role),
        cells: cells(group, money(group.total) ?? unknown()),
      },
      ...group.setups.map((row) => {
        const shown =
          group.total.method === 'lower' &&
          row.total.method === 'upper' &&
          Object.keys(row.total.gaps).length === 0
            ? money({ ...row.total, sure: true })
            : money(row.total);
        return {
          head: [setup(row.setup), isCurrent(group.role, row.setup) ? [' ', tag('set now')] : null],
          cells: cells(
            row,
            row.total.valued === 0
              ? totalCell(row.total)
              : whole === null
                ? shown
                : measure(shareOf(upperOf(row.total), peak), shown),
          ),
        };
      }),
    ]),
  });
}

const ORDER = { complete: 0, partial: 1, unknown: 2 };
const small = (text) => text.replace(/^[A-Z](?=[a-z])/u, (first) => first.toLowerCase());
const names = (roles) => [...new Set(roles)].map((role) => small(roleName(role))).join(', ');
/** Names at the start of a line: only the first keeps its capital. */
const inOneLine = (list) =>
  [...new Set(list)].map((text, index) => (index === 0 ? text : small(text))).join(', ');
/** Those of the roles that have a figure in none of their runs. */
const unrecorded = ({ work }, roles, known) =>
  roles.filter((role) => !work.some((entry) => roleOf(entry) === role && entry[known] > 0));
/** The roles that lack a figure in every run, or else those that lack it in some. */
function lackingFor(outcome, roles, figure, known) {
  const none = unrecorded(outcome, roles, known);
  return sub(
    none.length > 0
      ? `no ${figure} recorded for ${names(none)}`
      : `${figure} partly recorded for ${names(roles)}`,
  );
}
/** What is missing in a cost, the roles without one first. */
function lacking(item) {
  const roles = openRoles(item);
  const sure = item.work.every((entry) => entry.priced === entry.runs);
  if (sure && roles.join() === 'review' && mayLackReviews(item))
    return sub('reviews may be missing');
  if (roles.length > 0) {
    const confirmed = roles.filter((role) => !unconfirmedRole(item, role));
    if (confirmed.length === 0) return sub(`not recorded whether ${names(roles)} ran`);
    return lackingFor(item, confirmed, 'cost', 'priced');
  }
  const missing = Object.keys(item.missing);
  return missing.length === 0 ? null : sub(plural(missing.length, 'kind'), ' of record missing');
}
const COST_COLUMNS = [
  {
    key: 'cost',
    label: 'Cost (USD)',
    number: true,
    value: (item) => sizeOf(totalOf([item.cost])),
    cell: (item) => amountCell(item.cost, isMeasured(item)),
  },
  {
    key: 'measurement',
    label: 'Measurement',
    value: (item) => ORDER[measurementOf(item)],
    cell: (item) => {
      const measured = measurementOf(item);
      return [
        { complete: 'Complete', partial: 'Partial', unknown: 'Cost unknown' }[measured],
        measured === 'partial' ? lacking(item) : null,
      ];
    },
  },
];

function costPanels(shown) {
  const figures = figuresOf(shown);
  return [keyFigures(figures, shown), setupPanel(shown), rolePanel(shown)];
}

addArea({
  id: 'cost',
  title: 'Cost per verified outcome',
  lead: 'Dollar amounts are API equivalents, calculated from the recorded tokens at list prices, not an invoice.',
  table: 'Select a row to see the cost of each role and the evidence for this change.',
  columns: COST_COLUMNS,
  inside: costInside,
  unbound: unboundPanel,
  panels: costPanels,
});
