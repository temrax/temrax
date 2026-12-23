// The area "Smart API Router" (`#/router`): API key names and status (with `temrax keys set`),
// payment route, job limits, and what each vendor may receive, generating one copyable
// `temrax agents set` command for any change. No input field for an API key exists anywhere here.
const RT_STATE = {
  keyFor: null,
  draft: null,
};

function rtBaseline(agentsData) {
  const report = agentsData?.report;
  const active = agActiveMatrix(report);
  const route =
    agentsData?.workingConfig?.route ?? agentsData?.inEffectConfig?.route ?? 'subscription-only';
  const limits = active?.limits ?? {
    maxBudgetUsd: 10,
    budgetPolicy: 'stop',
    timeoutMs: 1_800_000,
  };
  const shares = {};
  for (const [id] of AG_PROVIDERS) {
    shares[id] = { operations: [], sides: [], attachments: false };
  }
  for (const share of active?.shares ?? []) {
    shares[share.provider] = {
      operations: [...share.operations],
      sides: [...share.sides],
      attachments: Boolean(share.attachments),
    };
  }
  return {
    pay: route === 'api-first' ? 'api' : 'subscription',
    budget: limits.maxBudgetUsd,
    atBudget: limits.budgetPolicy ?? 'stop',
    timeoutMinutes: Math.max(1, Math.round(limits.timeoutMs / 60_000)),
    shares,
  };
}

function rtCurrent(agentsData) {
  const base = rtBaseline(agentsData);
  if (!RT_STATE.draft) return base;
  return {
    pay: RT_STATE.draft.pay ?? base.pay,
    budget: RT_STATE.draft.budget ?? base.budget,
    atBudget: RT_STATE.draft.atBudget ?? base.atBudget,
    timeoutMinutes: RT_STATE.draft.timeoutMinutes ?? base.timeoutMinutes,
    shares: { ...base.shares, ...RT_STATE.draft.shares },
  };
}

function rtShareEquals(a, b) {
  const norm = (x) =>
    JSON.stringify({
      operations: [...(x?.operations ?? [])].sort(),
      sides: [...(x?.sides ?? [])].sort(),
      attachments: Boolean(x?.attachments),
    });
  return norm(a) === norm(b);
}

/** Pure diff between current router config and staged draft edits. */
function rtChanges(base, draft) {
  const changes = [];
  if (draft.pay !== base.pay) {
    changes.push({
      key: 'pay',
      summary: `Payment: ${draft.pay === 'api' ? 'API key first' : 'Subscription only'}`,
      flag: ['--pay', draft.pay],
    });
  }
  if (draft.budget !== base.budget) {
    changes.push({
      key: 'budget',
      summary: `Budget per job: $${draft.budget.toFixed(2)} over an API key`,
      flag: ['--budget', String(draft.budget)],
    });
  }
  if (draft.atBudget !== base.atBudget) {
    changes.push({
      key: 'atBudget',
      summary: `At the budget: ${draft.atBudget}`,
      flag: ['--at-budget', draft.atBudget],
    });
  }
  if (draft.timeoutMinutes !== base.timeoutMinutes) {
    changes.push({
      key: 'timeoutMinutes',
      summary: `Time limit: ${plural(draft.timeoutMinutes, 'minute')}`,
      flag: ['--timeout', String(draft.timeoutMinutes)],
    });
  }
  for (const provider of Object.keys(draft.shares)) {
    const before = base.shares[provider] ?? { operations: [], sides: [], attachments: false };
    const after = draft.shares[provider];
    if (rtShareEquals(before, after)) continue;
    if (after.operations.length === 0) {
      changes.push({
        key: `share:${provider}`,
        provider,
        summary: `${agProviderLabel(provider)} receives nothing`,
        flag: ['--share', `${provider}:none`],
      });
    } else {
      const ops = after.operations.join(',');
      const sides = after.sides.join(',');
      const att = after.attachments ? 'attachments' : 'no-attachments';
      changes.push({
        key: `share:${provider}`,
        provider,
        summary: `${agProviderLabel(provider)} receives ${after.operations.join(', ')} (${after.sides.join(' and ')}${after.attachments ? ', with attachments' : ''})`,
        flag: ['--share', `${provider}:${ops}:${sides}:${att}`],
      });
    }
  }
  return changes;
}

