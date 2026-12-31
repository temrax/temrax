// What the areas share: the words for codes, the filters and the table of outcomes.
let COST = DATA.cost;
const RESULTS = {
  verified: ['tx-ok', '✓', 'Verified'],
  proof_open: ['tx-warn', '!', 'Checks passed, proof open'],
  earlier: ['', '○', COST?.proofsStarted ? 'Checks passed (before 1.6.0)' : 'Checks passed'],
  not_verified: ['tx-warn', '!', 'Not verified'],
  refused: ['tx-error', '✕', 'Refused'],
  open: ['', '○', 'Open'],
};
const ROLES = {
  implementer: 'Implementer',
  advisor: 'Advisor',
  helper: 'Helper',
  qa: 'QA engineer',
  review: 'Reviewer',
  'image-checker': 'Image checker',
  architect: 'Architect',
  other: 'No role recorded',
};
const roleName = (role) => ROLES[role] ?? role;
const REASONS = {
  merge_unknown: 'No merge is recorded yet.',
  verification_missing: 'No test run from before the merge is recorded here.',
  verification_order_unknown: 'Which test run was the last before the merge is unknown.',
  verification_not_green: 'The last test run before the merge was not green.',
  review_missing: 'No review from before the merge is recorded here.',
  review_order_unknown: 'Which review was the last before the merge is unknown.',
  review_not_approved: 'The last review before the merge did not approve.',
  pinned_approval_missing: 'No approving review is recorded here.',
};
/** Why a delivery was refused. */
const REFUSALS = {
  red_evidence: 'A test failed.',
  // The tests could not be run or counted.
  adapter_refused: 'Temrax could not work out the tests of this project.',
  dirty_tree: 'The folder held changes that were not committed.',
  dirty_tree_line_endings: 'Files in the folder have other line endings than in the commit.',
  growth_unapproved: 'More tests than approved would have to run.',
  interrupted: 'The test run was interrupted.',
  inventory_missing: 'Temrax could not list the tests of this project.',
  no_results: 'The tests ran without a result that Temrax could read.',
  runner_unqualified:
    'A program that the tests need is missing or is not the one this project uses.',
  selection_unknown: 'Temrax could not tell which tests the change needs.',
  stale_plan: 'The approved test plan no longer fits the change.',
  unbound_plan: 'The tests did not follow the approved plan.',
  uncovered: 'No test covers a part of the change.',
  window_missing: 'The computer had no room for the tests at that time.',
  // The gate said no.
  acceptance_missing: 'Somebody has to look at the changed screens and accept them first.',
  acceptance_stale: 'The change is no longer the one that was accepted.',
  acceptance_unlisted: 'The person who accepted it may not do so in this project.',
  assignment_missing: 'A review or check that the project requires is missing.',
  binding_mismatch: 'Its review belongs to another pull request.',
  changes_requested: 'A review asked for changes.',
  content_omitted: 'Its review did not see everything that changed.',
  contract_unauthorized: 'The order for this change is not approved.',
  contract_unknown: 'The order for this change could not be read.',
  family_ineligible: 'Its reviewer was not independent enough of the author.',
  first_review_missing: 'The review that has to come first is missing.',
  gate_unconfigured: 'The project has no settings for the gate.',
  image_changed: 'The changed screens look different from those that were accepted.',
  kinds_mixed: 'The records of one reviewer contradict each other.',
  non_strict_review: 'Its review ran with fewer limits than the project allows.',
  qa_order_unreadable: 'The text of the pull request could not be read.',
  record_stale: 'After its review the change, the main branch or the rules changed.',
  result_blocked: 'A required check could not finish.',
  result_owner_needed: 'A required check left a question that a person has to answer.',
  role_unconfigured: 'The project names no reviewer for a required review.',
  round_conflict: 'Two reviews claim the same round.',
  state_unknown: 'The answer of a review could not be read.',
  validity_unknown: 'Nothing shows whether its review still fits the change.',
  verify_contract_mismatch: 'The tests ran for another order.',
  verify_missing: 'No passed test run is recorded for it.',
  verify_observing: 'The project only watches its tests and does not require them.',
  verify_stale:
    'It has to be tested again: the main branch moved, or the record of the test run cannot be read.',
};
const UNPRICED = {
  model_not_in_catalog: 'no list price for the model',
  provider_mismatch: 'model recorded for another provider',
  missing_usage: 'tokens not recorded',
  invalid_usage: 'token counts not usable',
  missing_rate: 'no list price for one kind of token',
  invalid_amount: 'recorded amount not usable',
};
const MISSING = {
  unknown_format_version: 'Records in a format this Temrax does not know',
  invalid_record: 'Records that could not be read',
  missing_usage: 'Model calls without a token count',
  missing_cost: 'Model calls without a recorded cost',
  missing_price: 'Model calls without a list price',
  missing_time: 'Records without a time',
  missing_source: 'Expected records that were not found',
  missing_cut: 'Usage without a known stage of work',
  'attribution/missing_source': 'Work that cannot be told apart from that of another change',
};
const FILTERS = { period: 'all', result: '', implementer: '', reviewer: '', search: '' };
const SORT = { sort: 'landed', dir: 'descending' };
/** How many outcomes stand in the table at first, and how many a click adds. */
const FIRST = 10;
const MORE = 20;

