// The area "Overview" (`#/overview`, default start page) plus shared helpers for the Agents
// (`#/agents`) and Smart API Router (`#/router`) areas. Every value becomes a text node or
// attribute via `h(...)` from `parts.js`, never markup. The page never writes or sends anything.
const AG_STARTERS = [
  ['claude-code', 'Claude Code'],
  ['codex', 'Codex'],
  ['antigravity', 'Antigravity'],
  ['temrax', 'Smart API Router'],
];
const AG_STARTER_LABEL = Object.fromEntries(AG_STARTERS);

const AG_PROVIDERS = [
  [
    'anthropic',
    'Anthropic',
    'Claude Code',
    'claude',
    'claude',
    'claude',
    'TEMRAX_ANTHROPIC_API_KEY',
  ],
  ['openai', 'OpenAI', 'Codex', 'codex', 'codex', 'gpt', 'TEMRAX_OPENAI_API_KEY'],
  ['google', 'Google', 'Antigravity', 'agy', 'antigravity', 'gemini', 'TEMRAX_GOOGLE_API_KEY'],
];
const AG_PROVIDER_LABEL = Object.fromEntries(AG_PROVIDERS.map(([id, label]) => [id, label]));
const AG_PROVIDER_FAMILY = Object.fromEntries(
  AG_PROVIDERS.map(([id, , , , , family]) => [id, family]),
);
const AG_FAMILY_PROVIDER = Object.fromEntries(
  AG_PROVIDERS.map(([id, , , , , family]) => [family, id]),
);
const AG_WRITER_LIST = AG_PROVIDERS.map(([id, , client, , writer, family]) => ({
  provider: id,
  client,
  writer,
  family,
}));

const AG_SETUPS = {
  verify: 'Verify only',
  review: 'Review before merge',
  qa: 'QA plan only',
  'review-and-qa': 'Review and QA plan',
};

const AG_DELIVERY_LINES = [
  'git switch -c temrax-agents',
  'git add temrax.config.json',
  'git commit -m "Update agents configuration"',
  'git push -u origin temrax-agents',
  'gh pr create --fill',
  'temrax deliver',
];
const AG_FIRST_SETUP_LINES = [
  'git add temrax.config.json',
  'git commit -m "Set up Temrax"',
  'git push',
];

/** Review agents leave the Agents table and are displayed in Cross-model review below it. Pure. */
function agIsReviewAgent(agent, duty) {
  const words = agent.toLowerCase().split(/[-_]/u);
  if (
    duty === 'qa' ||
    duty === 'work' ||
    words.includes('qa') ||
    words.includes('image') ||
    words.includes('img') ||
    words.includes('harness')
  )
    return false;
  return words.includes('review') || duty === 'review';
}

/** Counts the visible non-review agents and places shown in the Agents table. Pure. */
function ovInEffectCounts(matrix) {
  const dutyByAgent = new Map();
  for (const entry of matrix?.agents ?? []) {
    if (!dutyByAgent.has(entry.agent)) dutyByAgent.set(entry.agent, entry.duty);
  }
  const rows = matrix?.matrix ?? [];
  const visible = rows.filter(
    (row) => !agIsReviewAgent(row.agent, dutyByAgent.get(row.agent) ?? null),
  );
  const places = new Set();
  for (const row of visible) {
    for (const starter of Object.keys(row.set)) places.add(starter);
  }
  return {
    agentCount: visible.length,
    placeCount: places.size,
    reviewCount: rows.length - visible.length,
  };
}

function agState(kind, sign, label) {
  return h('span', { class: `tx-state ${kind}` }, h('span', { 'aria-hidden': true }, sign), label);
}

function agProviderLabel(id) {
  return AG_PROVIDER_LABEL[id] ?? id;
}