/** Pure command builder for Smart API Router changes. */
function rtBuildCommand(changes, fingerprint) {
  if (changes.length === 0) return null;
  const parts = ['temrax', 'agents', 'set'];
  for (const change of changes) {
    for (const token of change.flag) parts.push(agShellQuote(token));
  }
  if (fingerprint) parts.push('--expect', agShellQuote(fingerprint));
  return parts.join(' ');
}

function rtSetField(agentsData, key, value) {
  const base = rtBaseline(agentsData);
  const current = rtCurrent(agentsData);
  const next = {
    ...current,
    shares: { ...current.shares },
  };
  if (key.startsWith('share:')) {
    const provider = key.slice('share:'.length);
    next.shares[provider] = value;
  } else {
    next[key] = value;
  }
  RT_STATE.draft = rtChanges(base, next).length === 0 ? null : next;
  show();
}

function rtUndoField(agentsData, key) {
  const base = rtBaseline(agentsData);
  if (key.startsWith('share:')) {
    const provider = key.slice('share:'.length);
    rtSetField(
      agentsData,
      key,
      base.shares[provider] ?? { operations: [], sides: [], attachments: false },
    );
    return;
  }
  rtSetField(agentsData, key, base[key]);
}

function rtUsedBy(matrix, providerId) {
  const names = [
    ...new Set(
      (matrix?.agents ?? [])
        .filter((entry) => entry.provider === providerId)
        .map((entry) => entry.agent),
    ),
  ];
  return names.length === 0 ? '–' : names.join(', ');
}

function rtKeysPanel(agentsData) {
  const matrix = agActiveMatrix(agentsData?.report);
  const rows = AG_PROVIDERS.map(([id, label]) => {
    const keyName = agKeyNameFor(agentsData, id);
    const keyState = agKeyStateFor(agentsData, id);
    const isSet = keyState === 'set' || keyState === 'unknown';
    const open = RT_STATE.keyFor === id;
    return h(
      'tr',
      null,
      h('th', { scope: 'row' }, label),
      h('td', { 'data-label': 'Name' }, code(keyName)),
      h('td', { 'data-label': 'Status' }, agKeyStatusBadge(keyState)),
      h('td', { 'data-label': 'Used by' }, rtUsedBy(matrix, id)),
      h(
        'td',
        { 'data-label': 'Action' },
        h(
          'button',
          {
            class: `tx-btn${isSet ? '' : ' tx-primary'}`,
            type: 'button',
            'aria-expanded': String(open),
            onclick: () => {
              RT_STATE.keyFor = open ? null : id;
              show();
            },
          },
          isSet ? 'Replace' : 'Connect',
        ),
      ),
    );
  });

  const drawer = RT_STATE.keyFor
    ? h(
        'div',
        { class: 'tx-pad ui-end ui-ag-drawer' },
        h(
          'p',
          null,
          h('strong', null, `Connect ${agProviderLabel(RT_STATE.keyFor)}. `),
          'Run this in your terminal. It asks for the key hidden and tries it once:',
        ),
        command(`temrax keys set ${RT_STATE.keyFor}`),
      )
    : null;

  return h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'rt-keys-title' },
    h(
      'div',
      { class: 'tx-pad ui-head' },
      h('h2', { id: 'rt-keys-title' }, 'API keys'),
      muted(
        'One key for each vendor. You type it in your terminal, hidden; it is stored in your home folder, readable only by you, and never enters this page, the project or an agent.',
      ),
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
            h('th', { scope: 'col' }, 'Name'),
            h('th', { scope: 'col' }, 'Status'),
            h('th', { scope: 'col' }, 'Used by'),
            h('th', { scope: 'col' }, h('span', { class: 'tx-sr' }, 'Action')),
          ),
        ),
        h('tbody', null, rows),
      ),
    ),
    drawer,
  );
}