const state = (name, summary) => {
  const [style, sign, label] = RESULTS[name];
  return h(
    'span',
    { class: `tx-state ${style}${summary ? ' ui-proof' : ''}` },
    h('span', { 'aria-hidden': true }, sign),
    summary ?? label,
  );
};
const codes = (names) => names.map((name, index) => [index > 0 ? ' ' : '', code(name)]);
const nameOf = (outcome) => (outcome.pullRequest === null ? outcome.id : `#${outcome.pullRequest}`);
const gapsOf = ({ gaps }) => Object.keys(gaps);
const unpriced = (names) => names.map((name) => UNPRICED[name] ?? name).join(', ');

/** An amount with what is missing in it. Unknown is a word with its reason and never a zero. */
function totalCell(total) {
  const missing = gapsOf(total);
  if (total.valued === 0)
    return [unknown(), sub(missing.length === 0 ? 'no usage recorded' : unpriced(missing))];
  return [money(total), missing.length === 0 ? null : sub(`partial: ${unpriced(missing)}`)];
}

const amountCell = (amount, sure) => totalCell({ ...totalOf([amount]), sure });

/** The changes the page leaves out, or `null` when there are none. */
function earlierChanges() {
  const count = COST?.earlier ?? 0;
  if (count === 0) return null;
  if (!COST.startKnown)
    return `Check the setup date in Git because Temrax cannot tell whether to count ${plural(count, 'change')}.`;
  return `Not counted: ${plural(count, 'change')} that landed before the first record of Temrax.`;
}

/** Commits on the main branch without a matching delivery record in this clone since the first recorded delivery. */
function directCommitsNote() {
  const count = COST?.directCommits ?? 0;
  if (count === 0) return null;
  return `At least ${plural(count, 'commit')} on the main branch ${count === 1 ? 'has' : 'have'} no matching delivery record in this clone since the first recorded delivery; ${count === 1 ? 'it is' : 'they are'} not in the table.`;
}

/** Work of no outcome can be that of a change whose landing says nothing about it. `null`: no sign of one. */
function missingChange() {
  if (!COST?.unnamed || DATA.project.github === null) return null;
  return [
    'A change that was merged on GitHub is missing here when its commit names no pull request. ',
    code('gh pr list --state merged'),
    ' shows the merged ones.',
  ];
}

/** After a delivery the change lies on GitHub. Only a fetch brings it into the records read here. */
function fetchFirst() {
  const count = COST?.unfetched ?? 0;
  if (count === 0) return null;
  return h(
    'section',
    { class: 'tx-panel ui-first', 'aria-labelledby': 'fetch' },
    h('h2', { id: 'fetch' }, 'Fetch your main branch'),
    h(
      'p',
      null,
      `The gate let ${plural(count, 'pull request')} through that your local copy of the main branch does not hold yet. Where the rules leave the merge to GitHub, merge there first. Then fetch it and run `,
      code('temrax ui'),
      ' again.',
    ),
    command('git fetch'),
  );
}

const TIMED_OUT_LABELS = {
  'gate-local': 'gate decisions',
  'process-change': 'process history',
};

/** A Git read hit its time limit: disclose the gap instead of showing partial data as complete. */
function timedOutNotice() {
  const sources = COST?.timedOut ?? [];
  if (sources.length === 0) return null;
  const names = sources.map((name) => TIMED_OUT_LABELS[name] ?? name).join(' and ');
  return note('Incomplete reading (time limit reached)', [
    `Reading ${names} hit its time limit and was recorded as a gap. Run `,
    code('temrax observe'),
    ' or ',
    code('temrax ui'),
    ' again on a less busy computer.',
  ]);
}