function agShellQuote(value) {
  return /^[A-Za-z0-9._:/,@+-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function agKeyNameFor(agentsData, providerId) {
  const fromWorking = agentsData?.workingConfig?.credentialNames?.[providerId];
  const fromMain = agentsData?.inEffectConfig?.credentialNames?.[providerId];
  const fallback = AG_PROVIDERS.find(([id]) => id === providerId)?.[6];
  return fromWorking ?? fromMain ?? fallback ?? `TEMRAX_${providerId.toUpperCase()}_API_KEY`;
}

function agKeyStateFor(agentsData, providerId) {
  const computer = agentsData?.report?.computer;
  if (!computer) return 'not_set';
  const name = agKeyNameFor(agentsData, providerId);
  const recorded = computer.keys?.[name];
  if (recorded === 'set' || recorded === 'unknown' || recorded === 'not_set') return recorded;
  // Fall back to any key of this provider if present in `computer.keys`.
  const prefix = `TEMRAX_${providerId.toUpperCase()}_`;
  const alt = Object.entries(computer.keys ?? {}).find(([key]) => key.startsWith(prefix));
  return alt ? alt[1] : 'not_set';
}

function agKeyStatusBadge(state) {
  if (state === 'set') return agState('tx-ok', '✓', 'Connected');
  if (state === 'unknown') return agState('', '○', 'Key file present');
  return agState('tx-warn', '!', 'Not set');
}

function agActiveMatrix(report) {
  if (!report) return null;
  if (report.workingFolder.state === 'read') return report.workingFolder.matrix;
  if (report.inEffect.state === 'read') return report.inEffect.matrix;
  return null;
}

/**
 * Groups hints one box per code (preserving blocking -> warning -> info priority) so repeated
 * hints of the same code never push the page down. Pure.
 */
function agGroupHints(hints) {
  const rank = { blocking: 0, warning: 1, info: 2 };
  const sorted = [...hints].sort((a, b) => (rank[a.level] ?? 3) - (rank[b.level] ?? 3));
  const byKey = new Map();
  for (const hint of sorted) {
    const key = hint.code ? `${hint.level}:${hint.code}` : `${hint.level}:plain:${hint.cause}`;
    let group = byKey.get(key);
    if (!group) {
      group = {
        level: hint.level,
        code: hint.code,
        causes: [],
        nexts: [],
      };
      byKey.set(key, group);
    }
    if (!group.causes.includes(hint.cause)) group.causes.push(hint.cause);
    if (hint.next && !group.nexts.includes(hint.next)) group.nexts.push(hint.next);
  }
  return [...byKey.values()];
}

function agHintLink(code) {
  if (
    code === 'key_missing' ||
    code === 'subscription_not_personal' ||
    code === 'route_unsupported' ||
    code === 'budget_exceeded' ||
    code === 'time_limit_exceeded' ||
    code === 'provider_data_missing' ||
    code === 'provider_data_unreleased'
  )
    return { href: '#/router', label: 'Open Smart API Router' };
  return { href: '#/agents', label: 'Open Agents' };
}

function agDeliveryBox(isFirstSetup) {
  const lines = isFirstSetup ? AG_FIRST_SETUP_LINES : AG_DELIVERY_LINES;
  return h(
    'div',
    { class: 'ui-rm-delivery' },
    h(
      'p',
      null,
      h('strong', null, 'Not in effect yet. '),
      isFirstSetup
        ? 'The command writes temrax.config.json in your working folder. Commit and push it to main so it takes effect:'
        : 'Temrax enforces temrax.config.json from the main branch. Commit the change on a branch and deliver it:',
    ),
    h('pre', { class: 'ui-rm-git', tabindex: 0 }, code(lines.join('\n'))),
  );
}

function ovFiguresPanel() {
  const cost = DATA.cost;
  const outcomes = cost?.outcomes ?? [];
  const hasDeliveries = cost !== null && outcomes.length > 0;

  if (!hasDeliveries) {
    const journalNote =
      DATA.journal.state === 'not_set_up'
        ? 'This repository is not set up with Temrax yet.'
        : DATA.journal.state === 'unreadable'
          ? 'No delivery journal could be read yet.'
          : 'Run temrax deliver on a pull request, then refresh with temrax ui.';
    return h(
      'section',
      { class: 'tx-panel', 'aria-labelledby': 'ov-figures-title' },
      h('h2', { id: 'ov-figures-title', class: 'tx-sr' }, 'Key figures'),
      h(
        'dl',
        { class: 'ui-figures' },
        h(
          'div',
          { class: 'ui-figure ui-hero' },
          h('dt', null, 'Cost per verified outcome'),
          h('dd', { class: 'ui-value ui-ag-empty-val' }, 'No deliveries yet'),
          h('dd', { class: 'ui-notes' }, journalNote, ' ', h('a', { href: '#/cost' }, 'Cost area')),
        ),
        h(
          'div',
          { class: 'ui-figure' },
          h('dt', null, 'Delivered'),
          h('dd', { class: 'ui-value ui-ag-empty-val' }, 'None recorded'),
          h('dd', { class: 'ui-notes' }, 'Merged outcomes appear once recorded.'),
        ),
        h(
          'div',
          { class: 'ui-figure' },
          h('dt', null, 'From start to merge'),
          h('dd', { class: 'ui-value ui-ag-empty-val' }, 'No deliveries yet'),
          h(
            'dd',
            { class: 'ui-notes' },
            'Median appears after deliveries land. ',
            h('a', { href: '#/performance' }, 'Performance'),
          ),
        ),
        h(
          'div',
          { class: 'ui-figure' },
          h('dt', null, 'Reviews that asked for changes'),
          h('dd', { class: 'ui-value ui-ag-empty-val' }, 'No reviews yet'),
          h('dd', { class: 'ui-notes' }, 'Review outcomes appear once recorded.'),
        ),
      ),
    );
  }

  const figures = figuresOf(cost);
  const { verified, landed, open, allIn, verifiedTime, time, clean } = figures;
  const costText = verified === 0 ? null : money(allIn);
  const costValue =
    verified === 0 ? 'None verified' : costText === null ? 'Cost unknown' : `$${costText}`;
  const costNote =
    verified === 0
      ? `${plural(outcomes.length, 'recorded outcome')}, none verified yet.`
      : `${plural(verified, 'verified outcome')} of ${outcomes.length} recorded.`;

  const stoppedCount = landed - verified;
  const deliveredNote = [
    stoppedCount > 0 ? `${stoppedCount} landed without proof` : null,
    open > 0 ? `${open} still open` : null,
    stoppedCount === 0 && open === 0 ? `${plural(landed, 'outcome')} landed` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const median = verifiedTime.value ?? time.value;
  const medianCount = verifiedTime.value !== null ? verifiedTime.count : time.count;
  const timeValue =
    median !== null ? lasted(median) : medianCount === 0 ? 'Not recorded' : 'Too few yet';
  const timeNote =
    median !== null
      ? `median over ${plural(medianCount, 'outcome')}`
      : medianCount === 0
        ? 'No delivery durations recorded yet.'
        : `Known for ${plural(medianCount, 'outcome')} (median needs ${MINIMUM}).`;

  const reviewedCount = clean.count;
  const askedShare =
    reviewedCount > 0 && clean.value !== null ? Math.round((1 - clean.value) * 100) : null;
  const askedCount =
    reviewedCount > 0 && clean.value !== null
      ? Math.round((1 - clean.value) * reviewedCount)
      : null;
  const reviewValue = askedShare === null ? 'Not recorded' : `${askedShare} %`;
  const reviewNote =
    askedCount === null
      ? 'No reviewed outcomes recorded yet.'
      : `${askedCount} of ${plural(reviewedCount, 'reviewed outcome')}`;

  return h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'ov-figures-title' },
    h('h2', { id: 'ov-figures-title', class: 'tx-sr' }, 'Key figures'),
    h(
      'dl',
      { class: 'ui-figures' },
      h(
        'div',
        { class: 'ui-figure ui-hero' },
        h('dt', null, 'Cost per verified outcome'),
        h(
          'dd',
          { class: 'ui-value' },
          costValue,
          costText !== null ? [' ', h('span', { class: 'ui-unit' }, 'USD')] : null,
        ),
        h(
          'dd',
          { class: 'ui-notes' },
          costNote,
          ' ',
          h('a', { href: '#/cost' }, 'See cost details'),
        ),
      ),
      h(
        'div',
        { class: 'ui-figure' },
        h('dt', null, 'Delivered'),
        h('dd', { class: 'ui-value' }, verified === 0 ? 'None verified' : String(verified)),
        h('dd', { class: 'ui-notes' }, deliveredNote, ' ', h('a', { href: '#/cost' }, 'Outcomes')),
      ),
      h(
        'div',
        { class: 'ui-figure' },
        h('dt', null, 'From start to merge'),
        h('dd', { class: 'ui-value' }, timeValue),
        h(
          'dd',
          { class: 'ui-notes' },
          timeNote,
          ' ',
          h('a', { href: '#/performance' }, 'Performance'),
        ),
      ),
      h(
        'div',
        { class: 'ui-figure' },
        h('dt', null, 'Reviews that asked for changes'),
        h('dd', { class: 'ui-value' }, reviewValue),
        h(
          'dd',
          { class: 'ui-notes' },
          reviewNote,
          ' ',
          h('a', { href: '#/performance' }, 'Performance'),
        ),
      ),
    ),
  );
}

function ovConnectionsPanel(agentsData) {
  const computer = agentsData?.report?.computer;
  const rows = AG_PROVIDERS.map(([id, label, client, program]) => {
    const installed = Boolean(computer?.clients?.[program]);
    const allowed = Boolean(computer?.subscriptions?.includes(id));
    const keyState = agKeyStateFor(agentsData, id);
    return h(
      'tr',
      null,
      h('th', { scope: 'row' }, label),
      h(
        'td',
        { 'data-label': 'Client' },
        installed
          ? agState('tx-ok', '✓', `${client} found`)
          : agState('tx-muted', '–', `${client} not found`),
      ),
      h(
        'td',
        { 'data-label': 'Subscription' },
        computer?.ci
          ? agState('tx-muted', '–', 'Not allowed in CI')
          : allowed
            ? agState('tx-ok', '✓', 'Allowed here')
            : agState('tx-muted', '–', 'Not allowed yet'),
      ),
      h('td', { 'data-label': 'API key' }, agKeyStatusBadge(keyState)),
    );
  });

  return h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'ov-conn-title' },
    h(
      'div',
      { class: 'tx-pad ui-head' },
      h(
        'div',
        { class: 'ui-ag-bar' },
        h('h2', { id: 'ov-conn-title' }, 'Connections'),
        h('a', { class: 'tx-btn', href: '#/router' }, 'Set up the router'),
      ),
      muted('Clients, subscriptions and API keys on this computer.'),
    ),
    h(
      'div',
      { class: 'tx-scroll ui-whole' },
      h(
        'table',
        { class: 'tx-table ui-stacked ui-ag-stacked' },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            h('th', { scope: 'col' }, 'Vendor'),
            h('th', { scope: 'col' }, 'Client'),
            h('th', { scope: 'col' }, 'Subscription'),
            h('th', { scope: 'col' }, 'API key'),
          ),
        ),
        h('tbody', null, rows),
      ),
    ),
    h(
      'div',
      { class: 'tx-pad ui-end' },
      muted(
        'Key values are never read into this page. Whether a client is signed in is not checked.',
      ),
    ),
  );
}