function rtPaymentAndLimits(agentsData, current, editable) {
  const payChoices = [
    [
      'subscription',
      'Subscription only',
      'Jobs run in the clients you are signed in to. No API cost.',
    ],
    [
      'api',
      'API key first',
      'The subscription takes over only when the credit is used up or the vendor is unavailable.',
    ],
  ];

  const payCard = h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'rt-pay-title' },
    h('div', { class: 'tx-pad ui-head' }, h('h2', { id: 'rt-pay-title' }, 'How a job is paid')),
    h(
      'div',
      { class: 'tx-pad ui-ag-choices' },
      payChoices.map(([value, title, desc]) =>
        h(
          'label',
          { class: 'ui-ag-choice' },
          h('input', {
            type: 'radio',
            name: 'rt-pay',
            value,
            checked: current.pay === value,
            disabled: !editable,
            onchange: () => rtSetField(agentsData, 'pay', value),
          }),
          h('span', null, h('strong', null, title), sub(desc)),
        ),
      ),
    ),
  );

  const budgetInput = h('input', {
    class: 'tx-input ui-ag-num',
    type: 'number',
    min: '0',
    step: '0.5',
    'aria-label': 'Budget per job in USD',
    value: String(current.budget),
    disabled: !editable,
    onchange: (event) => {
      const parsed = Number(event.target.value);
      if (Number.isFinite(parsed) && parsed >= 0) rtSetField(agentsData, 'budget', parsed);
    },
  });

  const policySelect = h(
    'select',
    {
      class: 'tx-input ui-ag-select',
      'aria-label': 'Action when budget is reached',
      disabled: !editable,
      onchange: (event) => rtSetField(agentsData, 'atBudget', event.target.value),
    },
    ['stop', 'warn'].map((opt) =>
      h('option', { value: opt, selected: current.atBudget === opt }, opt),
    ),
  );

  const timeoutInput = h('input', {
    class: 'tx-input ui-ag-num',
    type: 'number',
    min: '1',
    max: '35791',
    step: '1',
    'aria-label': 'Time limit in minutes',
    value: String(current.timeoutMinutes),
    disabled: !editable,
    onchange: (event) => {
      const parsed = Math.round(Number(event.target.value));
      if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 35791)
        rtSetField(agentsData, 'timeoutMinutes', parsed);
    },
  });

  const limitsCard = h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'rt-limits-title' },
    h(
      'div',
      { class: 'tx-pad ui-head' },
      h('h2', { id: 'rt-limits-title' }, 'Limits for each job'),
    ),
    h(
      'div',
      { class: 'tx-pad' },
      h(
        'dl',
        { class: 'ui-ag-kv ui-ag-kv-form' },
        h('dt', null, 'Budget'),
        h(
          'dd',
          { class: 'tx-row' },
          editable
            ? [budgetInput, h('span', { class: 'tx-muted' }, 'USD over an API key')]
            : `$${current.budget.toFixed(2)} over an API key`,
        ),
        h('dt', null, 'At the budget'),
        h('dd', null, editable ? policySelect : current.atBudget),
        h('dt', null, 'Time'),
        h(
          'dd',
          { class: 'tx-row' },
          editable
            ? [timeoutInput, h('span', { class: 'tx-muted' }, 'minutes')]
            : plural(current.timeoutMinutes, 'minute'),
        ),
      ),
    ),
  );

  return h('div', { class: 'ui-ag-two' }, payCard, limitsCard);
}

const RT_OP_PRESETS = [
  ['none', 'nothing yet', []],
  ['review', 'reviews', ['review']],
  ['qa', 'QA plans', ['qa']],
  ['review,qa', 'reviews, QA plans', ['review', 'qa']],
];

function rtOpKey(ops) {
  const hasReview = ops.includes('review');
  const hasQa = ops.includes('qa');
  if (!hasReview && !hasQa && ops.length === 0) return 'none';
  if (hasReview && hasQa && ops.length === 2) return 'review,qa';
  if (hasReview && ops.length === 1) return 'review';
  if (hasQa && ops.length === 1) return 'qa';
  return ops.join(',');
}