/** What a new project sees before its first verified outcome. */
function firstSteps(area = null) {
  const explain =
    area?.id === 'performance'
      ? ', this page shows how long each verified change took to land, along with its reviews and findings.'
      : ', this page shows what a verified change cost you, with everything spent on the way. Each change gets a row with its tests, reviews and gate decision.';
  return h(
    'section',
    { class: 'tx-panel ui-first', 'aria-labelledby': 'first' },
    h('h2', { id: 'first' }, 'No verified outcome yet'),
    h('p', null, 'After your first ', code('temrax deliver'), explain),
    DATA.journal.state === 'not_set_up'
      ? DATA.journal.message !== null && / (?:in|from) --config-dir\b/u.test(DATA.journal.message)
        ? [h('p', null, DATA.journal.message)]
        : [
            h(
              'p',
              null,
              'Your main branch holds no Temrax configuration yet. Set up the project first, then commit and push the new files.',
            ),
            command('temrax init'),
          ]
      : [
          h('p', null, 'Run this command in the checkout of a ready pull request.'),
          command('temrax deliver'),
        ],
    earlierChanges() && muted(earlierChanges()),
    missingChange() && muted(missingChange()),
  );
}

const ARROWS = {
  none: 'M5 6l3-3 3 3M5 10l3 3 3-3',
  ascending: 'M8 13V3M4 7l4-4 4 4',
  descending: 'M8 3v10M4 9l4 4 4-4',
  closed: 'M6 4l4 4-4 4',
};
function arrow(direction) {
  const make = (name, attributes) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    return node;
  };
  const svg = make('svg', {
    ...{ width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor' },
    ...{ 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
    'aria-hidden': true,
  });
  svg.append(make('path', { d: ARROWS[direction] }));
  return svg;
}

/** A reason in words. A missing approval says what the recorded reviews answered instead. */
function reasonOf(name, item) {
  if (item.state === 'refused') return REFUSALS[name] ?? null;
  const reviews = name === 'pinned_approval_missing' ? reviewsOf(item) : null;
  if (reviews === null) return REASONS[name] ?? null;
  if (reviews.some(({ verdict }) => verdict === 'approve'))
    return 'The recorded approval does not count: it left findings open, or nothing ties it to the landed commit.';
  if (reviews.some(({ verdict }) => verdict !== 'request_changes')) return REASONS[name];
  return reviews.length === 1
    ? 'The recorded review asked for changes; no approving one is recorded.'
    : `All ${reviews.length} recorded reviews asked for changes; no approving one is recorded.`;
}
/** Why a change was refused. A newer gate can give a reason that has no sentence here, so its code stands there. */
const whyRefused = (item) => item.reasons.map((name) => reasonOf(name, item) ?? name);
/** The first columns of every area: which outcome, whether it is verified, and when it landed. */
const COLUMNS = [
  {
    key: 'outcome',
    label: 'Outcome',
    value: (item) => item.pullRequest ?? item.id,
    cell: (item, button) =>
      h(
        'div',
        { class: 'ui-outcome' },
        button,
        item.title ? h('span', { class: 'ui-title' }, item.title) : null,
        nameOf(item) === item.id || item.id === String(item.pullRequest)
          ? null
          : h('span', { class: 'ui-own-id' }, item.id),
        state(item.state, item.proof?.summary),
        item.state === 'refused'
          ? whyRefused(item).map((why) => h('span', { class: 'ui-reason' }, why))
          : null,
      ),
  },
  {
    key: 'landed',
    label: 'Landed (UTC)',
    number: true,
    // A refused change stands where its delivery ended, not after all that landed.
    value: (item) => {
      const at = item.landedAt ?? item.refusedAt;
      return at === null ? null : Date.parse(at);
    },
    cell: (item) =>
      item.landedAt === null
        ? missingWord('not landed')
        : item.estimatedLanding
          ? [utc(item.landedAt), ' (gate estimate)']
          : utc(item.confirmedAt ?? item.landedAt),
  },
];

/** A column without a value in all the recorded outcomes says nothing and is left out. */
const columnsOf = (area) =>
  [...COLUMNS, ...area.columns].filter(({ value }) =>
    COST.outcomes.some((item) => value(item) !== null),
  );

function sorted(items, columns, { sort, dir }) {
  const { value } = columns.find((column) => column.key === sort);
  const sign = dir === 'ascending' ? 1 : -1;
  return items
    .map((item) => [value(item), item])
    .sort(([a], [b]) => {
      // An unknown value stands last in both directions.
      if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
      if (typeof a !== typeof b) return typeof a === 'string' ? 1 : -1;
      return (a < b ? -1 : a > b ? 1 : 0) * sign;
    })
    .map(([, item]) => item);
}

/** The rows that are open, in each area. They stay open when the page draws them anew. */
const OPENED = new Set();

/** The row of an outcome and the one below it, which a click opens with everything recorded. */
function outcomeRow(area, columns, item, index, linked) {
  const key = `${area.id}/${item.id}`;
  const id = `inside-${index}`;
  const button = h(
    'button',
    {
      ...{ class: 'tx-sort ui-fold', type: 'button', 'aria-controls': id },
      'data-keep': `row-${item.id}`,
    },
    arrow('closed'),
    nameOf(item),
  );
  const inner = h('td', { class: 'ui-inside', role: 'cell', colspan: columns.length });
  const below = h('tr', { class: 'ui-below', role: 'row', id }, inner);
  const open = (wanted) => {
    if (wanted && inner.childElementCount === 0) {
      if (item.title) inner.append(h('p', { class: 'ui-title' }, item.title));
      if (item.landingNote) inner.append(muted(item.landingNote));
      inner.append(...area.inside(item).filter(Boolean), linksOf(item, area));
    }
    below.hidden = !wanted;
    button.setAttribute('aria-expanded', String(wanted));
    if (wanted) OPENED.add(key);
    else OPENED.delete(key);
  };
  open(OPENED.has(key));
  function clicked({ target, detail }) {
    // Selecting text is no click: neither a drag nor the second click of a double click opens.
    const selecting = detail > 2 || (detail === 1 && !getSelection().isCollapsed);
    if (target.closest('button') === null && selecting) return;
    open(below.hidden);
  }
  const row = h(
    'tr',
    { class: linked ? 'ui-row ui-linked' : 'ui-row', role: 'row', onclick: clicked },
    columns.map((column, place) =>
      place === 0
        ? h('th', { scope: 'row', role: 'rowheader' }, column.cell(item, button))
        : h(
            'td',
            { role: 'cell', class: column.number ? 'tx-num' : null, 'data-label': column.label },
            column.cell(item),
          ),
    ),
  );
  return [row, below];
}

/** The outcomes, the first ones at once. Sorting and the filters hold for all of them. */
function outcomeTable(area, items, view, { limit, linked, onSort, onMore, clear }) {
  const columns = columnsOf(area);
  const head = columns.map((column) => {
    const direction = column.key === view.sort ? view.dir : 'none';
    return h(
      'th',
      {
        ...{ scope: 'col', role: 'columnheader' },
        class: column.number ? 'tx-num' : null,
        'aria-sort': direction === 'none' ? null : direction,
      },
      h(
        'button',
        {
          class: 'tx-sort',
          type: 'button',
          'data-keep': `sort-${column.key}`,
          onclick: () =>
            onSort(column.key, direction === 'descending' ? 'ascending' : 'descending'),
        },
        column.label,
        arrow(direction),
      ),
    );
  });
  const all = sorted(items, columns, view);
  // The row that the address names is always among those shown.
  const count = Math.min(all.length, Math.max(limit, all.indexOf(linked) + 1));
  const more = (label, wanted) =>
    h(
      'button',
      {
        ...{ class: 'tx-btn', type: 'button', 'data-keep': `more-${label}` },
        onclick: () => onMore(wanted),
      },
      label,
    );
  const left = all.length - count;
  return h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'outcomes' },
    h(
      'div',
      { class: 'tx-pad ui-head' },
      h('h2', { id: 'outcomes' }, 'Outcomes'),
      muted(
        'Each row shows a recorded change. An interrupted run or a failed test without a known pull request may have no row. ',
        area.table,
        earlierChanges() ? [' ', earlierChanges()] : null,
        directCommitsNote() ? [' ', directCommitsNote()] : null,
      ),
    ),
    h(
      'table',
      {
        class: `tx-table tx-dense ui-stacked ui-outcomes ui-of-${area.id}`,
        ...{ role: 'table', 'aria-labelledby': 'outcomes' },
      },
      h('thead', { role: 'rowgroup' }, h('tr', { role: 'row' }, head)),
      h(
        'tbody',
        { role: 'rowgroup' },
        all
          .slice(0, count)
          .map((item, index) => outcomeRow(area, columns, item, index, item === linked)),
      ),
    ),
    items.length === 0
      ? h(
          'div',
          { class: 'tx-pad tx-row' },
          'No outcomes match these filters.',
          h('button', { class: 'tx-btn', type: 'button', onclick: clear }, 'Clear filters'),
        )
      : all.length <= FIRST
        ? null
        : h(
            'div',
            { class: 'tx-pad tx-row ui-more tx-screen' },
            h('span', { class: 'tx-muted' }, `${count} of ${all.length} shown`),
            left > MORE ? more(`Show ${MORE} more`, count + MORE) : null,
            left > 0 ? more('Show all', Infinity) : more('Show fewer', FIRST),
          ),
  );
}