function ovInEffectCard(agentsData) {
  const report = agentsData?.report;
  const inEffect = report?.inEffect;
  const working = report?.workingFolder;
  const items = [];

  if (!inEffect || inEffect.state !== 'read') {
    const label = !inEffect
      ? 'Not included'
      : inEffect.state === 'missing'
        ? 'No configuration on main'
        : inEffect.state === 'refused'
          ? `Refused (${inEffect.code})`
          : 'Not read';
    items.push(['Setup', agState('tx-warn', '!', label)]);
    if (inEffect?.cause) items.push(['Detail', inEffect.cause]);
  } else {
    const matrix = inEffect.matrix;
    const setupText = AG_SETUPS[matrix.setup] ?? matrix.setup;
    items.push([
      'Setup',
      matrix.setup === 'verify'
        ? agState('tx-muted', '–', setupText)
        : agState('tx-ok', '✓', setupText),
    ]);

    const scope = agentsData.inEffectConfig?.scope;
    const reviewText =
      matrix.setup === 'verify' || matrix.setup === 'qa'
        ? 'off'
        : scope === 'repository' || scope === null
          ? 'every change'
          : `${plural(scope.length, 'path')}`;
    items.push(['Reviews', reviewText]);

    const { agentCount, placeCount, reviewCount } = ovInEffectCounts(matrix);
    items.push([
      'Agents',
      h(
        'a',
        { href: '#/agents' },
        agentCount > 0
          ? `${plural(agentCount, 'agent')} in ${plural(placeCount, 'place')}`
          : reviewCount > 0
            ? plural(reviewCount, 'review agent')
            : 'None configured yet',
      ),
    ]);

    const route = agentsData.inEffectConfig?.route ?? 'subscription-only';
    items.push(['Paid by', route === 'api-first' ? 'API key first' : 'your subscriptions']);
  }

  if (working) {
    if (working.state === 'missing') {
      items.push(['Working folder', agState('tx-warn', '!', 'No temrax.config.json')]);
    } else if (working.state === 'refused') {
      items.push(['Working folder', agState('tx-error', '×', `Refused (${working.code})`)]);
    } else if (working.differs === false) {
      items.push(['Working folder', agState('tx-ok', '✓', 'same as main')]);
    } else if (working.differs === true) {
      items.push([
        'Working folder',
        h(
          'span',
          { class: 'tx-row' },
          agState(
            'tx-warn',
            '!',
            working.agentsDiffer ? 'agents differ from main' : 'differs from main',
          ),
          h('a', { href: '#/agents' }, 'Compare'),
        ),
      ]);
    } else {
      items.push(['Working folder', agState('tx-ok', '✓', 'read')]);
    }
  }

  const branchLabel = inEffect?.branch ? `In effect on ${inEffect.branch}` : 'In effect on main';
  return h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'ov-main-title' },
    h('div', { class: 'tx-pad ui-head' }, h('h2', { id: 'ov-main-title' }, branchLabel)),
    h(
      'div',
      { class: 'tx-pad' },
      h(
        'dl',
        { class: 'ui-ag-kv' },
        items.flatMap(([term, value]) => [h('dt', null, term), h('dd', null, value)]),
      ),
    ),
  );
}

