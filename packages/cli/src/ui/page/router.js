// The area "Smart API Router" (`#/router`): API key names and status (`temrax keys`), payment
// route, job limits, what each vendor may receive, and delivery/collection settings
// (`operation.merge`, `observation.collectAfterDelivery`, and the 1.6.0 criteria rule),
// generating one copyable `temrax agents set` command for any change. No input field for an API
// key exists anywhere here.
const RT_DEFAULT_BUDGET = 10;

const RT_STATE = {
  keyFor: null,
  keyFeedback: null,
  draft: null,
  draftFingerprint: null,
};

function rtFormatDuration(ms) {
  if (ms > 0 && ms % 60_000 === 0) return plural(ms / 60_000, 'minute');
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000} s`;
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(3).replace(/0+$/u, '')} s`;
}

function rtBaseline(agentsData) {
  const report = agentsData?.report;
  const active = agActiveMatrix(report);
  const cfg = agentsData?.workingConfig ?? agentsData?.inEffectConfig ?? null;
  const route = cfg?.route ?? 'subscription-only';
  const mode = cfg?.operationMode ?? cfg?.mode ?? 'single-user';
  const merge = cfg?.merge ?? 'default';
  const collectAfterDelivery = cfg?.collectAfterDelivery ?? true;
  const limits = active?.limits ?? {
    maxBudgetUsd: 0,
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
  const timeoutMs = limits.timeoutMs;
  const timeoutMinutes = timeoutMs % 60_000 === 0 ? Math.max(1, timeoutMs / 60_000) : null;
  const explicitZeroBudget = limits.maxBudgetUsd === 0 && Boolean(cfg?.budgetInFile);
  return {
    pay: route === 'api-first' ? 'api' : 'subscription',
    budget: limits.maxBudgetUsd,
    explicitZeroBudget,
    atBudget: limits.budgetPolicy ?? 'stop',
    timeoutMs,
    timeoutMinutes,
    shares,
    mode,
    merge,
    collectAfterDelivery,
  };
}

// An empty input follows the file. Only a switch to API with no saved
// budget suggests 10. A typed zero is an amount, just like a saved zero.
function rtBudget(base, typed, pay) {
  const saved = base.budget > 0 || base.explicitZeroBudget ? base.budget : null;
  const amount = typed ?? saved ?? (pay === 'api' && base.pay !== 'api' ? RT_DEFAULT_BUDGET : null);
  return { budget: amount ?? 0, explicitZeroBudget: amount === 0 };
}

function rtCurrent(agentsData, draft = RT_STATE.draft) {
  const base = rtBaseline(agentsData);
  if (!draft) return base;
  const pay = draft.pay ?? base.pay;
  const timeoutMinutes =
    draft.timeoutMinutes !== undefined ? draft.timeoutMinutes : base.timeoutMinutes;
  const timeoutMs =
    draft.timeoutMinutes !== undefined
      ? draft.timeoutMinutes === null
        ? base.timeoutMs
        : draft.timeoutMinutes * 60_000
      : base.timeoutMs;
  return {
    ...base,
    ...draft,
    pay,
    ...rtBudget(base, draft.typedBudget, pay),
    timeoutMs,
    timeoutMinutes,
    shares: { ...base.shares, ...draft.shares },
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

// --budget accepts decimal notation. Keep sub-cent amounts in both the
// command and the preview, even when String would use an exponent.
function rtBudgetValue(amount, minimumFractionDigits = 0) {
  const decimal = amount.toLocaleString('en-US', {
    useGrouping: false,
    maximumSignificantDigits: 17,
  });
  if (!minimumFractionDigits) return decimal;
  const [whole, fraction = ''] = decimal.split('.');
  return whole + '.' + fraction.padEnd(minimumFractionDigits, '0');
}

/** Pure diff between current router/delivery config and staged draft edits. */
function rtChanges(base, draft) {
  const changes = [];
  if (draft.pay !== base.pay) {
    changes.push({
      key: 'pay',
      summary: `Payment: ${draft.pay === 'api' ? 'API key first' : 'Subscription only'}`,
      flag: ['--pay', draft.pay],
    });
  }
  if (draft.budget !== base.budget || draft.explicitZeroBudget !== base.explicitZeroBudget) {
    changes.push({
      key: 'budget',
      summary:
        draft.budget > 0 || draft.explicitZeroBudget
          ? `Budget per job: ${rtBudgetValue(draft.budget, 2)} USD over an API key`
          : 'Budget per job: no budget set',
      flag: ['--budget', rtBudgetValue(draft.budget)],
    });
  }
  if (draft.atBudget !== base.atBudget) {
    changes.push({
      key: 'atBudget',
      summary: `At the budget: ${draft.atBudget}`,
      flag: ['--at-budget', draft.atBudget],
    });
  }
  if (draft.timeoutMinutes !== null && draft.timeoutMinutes !== base.timeoutMinutes) {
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
      const sidesLabel =
        after.sides.length === 1 && after.sides[0] === 'candidate'
          ? 'candidate only'
          : after.sides.join(' and ');
      const att = after.attachments ? 'attachments' : 'no-attachments';
      changes.push({
        key: `share:${provider}`,
        provider,
        summary: `${agProviderLabel(provider)} receives ${rtFormatOps(after.operations)} (${sidesLabel}${after.attachments ? ', with attachments' : ', without attachments'})`,
        flag: ['--share', `${provider}:${ops}:${sides}:${att}`],
      });
    }
  }
  if (base.mode !== 'team' && draft.merge !== base.merge) {
    changes.push({
      key: 'merge',
      summary: `Who presses merge: ${draft.merge === 'owner' ? 'You press merge (operation.merge = owner)' : 'Temrax merges (default)'}`,
      flag: ['--merge', draft.merge],
    });
  }
  if (draft.collectAfterDelivery !== base.collectAfterDelivery) {
    changes.push({
      key: 'collectAfterDelivery',
      summary: `Collect after delivery: ${draft.collectAfterDelivery ? 'on' : 'off'}`,
      flag: ['--collect-after-delivery', draft.collectAfterDelivery ? 'on' : 'off'],
    });
  }
  return changes;
}

/** Pure command builder for Smart API Router and delivery changes. */
function rtBuildCommand(changes, fingerprint) {
  return rtSetAction(changes, null, fingerprint).commandText;
}

/** Paired CLI command and structured live-service payload built from the exact same router changes. */
function rtSetAction(changes, current, fingerprint) {
  if (changes.length === 0) return { commandText: null, savePayload: null };
  const parts = ['temrax', 'agents', 'set'];
  const payload = { kind: 'set', expect: fingerprint };
  const shares = [];
  for (const change of changes) {
    for (const token of change.flag) parts.push(agShellQuote(token));
    if (!current) continue;
    if (change.key === 'pay') payload.pay = current.pay;
    else if (change.key === 'budget') payload.budget = current.budget;
    else if (change.key === 'atBudget') payload.atBudget = current.atBudget;
    else if (change.key === 'timeoutMinutes') payload.timeoutMinutes = current.timeoutMinutes;
    else if (change.key === 'merge') payload.merge = current.merge;
    else if (change.key === 'collectAfterDelivery')
      payload.collectAfterDelivery = current.collectAfterDelivery;
    else if (change.provider) {
      const after = current.shares[change.provider];
      shares.push(
        after.operations.length === 0
          ? { provider: change.provider, remove: true }
          : {
              provider: change.provider,
              operations: [...after.operations],
              sides: [...after.sides],
              attachments: Boolean(after.attachments),
            },
      );
    }
  }
  if (shares.length > 0) payload.shares = shares;
  if (fingerprint) parts.push('--expect', agShellQuote(fingerprint));
  return { commandText: parts.join(' '), savePayload: fingerprint && current ? payload : null };
}

function rtSetField(agentsData, key, value, preferredKeep = null, fallbackKeep = null) {
  if (typeof agClearEffectiveBanner === 'function') agClearEffectiveBanner();
  const base = rtBaseline(agentsData);
  const prev = RT_STATE.draft ?? {};
  const nextDraft = {
    ...prev,
    shares: { ...(prev.shares ?? {}) },
  };
  const setOrClear = (field, nextValue) => {
    if (base[field] === nextValue) delete nextDraft[field];
    else nextDraft[field] = nextValue;
  };
  if (key.startsWith('share:')) {
    const provider = key.slice('share:'.length);
    const baseShare = base.shares[provider] ?? { operations: [], sides: [], attachments: false };
    if (rtShareEquals(baseShare, value)) delete nextDraft.shares[provider];
    else nextDraft.shares[provider] = value;
  } else if (key === 'pay') {
    setOrClear('pay', value);
    if (value === 'subscription') delete nextDraft.typedBudget;
  } else if (key === 'budget') {
    if (value === null) delete nextDraft.typedBudget;
    else nextDraft.typedBudget = value;
  } else {
    setOrClear(key, value);
  }
  if (Object.keys(nextDraft.shares).length === 0) delete nextDraft.shares;
  const hasChanges = rtChanges(base, rtCurrent(agentsData, nextDraft)).length > 0;
  if (!hasChanges) {
    RT_STATE.draft = null;
    RT_STATE.draftFingerprint = null;
  } else {
    if (RT_STATE.draft === null) {
      const working = agentsData?.report?.workingFolder;
      RT_STATE.draftFingerprint = working?.state === 'read' ? working.fingerprint : null;
    }
    RT_STATE.draft = nextDraft;
  }
  agRedraw(preferredKeep, fallbackKeep);
}

function rtUndoField(agentsData, key, nextKeep = null) {
  const base = rtBaseline(agentsData);
  if (key.startsWith('share:')) {
    const provider = key.slice('share:'.length);
    rtSetField(
      agentsData,
      key,
      base.shares[provider] ?? { operations: [], sides: [], attachments: false },
      nextKeep,
      `rt-pay:${base.pay}`,
    );
    return;
  }
  const value = key === 'budget' ? null : base[key];
  rtSetField(agentsData, key, value, nextKeep, `rt-pay:${base.pay}`);
}

function rtUsedBy(agentsData, matrix, providerId) {
  const keyName = agKeyNameFor(agentsData, providerId);
  const fromKeys = agentsData?.keyUsers?.[keyName];
  if (Array.isArray(fromKeys)) return fromKeys.length === 0 ? '–' : fromKeys.join(', ');
  const names = [
    ...new Set(
      (matrix?.agents ?? [])
        .filter((entry) => entry.access?.keyName === keyName)
        .map((entry) => entry.agent),
    ),
  ];
  return names.length === 0 ? '–' : names.join(', ');
}

function rtKeysPanel(agentsData) {
  const matrix = agActiveMatrix(agentsData?.report);
  const live = agLiveConnection();
  const verifiedSet = new Set(agentsData?.verifiedKeys ?? []);
  const rows = AG_PROVIDERS.map(([id, label]) => {
    const keyName = agKeyNameFor(agentsData, id);
    const keyState = agKeyStateFor(agentsData, id);
    const keySource = agKeySourceFor(agentsData, id);
    const keyNeeded = agKeyNeeded(agentsData, id);
    const isSet =
      keySource === 'environment' || keySource === 'key_file' || keySource === 'key_file_present';
    const open = RT_STATE.keyFor === id;
    return h(
      'tr',
      null,
      h('th', { scope: 'row' }, label),
      h('td', { 'data-label': 'Name' }, code(keyName)),
      h(
        'td',
        { 'data-label': 'Status' },
        agKeyStatusBadge(keyState, keySource, keyNeeded, verifiedSet.has(keyName)),
      ),
      h('td', { 'data-label': 'Used by' }, rtUsedBy(agentsData, matrix, id)),
      h(
        'td',
        { 'data-label': 'Action' },
        h(
          'button',
          {
            class: `tx-btn${!isSet && keyNeeded ? ' tx-primary' : ''}`,
            type: 'button',
            'aria-expanded': String(open),
            'data-keep': `rt-key:${id}`,
            onclick: () => {
              RT_STATE.keyFor = open ? null : id;
              RT_STATE.keyFeedback = null;
              agRedraw(`rt-key:${id}`);
            },
          },
          isSet ? 'Replace' : 'Connect',
        ),
      ),
    );
  });

  const openVendor = RT_STATE.keyFor;
  const openSource = openVendor ? agKeySourceFor(agentsData, openVendor) : null;
  const openCanRemove =
    openSource === 'key_file' || openSource === 'key_file_present' || openSource === 'environment';
  const startedWithRepository = Boolean(DATA.project?.startedWithRepository);
  const openKeyName = openVendor ? agKeyNameFor(agentsData, openVendor) : null;
  const liveKeyControls =
    openVendor && live?.renderKeyEntry
      ? live.renderKeyEntry({
          vendor: openVendor,
          keyName: openKeyName,
          label: agProviderLabel(openVendor),
          canRemove: openSource === 'key_file' || openSource === 'key_file_present',
          feedback: RT_STATE.keyFeedback,
          onFeedback: (fb) => {
            RT_STATE.keyFeedback = fb;
          },
          h,
          code,
          show,
        })
      : null;
  const drawer = openVendor
    ? h(
        'div',
        { class: 'tx-pad ui-end ui-ag-drawer' },
        liveKeyControls,
        h(
          'p',
          null,
          live
            ? startedWithRepository
              ? "Or run this in this project's folder:"
              : 'Or run this in your terminal:'
            : [
                h('strong', null, `Connect ${agProviderLabel(openVendor)}. `),
                startedWithRepository
                  ? "Run it in this project's folder. It asks for the key hidden, checks it once with the vendor, and stores it in "
                  : 'Run this in your terminal. It asks for the key hidden, checks it once with the vendor, and stores it in ',
                code('~/.temrax/keys.env'),
                ':',
              ],
        ),
        command(`temrax keys set ${openVendor}`),
        openCanRemove
          ? [
              h(
                'p',
                { class: 'tx-muted' },
                startedWithRepository
                  ? "Run it in this project's folder to remove a stored key from "
                  : 'To remove a stored key from ',
                code('~/.temrax/keys.env'),
                ':',
              ),
              command(`temrax keys remove ${openVendor}`),
            ]
          : null,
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
        live
          ? 'One key for each vendor. Enter it hidden here or in your terminal; it is stored only in your home folder, readable only by you, and never enters a saved file, the project or an agent.'
          : 'One key for each vendor. You type it in your terminal, hidden; it is stored in your home folder, readable only by you, and never enters this page, the clipboard, the project or an agent.',
      ),
    ),
    h(
      'div',
      { class: 'tx-scroll ui-whole' },
      h(
        'table',
        { class: 'tx-table ui-stacked ui-ag-stacked', 'aria-labelledby': 'rt-keys-title' },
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
    h(
      'div',
      { class: 'tx-pad ui-end' },
      muted(
        'Run ',
        code('temrax keys'),
        ' in your terminal to inspect key status across your shell and ',
        code('~/.temrax/keys.env'),
        '.',
      ),
    ),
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
      'The subscription takes over when the credit of the key is used up, and for OpenAI and Anthropic also when the provider is unavailable (not for Google).',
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
            'data-keep': `rt-pay:${value}`,
            checked: current.pay === value,
            disabled: !editable,
            onchange: () => rtSetField(agentsData, 'pay', value, `rt-pay:${value}`),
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
    step: 'any',
    placeholder: '–',
    'aria-label': 'Budget per job in USD',
    'data-keep': 'rt-budget',
    value: current.budget > 0 || current.explicitZeroBudget ? rtBudgetValue(current.budget) : '',
    disabled: !editable,
    onchange: (event) => {
      const raw = event.target.value.trim();
      if (raw === '') {
        rtSetField(agentsData, 'budget', null, 'rt-budget');
        return;
      }
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0)
        rtSetField(agentsData, 'budget', parsed, 'rt-budget');
    },
  });

  const policySelect = h(
    'select',
    {
      class: 'tx-input ui-ag-select',
      'aria-label': 'Action when budget is reached',
      'data-keep': 'rt-at-budget',
      disabled: !editable,
      onchange: (event) => rtSetField(agentsData, 'atBudget', event.target.value, 'rt-at-budget'),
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
    placeholder: current.timeoutMinutes === null ? rtFormatDuration(current.timeoutMs) : '',
    'aria-label': 'Time limit in minutes',
    'data-keep': 'rt-timeout',
    value: current.timeoutMinutes === null ? '' : String(current.timeoutMinutes),
    disabled: !editable,
    onchange: (event) => {
      const raw = event.target.value.trim();
      if (raw === '') {
        rtSetField(
          agentsData,
          'timeoutMinutes',
          rtBaseline(agentsData).timeoutMinutes,
          'rt-timeout',
        );
        return;
      }
      const parsed = Math.round(Number(raw));
      if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 35791)
        rtSetField(agentsData, 'timeoutMinutes', parsed, 'rt-timeout');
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
            ? [
                budgetInput,
                h(
                  'span',
                  { class: 'tx-muted' },
                  current.budget > 0
                    ? 'USD per job over an API key'
                    : current.explicitZeroBudget
                      ? current.atBudget === 'warn'
                        ? 'USD per job (0 with "warn" allows charges with a warning)'
                        : 'USD per job (0 with "stop" stops paid jobs)'
                      : 'no budget set',
                ),
              ]
            : current.budget > 0
              ? `${rtBudgetValue(current.budget, 2)} USD per job over an API key`
              : current.explicitZeroBudget
                ? current.atBudget === 'warn'
                  ? '0.00 USD per job ("warn" allows charges with a warning)'
                  : '0.00 USD per job (no paid job starts with "stop")'
                : 'no budget set',
        ),
        h('dt', null, 'At the budget'),
        h('dd', null, editable ? policySelect : current.atBudget),
        h('dt', null, 'Time'),
        h(
          'dd',
          { class: 'tx-row' },
          editable
            ? [
                timeoutInput,
                h(
                  'span',
                  { class: 'tx-muted' },
                  current.timeoutMinutes === null
                    ? `${rtFormatDuration(current.timeoutMs)} (enter whole minutes to change)`
                    : 'minutes',
                ),
              ]
            : rtFormatDuration(current.timeoutMs),
        ),
      ),
      current.pay === 'api' && current.budget === 0
        ? h(
            'div',
            { class: 'tx-note tx-warn', role: 'alert' },
            h(
              'p',
              null,
              current.atBudget === 'warn'
                ? 'The budget per job is 0 USD with "warn", so paid jobs over an API key can still run and charge with a warning. Set a budget above 0 USD per job (for example 10) or pass --budget.'
                : 'The budget per job is 0 USD with "stop", so no paid job starts over an API key. Set a budget above 0 USD per job (for example 10) or pass --budget.',
            ),
          )
        : null,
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
    const hasBase = share.sides.includes('base');
    const hasCandidate = share.sides.includes('candidate');
    const sidesKey =
      hasBase && hasCandidate ? 'base,candidate' : hasCandidate ? 'candidate' : 'base';

    const forCell = editable
      ? h(
          'select',
          {
            class: 'tx-input ui-ag-select',
            'aria-label': `Operations released to ${agProviderLabel(provider)}`,
            'data-keep': `rt-share-ops:${provider}`,
            onchange: (event) => {
              const selected = event.target.value;
              if (selected === 'none') {
                rtSetField(
                  agentsData,
                  `share:${provider}`,
                  {
                    operations: [],
                    sides: [],
                    attachments: false,
                  },
                  `rt-share-ops:${provider}`,
                );
                return;
              }
              const nextOps = selected.split(',').filter(Boolean);
              const defaultSides = nextOps.every((op) => op === 'qa')
                ? ['base']
                : share.sides.length > 0
                  ? share.sides
                  : ['base', 'candidate'];
              rtSetField(
                agentsData,
                `share:${provider}`,
                {
                  operations: nextOps,
                  sides: defaultSides,
                  attachments: share.attachments,
                },
                `rt-share-ops:${provider}`,
              );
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
      ? [
          h('span', { class: 'tx-muted', 'aria-hidden': true }, '–'),
          h('span', { class: 'tx-sr' }, 'not released'),
        ]
      : editable
        ? h(
            'select',
            {
              class: 'tx-input ui-ag-select',
              'aria-label': `Files released to ${agProviderLabel(provider)}`,
              'data-keep': `rt-share-sides:${provider}`,
              onchange: (event) => {
                rtSetField(
                  agentsData,
                  `share:${provider}`,
                  {
                    ...share,
                    sides: event.target.value.split(','),
                  },
                  `rt-share-sides:${provider}`,
                );
              },
            },
            [
              h('option', { value: 'base', selected: sidesKey === 'base' }, 'base'),
              ...(sidesKey === 'candidate'
                ? [h('option', { value: 'candidate', selected: true }, 'candidate only')]
                : []),
              h(
                'option',
                { value: 'base,candidate', selected: sidesKey === 'base,candidate' },
                'base and candidate',
              ),
            ],
          )
        : sidesKey === 'candidate'
          ? 'candidate only'
          : share.sides.join(' and ');

    const attachCell = !enabled
      ? [
          h('span', { class: 'tx-muted', 'aria-hidden': true }, '–'),
          h('span', { class: 'tx-sr' }, 'not released'),
        ]
      : editable
        ? h(
            'select',
            {
              class: 'tx-input ui-ag-select',
              'aria-label': `Attachments released to ${agProviderLabel(provider)}`,
              'data-keep': `rt-share-att:${provider}`,
              onchange: (event) => {
                rtSetField(
                  agentsData,
                  `share:${provider}`,
                  {
                    ...share,
                    attachments: event.target.value === 'yes',
                  },
                  `rt-share-att:${provider}`,
                );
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
      muted('A job sends nothing that is not released here. Image checks require attachments.'),
    ),
    h(
      'div',
      { class: 'tx-scroll ui-whole' },
      h(
        'table',
        { class: 'tx-table ui-stacked ui-ag-stacked', 'aria-labelledby': 'rt-shares-title' },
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

function rtDeliveryPanel(agentsData, current, editable) {
  const isTeam = current.mode === 'team';
  const mergeChoices = [
    [
      'default',
      'Temrax merges',
      'Temrax merges the pull request once tests, required reviews and the gate pass.',
    ],
    [
      'owner',
      'You press merge',
      'Temrax verifies and stops before merging (operation.merge = owner, schemaVersion 11). You press Merge on GitHub and run the collect command afterwards.',
    ],
  ];
  const collectChoices = [
    [
      true,
      'On',
      'After a delivery lands, Temrax collects cost and timing records in the background.',
    ],
    [
      false,
      'Off',
      'Skip automatic collection after delivery. Run temrax observe or temrax ui when you want fresh figures.',
    ],
  ];

  const deliveryCard = h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'rt-delivery-title' },
    h(
      'div',
      { class: 'tx-pad ui-head' },
      h('h2', { id: 'rt-delivery-title' }, 'Delivery and collection'),
      muted('Who presses merge and whether cost records are collected after each delivery.'),
    ),
    h(
      'div',
      { class: 'tx-pad ui-ag-delivery-stack' },
      h(
        'fieldset',
        { class: 'ui-rm-group' },
        h('legend', null, 'Who presses merge'),
        isTeam
          ? muted(
              'Team mode (operation.mode = team) follows the project merge queue and approval rules.',
            )
          : h(
              'div',
              { class: 'ui-ag-choices' },
              mergeChoices.map(([value, title, desc]) =>
                h(
                  'label',
                  { class: 'ui-ag-choice' },
                  h('input', {
                    type: 'radio',
                    name: 'rt-merge',
                    value,
                    'data-keep': `rt-merge:${value}`,
                    checked: current.merge === value,
                    disabled: !editable,
                    onchange: () => rtSetField(agentsData, 'merge', value, `rt-merge:${value}`),
                  }),
                  h('span', null, h('strong', null, title), sub(desc)),
                ),
              ),
            ),
      ),
      h(
        'fieldset',
        { class: 'ui-rm-group' },
        h('legend', null, 'Collect after delivery'),
        h(
          'div',
          { class: 'ui-ag-choices' },
          collectChoices.map(([value, title, desc]) =>
            h(
              'label',
              { class: 'ui-ag-choice' },
              h('input', {
                type: 'radio',
                name: 'rt-collect',
                value: value ? 'on' : 'off',
                'data-keep': `rt-collect:${value ? 'on' : 'off'}`,
                checked: current.collectAfterDelivery === value,
                disabled: !editable,
                onchange: () =>
                  rtSetField(
                    agentsData,
                    'collectAfterDelivery',
                    value,
                    `rt-collect:${value ? 'on' : 'off'}`,
                  ),
              }),
              h('span', null, h('strong', null, title), sub(desc)),
            ),
          ),
        ),
      ),
    ),
  );

  const criteriaCard = h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'rt-criteria-title' },
    h(
      'div',
      { class: 'tx-pad ui-head' },
      h('h2', { id: 'rt-criteria-title' }, 'Criteria and Verified (1.6.0)'),
      muted('How temrax deliver decides between Verified and Checks passed, proof open.'),
    ),
    h(
      'div',
      { class: 'tx-pad' },
      h(
        'dl',
        { class: 'ui-ag-criteria-list' },
        h('dt', null, 'Verified'),
        h(
          'dd',
          null,
          'At least one active criterion is named on the branch (',
          code('Criterion <name>: <request> => <expected value>'),
          '), every active criterion is proven by tests or an exact new file line on the delivered commit, all required checks and reviews passed, and local proof records were written.',
        ),
        h('dt', null, 'Checks passed, proof open'),
        h(
          'dd',
          null,
          'When any criterion is marked ',
          code('open'),
          ', ',
          code('none'),
          ', or left unproven, the change can still land once checks pass and stays counted separately from Verified.',
        ),
        h('dt', null, 'Differing value'),
        h(
          'dd',
          null,
          'A reported test value that differs from the expected value (',
          code('result_differs'),
          ') fails delivery like a red test and merges nothing.',
        ),
        agentsData?.inEffectConfig?.knowsCriteria === true
          ? [
              h('dt', null, 'This repository'),
              h(
                'dd',
                null,
                'The default branch ',
                code('AGENTS.md'),
                ' names criteria, so ',
                code('temrax deliver'),
                ' checks for named criteria before merging.',
              ),
            ]
          : null,
      ),
    ),
  );

  return h('div', { class: 'ui-ag-two' }, deliveryCard, criteriaCard);
}

function rtPendingPanel(agentsData, base, current, changes) {
  if (changes.length === 0) return null;
  const working = agentsData?.report?.workingFolder;
  const liveFingerprint = working?.state === 'read' ? working.fingerprint : null;
  const expectFingerprint = RT_STATE.draftFingerprint ?? liveFingerprint;
  const staleDraft =
    RT_STATE.draftFingerprint !== null &&
    liveFingerprint !== null &&
    RT_STATE.draftFingerprint !== liveFingerprint;
  const isFirstSetup = agentsData?.report?.inEffect?.state === 'missing';
  const action = rtSetAction(changes, current, expectFingerprint);
  const submittedDraft = RT_STATE.draft;
  const activeMatrix = agActiveMatrix(agentsData?.report);
  const imageChecker = agImageCheckerOf(activeMatrix);

  const liveConn = agLiveConnection();
  const live = Boolean(liveConn);
  const zeroApiBlocked =
    current.pay === 'api' && current.budget === 0 && changes.some((c) => c.key === 'pay');
  const saveAvailable = Boolean(
    liveConn && liveConn.isConnected() && action.savePayload && !zeroApiBlocked,
  );
  const upgrade = changes.some((c) => c.key === 'collectAfterDelivery')
    ? 10
    : changes.some((c) => c.key === 'atBudget')
      ? 9
      : null;
  const notices = [];
  if (staleDraft) {
    notices.push(
      saveAvailable
        ? 'temrax.config.json changed while you were editing. Your changes are still here. Click Save to review the latest settings before saving again.'
        : 'temrax.config.json changed while you were editing. Your changes are still here. Check the latest settings before applying them.',
    );
  }
  if (current.pay === 'api' && current.budget === 0 && !zeroApiBlocked) {
    notices.push(
      current.atBudget === 'warn'
        ? 'The budget per job is 0 USD with "warn", so paid jobs over an API key can still run and charge with a warning. Set a budget above 0 USD per job (for example 10) with --budget.'
        : 'The budget per job is 0 USD with "stop", so no paid job starts over an API key. Set a budget above 0 USD per job (for example 10) with --budget.',
    );
  }
  for (const change of changes) {
    if (change.key === 'merge' && current.merge === 'owner') {
      notices.push(
        'Switching to "You press merge" upgrades temrax.config.json to schemaVersion 11. After merging on GitHub, run the collect command printed by temrax deliver so this page counts the change as Verified.',
      );
      continue;
    }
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
        `${agProviderLabel(change.provider)} will newly receive ${rtFormatOps(after.operations)} (${after.sides.join(' and ')}${after.attachments ? ', with attachments' : ', without attachments'}).`,
      );
    }
    if (
      imageChecker &&
      change.provider === imageChecker.provider &&
      (!after.attachments || !after.operations.includes('review'))
    ) {
      notices.push(
        `${agProviderLabel(change.provider)} will no longer receive reviews with attachments, so image-checker will not start.`,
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
          `${live ? 'Pending changes' : 'Changes to copy'} (${plural(changes.length, 'setting change')})`,
        ),
        h(
          'button',
          {
            class: 'tx-btn ui-rm-icon-btn',
            type: 'button',
            onclick: () => {
              RT_STATE.draft = null;
              RT_STATE.draftFingerprint = null;
              agRedraw(`rt-pay:${base.pay}`);
            },
          },
          'Discard all',
        ),
      ),
      h(
        'ul',
        { class: 'ui-rm-pending-list' },
        changes.map((change, idx) => {
          const next = changes[idx + 1] ?? changes[idx - 1] ?? null;
          const nextKeep = next ? `rt-undo:${next.key}` : null;
          return h(
            'li',
            { class: 'ui-rm-pending-item' },
            h('span', null, change.summary),
            h(
              'button',
              {
                class: 'tx-btn ui-rm-icon-btn',
                type: 'button',
                'data-keep': `rt-undo:${change.key}`,
                onclick: () => rtUndoField(agentsData, change.key, nextKeep),
              },
              'Undo',
            ),
          );
        }),
      ),
      notices.length > 0
        ? h(
            'div',
            { class: 'ui-rm-notices' },
            notices.map((text) =>
              h(
                'div',
                { class: 'tx-note tx-warn' },
                h('strong', null, live ? 'Check before saving' : 'Check before copying'),
                h('p', null, text),
              ),
            ),
          )
        : null,
      zeroApiBlocked
        ? h(
            'div',
            { class: 'tx-note tx-warn', role: 'alert' },
            h(
              'p',
              null,
              current.atBudget === 'warn'
                ? 'The budget per job is 0 USD with "warn" (which allows charges with a warning), and temrax agents set refuses to switch to --pay api at 0 USD without --budget. Raise the budget above 0 USD per job (for example 10) before copying.'
                : 'The budget per job is 0 USD with "stop", so no paid job starts over an API key. Raise the budget above 0 USD per job (for example 10) before copying, because temrax agents set refuses --pay api at 0 USD without --budget.',
            ),
          )
        : agActionBar({
            ...action,
            onSaved: () => {
              if (RT_STATE.draft === submittedDraft) {
                RT_STATE.draft = null;
                RT_STATE.draftFingerprint = null;
              }
            },
            onConfigChanged: (freshAgents) => {
              const working = freshAgents?.report?.workingFolder;
              RT_STATE.draftFingerprint = working?.state === 'read' ? working.fingerprint : null;
            },
            upgrade:
              !changes.some((c) => c.key === 'merge') && upgrade
                ? agUpgrade(agentsData, upgrade)
                : null,
            lead: [
              'Run this command in your project folder to write ',
              code('temrax.config.json'),
              ':',
            ],
          }),
      agDeliveryBox(isFirstSetup),
    ),
  );
}

function drawRouter() {
  if (typeof agSyncSavedBanner === 'function') agSyncSavedBanner(DATA.agents);
  const head = h(
    'div',
    { class: 'tx-intro' },
    h('h1', { id: 'title', tabindex: -1 }, 'Smart API Router'),
    standing(),
    muted(
      'It sends every job that Temrax starts to a vendor: over your subscription or an API key, within your limits, and to another model of the same vendor when a model is unavailable.',
    ),
  );
  const agentsData = DATA.agents ?? null;
  if (!agentsData || !agentsData.report) {
    return [
      head,
      note('Smart API Router not available', [
        'Router settings are not available because this page was generated without configuration data. Run ',
        code('temrax ui'),
        ' to refresh.',
      ]),
    ];
  }
  const { report } = agentsData;
  const hasConfig = report.workingFolder.state === 'read' || report.inEffect.state === 'read';
  if (!hasConfig) {
    const refused = [report.inEffect, report.workingFolder].filter(
      (reading) => reading.state === 'refused',
    );
    return [
      head,
      rtKeysPanel(agentsData),
      ...(refused.length > 0
        ? refused.map((reading) =>
            note(`Router settings not available: ${reading.cause}`, [
              code(reading.code),
              ' ',
              reading.next,
            ]),
          )
        : [
            note('Router settings not available', [
              'No readable ',
              code('temrax.config.json'),
              ' was found. Run ',
              code('temrax init'),
              ' first, then refresh with ',
              code('temrax ui'),
              '.',
            ]),
          ]),
    ];
  }
  const needsUpgrade = agNeedsSchemaUpgrade(agentsData);
  const editable = report.workingFolder.state === 'read' && !needsUpgrade;
  const base = rtBaseline(agentsData);
  const current = rtCurrent(agentsData);
  const changes = rtChanges(base, current);

  return [
    head,
    needsUpgrade ? agSchemaUpgradeNote() : null,
    agSavedBanner(),
    agLiveNoticeBanner(),
    report.workingFolder.state === 'refused'
      ? note(`Working folder temrax.config.json refused: ${report.workingFolder.cause}`, [
          code(report.workingFolder.code),
          ' ',
          report.workingFolder.next,
        ])
      : null,
    rtKeysPanel(agentsData),
    rtPaymentAndLimits(agentsData, current, editable),
    rtSharesPanel(agentsData, current, editable),
    rtDeliveryPanel(agentsData, current, editable),
    editable ? rtPendingPanel(agentsData, base, current, changes) : null,
  ];
}

if (typeof addArea === 'function') {
  addArea({
    id: 'router',
    title: 'Smart API Router',
    draw: drawRouter,
  });
}