function rtFormatOps(ops) {
  if (ops.length === 0) return 'nothing yet';
  return ops
    .map((op) => ({ review: 'reviews', qa: 'QA plans', role: 'roles', work: 'work' })[op] ?? op)
    .join(', ');
}

function rtSharesPanel(agentsData, current, editable) {
  const providers = [
    ...AG_PROVIDERS.map(([id]) => id),
    ...Object.keys(current.shares).filter((id) => !AG_PROVIDERS.some(([known]) => known === id)),
  ];

  const rows = providers.map((provider) => {
    const share = current.shares[provider] ?? { operations: [], sides: [], attachments: false };
    const enabled = share.operations.length > 0;
    const opKey = rtOpKey(share.operations);
    const hasCustomOps = !RT_OP_PRESETS.some(([k]) => k === opKey);
    const sidesKey = share.sides.includes('candidate') ? 'base,candidate' : 'base';

    const forCell = editable
      ? h(
          'select',
          {
            class: 'tx-input ui-ag-select',
            'aria-label': `Operations released to ${agProviderLabel(provider)}`,
            onchange: (event) => {
              const selected = event.target.value;
              if (selected === 'none') {
                rtSetField(agentsData, `share:${provider}`, {
                  operations: [],
                  sides: [],
                  attachments: false,
                });
                return;
              }
              const nextOps = selected.split(',').filter(Boolean);
              const defaultSides = nextOps.every((op) => op === 'qa')
                ? ['base']
                : share.sides.length > 0
                  ? share.sides
                  : ['base', 'candidate'];
              rtSetField(agentsData, `share:${provider}`, {
                operations: nextOps,
                sides: defaultSides,
                attachments: share.attachments,
              });
            },
          },
          [
            ...RT_OP_PRESETS.map(([value, label]) =>
              h('option', { value, selected: opKey === value }, label),
            ),
            ...(hasCustomOps
              ? [h('option', { value: opKey, selected: true }, rtFormatOps(share.operations))]
              : []),
          ],
        )
      : enabled
        ? rtFormatOps(share.operations)
        : h('span', { class: 'tx-muted' }, 'nothing yet');

    const filesCell = !enabled
      ? h('span', { class: 'tx-muted' }, '–')
      : editable
        ? h(
            'select',
            {
              class: 'tx-input ui-ag-select',
              'aria-label': `Files released to ${agProviderLabel(provider)}`,
              onchange: (event) => {
                rtSetField(agentsData, `share:${provider}`, {
                  ...share,
                  sides: event.target.value.split(','),
                });
              },
            },
            [
              h('option', { value: 'base', selected: sidesKey === 'base' }, 'base'),
              h(
                'option',
                { value: 'base,candidate', selected: sidesKey === 'base,candidate' },
                'base and candidate',
              ),
            ],
          )
        : share.sides.join(' and ');

    const attachCell = !enabled
      ? h('span', { class: 'tx-muted' }, '–')
      : editable
        ? h(
            'select',
            {
              class: 'tx-input ui-ag-select',
              'aria-label': `Attachments released to ${agProviderLabel(provider)}`,
              onchange: (event) => {
                rtSetField(agentsData, `share:${provider}`, {
                  ...share,
                  attachments: event.target.value === 'yes',
                });
              },
            },
            [
              h('option', { value: 'no', selected: !share.attachments }, 'no'),
              h('option', { value: 'yes', selected: share.attachments }, 'yes'),
            ],
          )
        : share.attachments
          ? 'yes'
          : 'no';

    return h(
      'tr',
      null,
      h('th', { scope: 'row' }, agProviderLabel(provider)),
      h('td', { 'data-label': 'For' }, forCell),
      h('td', { 'data-label': 'Files' }, filesCell),
      h('td', { 'data-label': 'Attachments' }, attachCell),
    );
  });

  return h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'rt-shares-title' },
    h(
      'div',
      { class: 'tx-pad ui-head' },
      h('h2', { id: 'rt-shares-title' }, 'What each vendor may receive'),
      muted('A job sends nothing that is not released here.'),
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
            h('th', { scope: 'col' }, 'For'),
            h('th', { scope: 'col' }, 'Files'),
            h('th', { scope: 'col' }, 'Attachments'),
          ),
        ),
        h('tbody', null, rows),
      ),
    ),
  );
}