function ovNeedsYouCard(agentsData) {
  const report = agentsData?.report;
  const rawHints = [];
  if (report) {
    if (report.inEffect.state === 'refused') {
      rawHints.push({
        level: 'blocking',
        code: report.inEffect.code,
        cause: `Main branch configuration refused: ${report.inEffect.cause}`,
        next: report.inEffect.next,
      });
    } else if (report.inEffect.state === 'read') {
      rawHints.push(...report.inEffect.matrix.hints);
    }
    if (report.workingFolder.state === 'refused') {
      rawHints.push({
        level: 'blocking',
        code: report.workingFolder.code,
        cause: `Working folder configuration refused: ${report.workingFolder.cause}`,
        next: report.workingFolder.next,
      });
    } else if (report.workingFolder.state === 'read' && report.workingFolder.differs !== false) {
      for (const hint of report.workingFolder.matrix.hints) {
        if (!rawHints.some((seen) => seen.code === hint.code && seen.cause === hint.cause))
          rawHints.push(hint);
      }
    }
  }

  const grouped = agGroupHints(rawHints);
  const body =
    grouped.length === 0
      ? h('div', { class: 'tx-pad' }, agState('tx-ok', '✓', 'Nothing needs you right now.'))
      : h(
          'div',
          { class: 'tx-pad ui-rm-hints' },
          grouped.map((group) => {
            const cls =
              group.level === 'blocking'
                ? 'tx-note tx-error'
                : group.level === 'warning'
                  ? 'tx-note tx-warn'
                  : 'tx-note ui-rm-info';
            const badge =
              group.level === 'blocking' ? 'STOPS' : group.level === 'warning' ? 'CHECK' : 'NOTE';
            const link = agHintLink(group.code);
            return h(
              'div',
              { class: cls },
              h('strong', null, badge, group.code ? [' · ', code(group.code)] : null),
              group.causes.map((cause) => h('p', null, cause)),
              group.nexts.map((next) => h('p', { class: 'tx-muted' }, next)),
              h('p', null, h('a', { href: link.href }, link.label)),
            );
          }),
        );

  return h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'ov-needs-title' },
    h('div', { class: 'tx-pad ui-head' }, h('h2', { id: 'ov-needs-title' }, 'Needs you')),
    body,
  );
}

function drawOverview() {
  const head = h(
    'div',
    { class: 'tx-intro' },
    h('h1', { id: 'title', tabindex: -1 }, 'Overview'),
    standing(),
    muted('What is connected on this computer, what is in effect and what needs you.'),
  );
  const agentsData = DATA.agents ?? null;
  return [
    head,
    ovFiguresPanel(),
    ovConnectionsPanel(agentsData),
    h('div', { class: 'ui-ag-two' }, ovInEffectCard(agentsData), ovNeedsYouCard(agentsData)),
  ];
}

if (typeof addArea === 'function') {
  addArea({
    id: 'overview',
    title: 'Overview',
    draw: drawOverview,
  });
}