/** Reads the address. What it does not name, or names wrongly, has its default. */
function viewOf(area, query) {
  const view = { ...FILTERS, ...SORT, ...area.state };
  for (const key of Object.keys(view)) view[key] = query.get(key) ?? view[key];
  if (!['all', '7', '30', '90'].includes(view.period)) view.period = FILTERS.period;
  if (!Object.hasOwn(RESULTS, view.result)) view.result = FILTERS.result;
  if (!columnsOf(area).some((column) => column.key === view.sort)) view.sort = SORT.sort;
  if (!['ascending', 'descending'].includes(view.dir)) view.dir = SORT.dir;
  return view;
}
/** The address of a view, with only what is not as it is by default. */
function addressOf(id, view, defaults) {
  const named = Object.keys(defaults).filter((key) => view[key] !== defaults[key]);
  const query = new URLSearchParams(named.map((key) => [key, view[key]]));
  return `#/${id}${named.length === 0 ? '' : `?${query}`}`;
}
/** Keeps the view in the address, and its filters in the links to the other areas. */
function remember(area, view, written = true) {
  area.address = addressOf(area.id, view, { ...FILTERS, ...SORT, ...area.state });
  for (const other of AREAS) if (other !== area) other.address = addressOf(other.id, view, FILTERS);
  if (written) history.replaceState(null, '', area.address);
  showAreas(area);
}