function rtPendingPanel(agentsData, base, current, changes) {
  if (changes.length === 0) return null;
  const working = agentsData?.report?.workingFolder;
  const fingerprint = working?.state === 'read' ? working.fingerprint : null;
  const isFirstSetup = agentsData?.report?.inEffect?.state === 'missing';
  const cmd = rtBuildCommand(changes, fingerprint);

  const notices = [];
  if (current.pay === 'api' && current.budget === 0 && current.atBudget === 'stop') {
    notices.push(
      'Budget is $0.00 with "stop": jobs over an API key will not start until the budget is above zero.',
    );
  }
  for (const change of changes) {
    if (!change.provider) continue;
    const before = base.shares[change.provider] ?? {
      operations: [],
      sides: [],
      attachments: false,
    };
    const after = current.shares[change.provider];
    const widened =
      after.operations.some((op) => !before.operations.includes(op)) ||
      after.sides.some((side) => !before.sides.includes(side)) ||
      (after.attachments && !before.attachments);
    if (widened) {
      notices.push(
        `${agProviderLabel(change.provider)} will newly receive ${rtFormatOps(after.operations)} (${after.sides.join(' and ')}${after.attachments ? ', with attachments' : ''}).`,
      );
    }
  }

  return h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'rt-pending-title' },
    h(
      'div',
      { class: 'tx-pad ui-rm-pending' },
      h(
        'div',
        { class: 'ui-rm-editor-head' },
        h(
          'h3',
          { id: 'rt-pending-title' },
          `Changes to copy (${plural(changes.length, 'router change')})`,
        ),
        h(
          'button',
          {
            class: 'tx-btn ui-rm-icon-btn',
            type: 'button',
            onclick: () => {
              RT_STATE.draft = null;
              show();
            },
          },
          'Discard all',
        ),
      ),
      h(
        'ul',
        { class: 'ui-rm-pending-list' },
        changes.map((change) =>
          h(
            'li',
            { class: 'ui-rm-pending-item' },
            h('span', null, change.summary),
            h(
              'button',
              {
                class: 'tx-btn ui-rm-icon-btn',
                type: 'button',
                onclick: () => rtUndoField(agentsData, change.key),
              },
              'Undo',
            ),
          ),
        ),
      ),
      notices.length > 0
        ? h(
            'div',
            { class: 'ui-rm-notices' },
            notices.map((text) =>
              h(
                'div',
                { class: 'tx-note tx-warn' },
                h('strong', null, 'Check before copying'),
                h('p', null, text),
              ),
            ),
          )
        : null,
      h(
        'div',
        { class: 'ui-rm-setup-cmd' },
        h(
          'p',
          null,
          'Run this command in your project folder to write ',
          code('temrax.config.json'),
          ':',
        ),
        command(cmd),
      ),
      agDeliveryBox(isFirstSetup),
    ),
  );
}

function drawRouter() {
  const head = h(
    'div',
    { class: 'tx-intro' },
    h('h1', { id: 'title', tabindex: -1 }, 'Smart API Router'),
    standing(),
    muted(
      'It sends every job that Temrax starts to a vendor: over your subscription or an API key, within your limits, and to a replacement when a vendor is unavailable.',
    ),
  );
  const agentsData = DATA.agents ?? null;
  const editable = agentsData?.report?.workingFolder?.state === 'read';
  const base = rtBaseline(agentsData);
  const current = rtCurrent(agentsData);
  const changes = rtChanges(base, current);

  return [
    head,
    rtKeysPanel(agentsData),
    rtPaymentAndLimits(agentsData, current, editable),
    rtSharesPanel(agentsData, current, editable),
    rtPendingPanel(agentsData, base, current, changes),
  ];
}

if (typeof addArea === 'function') {
  addArea({
    id: 'router',
    title: 'Smart API Router',
    draw: drawRouter,
  });
}