/** For a choice, which has less room than a table. */
const effortName = ({ effort }) => effort ?? 'effort not recorded';
/** The efforts stand under their model: the same word means something else for another model. */
function setupChoices(role) {
  const setups = COST.outcomes.flatMap((item) => setupsIn(item, role));
  const models = groupBy(setups, ({ model }) => model);
  return [...models]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([model, group]) => {
      const efforts = [...new Map(group.map((entry) => [keyOf(entry), entry]))]
        .map(([key, entry]) => [key, `${model} · ${effortName(entry)}`])
        .sort(([, a], [, b]) => (a < b ? -1 : 1));
      return [
        model,
        [...(efforts.length > 1 ? [[model, `${model} · any effort`]] : []), ...efforts],
      ];
    });
}

/** A choice. An option with a list instead of a label is a group of options. */
function choice(options, attributes = {}) {
  const option = ([value, label]) => h('option', { value }, label);
  return h(
    'select',
    { class: 'tx-input', ...attributes },
    options.map(([value, label]) =>
      Array.isArray(label)
        ? h('optgroup', { label: value }, label.map(option))
        : option([value, label]),
    ),
  );
}

/** The filters, the key figures, the outcomes that the filters leave, and the area's other panels. */
function outcomeList(area, query, named) {
  const view = viewOf(area, query);
  area.limit ??= FIRST;
  let linked = named;
  if (linked) OPENED.add(`${area.id}/${linked.id}`);
  const results = h('div', { class: 'ui-results' });
  const answer = h('span', { class: 'tx-muted', role: 'status' });
  const controls = {};
  const field = (key, label, control) => {
    controls[key] = control;
    control.value = view[key];
    control.addEventListener('input', () => {
      area.limit = FIRST;
      change({ [key]: control.value });
    });
    return h('label', { class: `tx-field ui-${key}` }, label, control);
  };
  const clearButton = h(
    'button',
    { class: 'tx-btn', type: 'button', onclick: () => clear() },
    'Clear filters',
  );
  const filters = h(
    'section',
    { class: 'tx-panel tx-pad tx-screen ui-filters', 'aria-label': 'Filters' },
    field(
      'period',
      'Period',
      choice([
        ['all', 'All time'],
        ['7', 'Last 7 days'],
        ['30', 'Last 30 days'],
        ['90', 'Last 90 days'],
      ]),
    ),
    field(
      'result',
      'Result',
      choice([
        ['', 'All results'],
        ...Object.entries(RESULTS).map(([key, [, , name]]) => [key, name]),
      ]),
    ),
    field(
      'implementer',
      'Implementer model and effort',
      choice([['', 'All implementers'], ...setupChoices('implementer')]),
    ),
    field(
      'reviewer',
      'Reviewer model and effort',
      choice([['', 'All reviewers'], ...setupChoices('review')]),
    ),
    field(
      'search',
      'Search',
      h('input', {
        class: 'tx-input',
        type: 'search',
        placeholder: 'Pull request',
        autocomplete: 'off',
      }),
    ),
    h('div', { class: 'ui-answer' }, answer, clearButton),
  );
  function show() {
    const shown = select(COST, view, Date.parse(DATA.generatedAt));
    answer.textContent = `${shown.outcomes.length} of ${plural(COST.outcomes.length, 'outcome')}`;
    clearButton.disabled = Object.entries(FILTERS).every(([key, value]) => view[key] === value);
    // The controls are drawn anew, so the one in use gets its focus back.
    const held = results.contains(document.activeElement) && document.activeElement.dataset.keep;
    const [figures, ...others] =
      shown.outcomes.length === 0 ? [area.unbound?.(shown)] : area.panels(shown, view, change);
    const table = outcomeTable(area, shown.outcomes, view, {
      limit: area.limit,
      linked,
      clear,
      onSort: (sort, dir) => change({ sort, dir }),
      onMore(wanted) {
        area.limit = wanted;
        show();
      },
    });
    results.replaceChildren(...[figures, table, ...others].filter(Boolean));
    if (held) results.querySelector(`[data-keep="${CSS.escape(held)}"]`)?.focus();
  }
  function change(next) {
    linked = null;
    Object.assign(view, next);
    remember(area, view);
    show();
  }
  function clear() {
    for (const [key, control] of Object.entries(controls)) control.value = FILTERS[key];
    area.limit = FIRST;
    change(FILTERS);
    controls.period.focus();
  }
  // A choice that no recorded outcome has would leave the list empty without showing why.
  for (const key of ['implementer', 'reviewer'])
    if (controls[key].value !== view[key]) controls[key].value = view[key] = '';
  // The address of one outcome stays as it is until the reader changes the view.
  remember(area, view, !named);
  show();
  const hasActiveFilter = Object.entries(FILTERS).some(([key, value]) => view[key] !== value);
  return COST.outcomes.length <= 1 && !hasActiveFilter ? [results] : [filters, results];
}

/** Draws an area: what stands in its way, or its outcomes, with the one open that is named. */
function drawArea(area, [kind, id], query) {
  const { state: journal, code: reason, message } = DATA.journal;
  const head = h(
    'div',
    { class: 'tx-intro' },
    h('h1', { id: 'title', tabindex: -1 }, area.title),
    standing(),
  );
  if (journal === 'unreadable')
    return [
      head,
      note(
        'No figures',
        reason === 'config_refused'
          ? message !== null && / (?:in|from) --config-dir\b/u.test(message)
            ? [
                'Temrax could not read temrax.config.json from --config-dir (',
                code(reason),
                `): ${message} Run `,
                code('temrax ui'),
                ' again after fixing the configuration folder.',
              ]
            : [
                'Temrax could not read temrax.config.json on the default branch (',
                code(reason),
                message === null ? ').' : `): ${message}`,
                ' Fix temrax.config.json on the default branch, commit it, and run ',
                code('temrax ui'),
                ' again.',
              ]
          : [
              'Temrax could not read the records of this project (',
              code(reason),
              message === null ? ').' : `): ${message}`,
              ' Check the repository and run ',
              code('temrax ui'),
              ' again.',
            ],
      ),
    ];
  const next = fetchFirst() ?? firstSteps(area);
  const timeout = timedOutNotice();
  const notices = timeout ? [timeout] : [];
  if (COST === null) return [head, ...notices, next];
  if (COST.outcomes.length === 0) {
    const shown = select(COST, viewOf(area, query), Date.parse(DATA.generatedAt));
    const spending = area.unbound?.(shown);
    if (!spending) return [head, ...notices, next];
    head.append(muted(area.lead));
    return [head, ...notices, spending, next];
  }
  head.append(muted(area.lead));
  const started = COST.outcomes.some((item) =>
    ['verified', 'earlier', 'proof_open'].includes(item.state),
  );
  // An address names an outcome by its own name or by its pull request.
  const named =
    kind !== 'outcome' || id === undefined
      ? null
      : (COST.outcomes.find((item) => item.id === id) ??
        COST.outcomes.find((item) => String(item.pullRequest) === id));
  if (named === undefined)
    head.append(
      note('Outcome not found', ['This page holds no outcome with the name ', code(id), '.']),
    );
  return [head, ...notices, started ? fetchFirst() : next, outcomeList(area, query, named ?? null)];
}

/** An area is its title and lead, the columns, panels and address state of its own. */
const addArea = (area) => AREAS.push({ state: {}, address: `#/${area.id}`, ...area });

/** Notes use the very same selection as the figure above them. */
function proofNotes({ previous, oldCount, outcomes }) {
  if (previous)
    return COST.proofsStarted
      ? muted(
          'No change has landed Verified yet. These figures are for ' +
            plural(oldCount, 'change') +
            ' under the earlier rule.',
        )
      : null;
  const groups = reviewGroups(outcomes);
  const parts = [];
  for (const [level, words] of [
    ['tests', 'checked by tests'],
    ['tests + review', 'checked by tests and a second model'],
    ['no test', 'with no test involved'],
  ]) {
    const count = groups.get(level)?.length;
    if (count)
      parts.push(count + ' ' + (parts.length ? words.replace(/^checked by /u, 'by ') : words));
  }
  return [
    parts.length ? muted(parts.join(', ') + '.') : null,
    oldCount
      ? muted(
          plural(oldCount, 'change') +
            ' landed before 1.6.0 under the earlier rule. ' +
            (oldCount === 1 ? 'It stands' : 'They stand') +
            ' in ' +
            (oldCount === 1 ? 'its' : 'their') +
            ' own group below.',
        )
      : null,
  ];
}

function totalsFoot(outcomes, columns) {
  const landed = outcomes.filter((item) => item.landedAt !== null).length;
  const total = costOf(outcomes);
  return {
    head: 'All outcomes',
    cells: [
      ...Array(columns - 3).fill(''),
      String(landed),
      total.valued === 0 ? unknown() : money(total),
    ],
  };
}

/** A figure with its label and what it is based on. */
function keyFigure(label, value, unit, ...notes) {
  return h(
    'div',
    { class: 'ui-figure' },
    h('dt', null, label),
    h(
      'dd',
      { class: 'ui-value' },
      value,
      unit ? h('span', { class: 'ui-unit' }, ` ${unit}`) : null,
    ),
    h('dd', { class: 'ui-notes' }, notes),
  );
}
/** Marks a figure that rests on fewer outcomes than a comparison needs. */
function restsOn(node, count, name) {
  if (count > 0 && count < MINIMUM)
    node
      .querySelector('.ui-value')
      .append(
        ' ',
        tag(
          `from ${name === 'change with passed checks' ? plural(count, name, 'changes with passed checks') : plural(count, name)}`,
        ),
      );
  return node;
}
const moneyFigure = (label, total, ...notes) =>
  keyFigure(
    label,
    total === null || total.valued === 0 ? 'unknown' : money(total),
    total === null || total.valued === 0 ? null : total.sure ? 'USD' : 'USD recorded',
    ...notes,
  );

/** A row that sums up others and shows them on a click. */
function foldedRows(id, { head, cells, inner }, row) {
  const rows = inner.map(row);
  const toggle = (open) => {
    if (open) OPENED.add(id);
    else OPENED.delete(id);
    button.setAttribute('aria-expanded', String(open));
    for (const line of rows) line.hidden = !open;
  };
  const button = h(
    'button',
    {
      class: 'tx-sort ui-fold',
      type: 'button',
      'data-keep': `fold-${id}`,
      onclick: () => toggle(!OPENED.has(id)),
    },
    arrow('closed'),
    head,
  );
  toggle(OPENED.has(id));
  return [row({ head: button, cells }), ...rows];
}
const headings = () => ({
  tests: 'Verified · checked by tests',
  'tests + review': 'Verified · checked by tests and a second model',
  'no test': 'Verified · no test involved',
  'earlier tests': (COST?.proofsStarted ? 'Before 1.6.0 · checks' : 'Checks') + ' passed by tests',
  'earlier tests + review':
    (COST?.proofsStarted ? 'Before 1.6.0 · checks' : 'Checks') + ' passed by tests and review',
});
const reviewHeading = (level, columns) => ({
  group: true,
  head: headings()[level] ?? 'Not verified or still open · unranked',
  cells: Array(columns - 1).fill(''),
});

/** Both the order and the bar scale belong to one review level. */
function setupGroups(rows, drawGroup) {
  return [...groupBy(rows, (row) => row.level)].map(([level, group]) => {
    const body = drawGroup(group);
    return [reviewHeading(level, body[0].cells.length + 1), ...body];
  });
}

const sumOf = (outcomes) => ({ ...summaryOf(outcomes), outcomes });
/** The rows of the setups. Two or more without a figure fold into one, if another one has it. */
function setupRows(rows, draw, few, sums) {
  const named = rows.filter(({ order }) => order === 0);
  const thin = named.filter(({ size }) => size === null);
  if (thin.length < 2 || thin.length === named.length || thin.some(unpricedUsage))
    return rows.map(draw);
  const folded = {
    head: `${thin.length} setups with ${few}`,
    cells: sums(sumOf(thin.flatMap(({ outcomes }) => outcomes))),
    inner: thin.map((row) => draw(row)),
  };
  return rows.flatMap((row, index) =>
    row === thin[0] ? [folded] : thin.includes(row) ? [] : [draw(row, index)],
  );
}

/**
 * A panel with a table that is shown whole. A column is its name and whether it holds numbers. A
 * row is its head and its cells. `group` marks a row that sums up those below it, and `inner`
 * holds the rows that a click on it shows.
 */
function tablePanel({ id, title, lead, columns, groups, foot = null, note: end = null, tools }) {
  const row = ({ head, cells, group = false }) =>
    h(
      'tr',
      { class: group ? 'ui-role' : null },
      h('th', { scope: group ? 'rowgroup' : 'row' }, head),
      cells.map((cell, index) =>
        h('td', { class: columns[index + 1][1] ? 'tx-num' : 'ui-amount' }, cell),
      ),
    );
  return h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': id },
    h('div', { class: 'tx-pad ui-head' }, h('h2', { id }, title), muted(lead)),
    tools ?? null,
    h(
      'div',
      { class: 'tx-scroll ui-whole', role: 'region', 'aria-label': title, tabindex: 0 },
      h(
        'table',
        { class: `tx-table ui-table ui-${id}` },
        h('caption', { class: 'tx-sr' }, title),
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            columns.map(([name, number]) =>
              h('th', { scope: 'col', class: number ? 'tx-num' : null }, name),
            ),
          ),
        ),
        groups.map((rows, groupIndex) =>
          h(
            'tbody',
            null,
            rows.map((item) =>
              item.inner ? foldedRows(`${id}-${groupIndex}`, item, row) : row(item),
            ),
          ),
        ),
        foot === null ? null : h('tfoot', null, row(foot)),
      ),
    ),
    end === null ? null : h('div', { class: 'tx-pad ui-end' }, muted(end)),
  );
}

/** A bar from a common baseline with its value at the tip. */
function measure(share, shown, lead = false) {
  const bar = h('span', { class: lead ? 'ui-bar ui-lead' : 'ui-bar', 'aria-hidden': true });
  bar.style.setProperty('--size', share);
  return h('div', { class: 'ui-measure' }, bar, h('span', null, shown));
}
const shareOf = (size, peak) => (peak ? Number((size * 1000n) / peak) / 1000 : 0);
const largest = (sizes) => sizes.reduce((peak, size) => (size > peak ? size : peak), 0n);

const tooFew = () => h('span', { class: 'tx-muted' }, 'too few');
const TOO_FEW = `Too few: with fewer than ${MINIMUM} known values a figure would say little.`;
/** A median or a mean of `whole` outcomes, or in words why there is none. */
function figure({ count, value }, whole, show) {
  if (whole === 0) return nothing();
  if (count === 0) return unknown();
  if (value === null) return tooFew();
  return [show(value), count === whole ? null : sub(`known for ${count}`)];
}
/** Show the sample beside each time, even when every verified outcome was timed. */
function verifiedMedian({ verifiedTime: { count, value }, verified }) {
  if (!verified) return nothing('no verified outcomes');
  return [
    count === 0 ? unknown() : value === null ? tooFew() : lasted(value),
    sub(`${count} of ${verified} timed`),
  ];
}

/** A cost for each verified outcome, or in words why there is none. */
function each(row, amount) {
  if (row.implementer === null) return unknown();
  if (row.verified < MINIMUM) return tooFew();
  return amount === null || amount.valued === 0 ? unknown() : money(amount);
}
const NO_SETUP = {
  several: 'Shared',
  unused: 'Implementer not used',
  null: 'Implementer not recorded',
};
const implementerName = ({ implementer }) =>
  isSetup(implementer) ? setup(implementer) : NO_SETUP[implementer];
