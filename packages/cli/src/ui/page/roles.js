// The area "Roles" (`#/roles`): see and set the whole role matrix (main branch vs working folder),
// who reviews whom, readiness on this computer, the product's own hints, and copyable
// `temrax roles apply` / `temrax roles set` commands. Every value is drawn as text via `h(...)`
// from `parts.js`, never as markup. The page never writes or sends anything.
const RM_STARTERS = [
  ['claude-code', 'Claude Code'],
  ['codex', 'Codex'],
  ['antigravity', 'Antigravity'],
  ['temrax', 'Started by Temrax'],
];
const RM_STARTER_LABEL = Object.fromEntries(RM_STARTERS);
const RM_PROVIDERS = [
  ['anthropic', 'Anthropic', 'Claude Code', 'claude', 'claude', 'claude'],
  ['openai', 'OpenAI', 'Codex', 'codex', 'codex', 'gpt'],
  ['google', 'Google', 'Antigravity', 'agy', 'antigravity', 'gemini'],
];
const RM_PROVIDER_LABEL = Object.fromEntries(RM_PROVIDERS.map(([id, label]) => [id, label]));
const RM_PROVIDER_FAMILY = Object.fromEntries(
  RM_PROVIDERS.map(([id, , , , , family]) => [id, family]),
);
const RM_WRITER_LIST = RM_PROVIDERS.map(([id, , client, , writer, family]) => ({
  provider: id,
  client,
  writer,
  family,
}));
const RM_SETUPS = {
  verify: 'Verify only',
  review: 'Review before merge',
  qa: 'QA plan only',
  'review-and-qa': 'Review and QA plan',
};
const RM_SETUP_CARDS = [
  [
    'verify',
    'Verify only',
    'Tests and the merge gate decide on every change. No AI model reviews or writes a QA plan.',
  ],
  [
    'review',
    'Review by another family',
    'A model from another family reviews every change before merge. Tests and the gate still run.',
  ],
  [
    'review-and-qa',
    'Review and QA plan',
    'A QA engineer writes the test plan before work starts, and another family reviews before merge.',
  ],
];
const RM_DUTIES = { review: 'Reviews', qa: 'Plans tests for', work: 'Writes' };
const RM_PAYMENTS = { api: 'API key', subscription: 'Subscription' };
const RM_ROLE_ID = /^[a-z][a-z0-9_-]{0,63}$/u;
const RM_DELIVERY_LINES = [
  'git switch -c temrax-roles',
  'git add temrax.config.json',
  'git commit -m "Set who reviews changes"',
  'git push -u origin temrax-roles',
  'gh pr create --fill',
  'temrax deliver',
];
const RM_FIRST_SETUP_LINES = [
  'git add temrax.config.json',
  'git commit -m "Set up Temrax"',
  'git push',
];

function rmState(kind, sign, label) {
  return h('span', { class: `tx-state ${kind}` }, h('span', { 'aria-hidden': true }, sign), label);
}

function rmProviderLabel(id) {
  return RM_PROVIDER_LABEL[id] ?? id;
}

function rmShellQuote(value) {
  return /^[A-Za-z0-9._:/,@+-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function rmModelToken(item, catalogNames, existingNames) {
  const known = catalogNames.has(item.model) || existingNames.has(item.model);
  const head = known ? item.model : `${item.provider}/${item.model}`;
  return `${head}:${item.effort}`;
}

/** Pure command builder for `temrax roles set`, combining every staged cell into one call. */
function rmBuildSetCommand(edits, fingerprint, catalogModels = [], existingModels = []) {
  const catalogNames = new Set(catalogModels.map((entry) => entry.model));
  const existingNames = new Set(existingModels.map((entry) => entry.model));
  const parts = ['temrax', 'roles', 'set'];
  for (const edit of edits) {
    parts.push('--role', rmShellQuote(edit.role));
    if (edit.starter !== 'temrax') parts.push('--client', rmShellQuote(edit.starter));
    if (edit.remove) {
      parts.push('--remove');
    } else {
      const tokens = [
        ...(edit.callerModel ? ['caller'] : []),
        ...edit.models.map((item) => rmModelToken(item, catalogNames, existingNames)),
      ];
      parts.push('--models', rmShellQuote(tokens.join(',')));
    }
  }
  if (fingerprint) parts.push('--expect', rmShellQuote(fingerprint));
  return parts.join(' ');
}

/** Pure notices for staged cell changes: review ending, provider data release, unknown cost. */
function rmSetNotices(edits, workingMatrix, catalogModels = []) {
  const notices = [];
  const seen = new Set();
  const add = (entry) => {
    const key = `${entry.check}:${entry.text}`;
    if (!seen.has(key)) {
      seen.add(key);
      notices.push(entry);
    }
  };
  const catalogNames = new Set(catalogModels.map((entry) => entry.model));
  const roles = workingMatrix?.roles ?? [];
  const shares = workingMatrix?.shares ?? [];
  const hasEnforced = shares.length > 0 || roles.some((entry) => entry.required !== null);
  const shareOf = (provider) => shares.find((entry) => entry.provider === provider) ?? null;

  for (const edit of edits) {
    if (edit.starter === 'temrax' && edit.remove) {
      const existing = roles.find((entry) => entry.role === edit.role);
      if (existing?.duty === 'review' && existing.required !== null) {
        add({
          check: true,
          kind: 'review-end',
          text: `Review turns off for role ${edit.role}. Changes then merge without that review.`,
        });
      }
      if (existing?.duty === 'qa' && existing.required !== null) {
        add({
          check: true,
          kind: 'review-end',
          text: `The QA plan turns off for role ${edit.role}.`,
        });
      }
      continue;
    }
    if (!edit.remove) {
      if (edit.starter === 'temrax' && hasEnforced) {
        const existing = roles.find((entry) => entry.role === edit.role);
        const duty = existing?.duty ?? 'review';
        if (duty === 'review' || duty === 'qa') {
          const sides = duty === 'qa' ? ['base'] : ['base', 'candidate'];
          for (const item of edit.models) {
            const current = shareOf(item.provider);
            const more =
              !current ||
              !current.operations.includes(duty) ||
              sides.some((side) => !current.sides.includes(side));
            if (more) {
              add({
                check: true,
                kind: 'data-release',
                text: `${rmProviderLabel(item.provider)} may receive project data: ${duty}, ${sides.join(' and ')}.`,
              });
            }
          }
        }
      }
      for (const item of edit.models) {
        if (!catalogNames.has(item.model)) {
          add({
            check: false,
            kind: 'cost-unknown',
            text: `Cost unknown for ${item.model}: no price is in the catalog (cost is unknown, not zero).`,
          });
        }
      }
    }
  }
  return notices;
}

/** Pure command builder for `temrax roles apply`. */
function rmBuildApplyCommand(choice, fingerprint) {
  const parts = ['temrax', 'roles', 'apply', '--setup', choice.setup];
  if (choice.setup !== 'verify') {
    if (choice.writers.length > 0) parts.push('--writers', choice.writers.join(','));
    if (choice.customReviewers && choice.reviewers.length > 0) {
      parts.push(
        '--reviewers',
        rmShellQuote(choice.reviewers.map((item) => `${item.model}:${item.effort}`).join(',')),
      );
    }
    if (choice.setup === 'review-and-qa' && choice.customQa && choice.qa) {
      parts.push('--qa', rmShellQuote(`${choice.qa.model}:${choice.qa.effort}`));
    }
    if (choice.scopeKind === 'paths') {
      const cleaned = choice.scopePaths
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      if (cleaned.length > 0) parts.push('--scope', rmShellQuote(cleaned.join(',')));
    } else if (choice.scopeChanged) {
      parts.push('--scope', 'repository');
    }
    if (choice.pay) parts.push('--pay', choice.pay);
  }
  if (fingerprint) parts.push('--expect', rmShellQuote(fingerprint));
  return parts.join(' ');
}

/** Pure notices for a chosen setup before copying `temrax roles apply`. */
function rmApplyNotices(choice, workingMatrix, workingConfig, catalogModels = []) {
  const notices = [];
  const seen = new Set();
  const add = (entry) => {
    const key = `${entry.check}:${entry.text}`;
    if (!seen.has(key)) {
      seen.add(key);
      notices.push(entry);
    }
  };
  const catalogNames = new Set(catalogModels.map((entry) => entry.model));
  const currentSetup = workingMatrix?.setup ?? 'verify';
  const currentShares = workingMatrix?.shares ?? [];
  const shareOf = (provider) => currentShares.find((entry) => entry.provider === provider) ?? null;

  if (currentSetup.includes('review') && choice.setup === 'verify') {
    add({
      check: true,
      kind: 'review-end',
      text: 'Review turns off. Changes then merge on tests and the merge gate alone.',
    });
  }
  if (currentSetup.includes('qa') && choice.setup !== 'review-and-qa') {
    add({
      check: true,
      kind: 'review-end',
      text: 'The QA plan turns off.',
    });
  }
  if (
    choice.setup !== 'verify' &&
    choice.scopeKind === 'paths' &&
    (workingConfig?.scope === 'repository' || !workingConfig)
  ) {
    const cleaned = choice.scopePaths
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    if (cleaned.length > 0) {
      add({
        check: true,
        kind: 'review-end',
        text: `Review turns off for every change outside ${cleaned.join(', ')} (and temrax.config.json).`,
      });
    }
  }
  if (choice.setup !== 'verify') {
    const providerOps = new Map();
    const addOp = (provider, op, sides) => {
      const entry = providerOps.get(provider) ?? { ops: new Set(), sides: new Set() };
      entry.ops.add(op);
      for (const side of sides) entry.sides.add(side);
      providerOps.set(provider, entry);
    };
    if (choice.customReviewers && choice.reviewers.length > 0) {
      for (const item of choice.reviewers) addOp(item.provider, 'review', ['base', 'candidate']);
    } else {
      for (const writer of choice.writers) {
        addOp(writer === 'codex' ? 'anthropic' : 'openai', 'review', ['base', 'candidate']);
      }
    }
    if (choice.setup === 'review-and-qa') {
      addOp('anthropic', 'qa', ['base']);
    }
    for (const [provider, { ops, sides }] of providerOps) {
      const current = shareOf(provider);
      const opList = [...ops];
      const sideList = [...sides];
      const more =
        !current ||
        opList.some((op) => !current.operations.includes(op)) ||
        sideList.some((side) => !current.sides.includes(side));
      if (more) {
        const mergedOps = [...new Set([...(current?.operations ?? []), ...opList])];
        const mergedSides = [...new Set([...(current?.sides ?? []), ...sideList])];
        add({
          check: true,
          kind: 'data-release',
          text: `${rmProviderLabel(provider)} may receive project data: ${mergedOps.join(', ')}, ${mergedSides.join(' and ')}.`,
        });
      }
    }
    const chosenModels = [
      ...(choice.customReviewers ? choice.reviewers : []),
      ...(choice.setup === 'review-and-qa' && choice.customQa && choice.qa ? [choice.qa] : []),
    ];
    for (const item of chosenModels) {
      if (item.model && !catalogNames.has(item.model)) {
        add({
          check: false,
          kind: 'cost-unknown',
          text: `Cost unknown for ${item.model}: no price is in the catalog (cost is unknown, not zero).`,
        });
      }
    }
  }
  return notices;
}

function rmChoiceKey(choice) {
  if (!choice) return '';
  return JSON.stringify([
    Boolean(choice.callerModel),
    choice.profiles.map((p) => `${p.provider}/${p.model}:${p.effort}`),
  ]);
}

function rmChoiceContent(choice) {
  if (!choice || (!choice.callerModel && choice.profiles.length === 0)) return nothing();
  const lines = [];
  if (choice.callerModel) {
    lines.push(
      h(
        'div',
        { class: 'ui-rm-primary' },
        h('span', { class: 'ui-rm-caller' }, 'Model of the caller'),
      ),
    );
  }
  choice.profiles.forEach((profile, index) => {
    const isPrimary = !choice.callerModel && index === 0;
    const item = setup({ model: profile.model, effort: profile.effort });
    if (isPrimary) {
      lines.push(h('div', { class: 'ui-rm-primary' }, item));
    } else {
      const rank = choice.callerModel ? index + 2 : index + 1;
      lines.push(
        h('div', { class: 'ui-rm-fallback' }, h('span', { class: 'ui-rm-rank' }, `${rank}.`), item),
      );
    }
  });
  return h('div', { class: 'ui-rm-cell' }, lines);
}

function rmChoiceSummaryText(choice) {
  if (!choice) return 'empty';
  const parts = [
    ...(choice.callerModel ? ['model of the caller'] : []),
    ...choice.profiles.map((p) => `${p.model}:${p.effort}`),
  ];
  return parts.length > 0 ? parts.join(', then ') : 'empty';
}

function rmDiffCell(workingChoice, mainChoice, branchLabel) {
  return h(
    'div',
    { class: 'ui-rm-diff-stack' },
    h(
      'div',
      { class: 'ui-rm-diff-part' },
      h('span', { class: 'ui-rm-diff-label ui-rm-diff-working' }, 'Working folder'),
      workingChoice ? rmChoiceContent(workingChoice) : h('span', { class: 'tx-muted' }, 'Removed'),
    ),
    h(
      'div',
      { class: 'ui-rm-diff-part' },
      h('span', { class: 'ui-rm-diff-label' }, branchLabel),
      mainChoice ? rmChoiceContent(mainChoice) : h('span', { class: 'tx-muted' }, 'Not on main'),
    ),
  );
}

function rmAccessBadge(access) {
  if (!access) return nothing();
  if (access.code !== null) return [rmState('tx-warn', '!', 'Not ready'), sub(code(access.code))];
  if (access.ready === null)
    return [rmState('', '○', 'Key unknown'), access.keyName ? sub(code(access.keyName)) : null];
  return rmState('tx-ok', '✓', 'Ready');
}

function rmScopeText(entry) {
  if (entry.duty === 'work') return ' when started';
  if (entry.required === null) return ' (not required)';
  if (entry.required === 'repository') return ' every change';
  if (entry.required.length === 1) return ` changes under ${entry.required[0]}`;
  return ` changes under ${entry.required.length} paths`;
}

function rmHintNote(hint, label) {
  const styles = {
    blocking: ['tx-error', '×', 'STOPS'],
    warning: ['tx-warn', '!', 'Check'],
    info: ['ui-rm-info', 'i', 'Note'],
  };
  const [tone, sign, word] = styles[hint.level] ?? styles.info;
  return h(
    'div',
    { class: `tx-note ${tone}` },
    h(
      'div',
      { class: 'tx-row' },
      rmState(tone, sign, label ? `${word} · ${label}` : word),
      hint.code ? code(hint.code) : null,
    ),
    h('p', null, hint.cause),
    h('p', { class: 'tx-muted' }, 'Next: ', hint.next),
  );
}

function rmNoticeBlocks(notices) {
  if (notices.length === 0) return null;
  return h(
    'div',
    { class: 'ui-rm-notices' },
    notices.map((entry) =>
      h(
        'div',
        { class: `tx-note ${entry.check ? 'tx-warn' : ''}` },
        h(
          'div',
          { class: 'tx-row' },
          entry.check
            ? rmState('tx-warn', '!', 'Check before copying')
            : rmState('ui-rm-info', 'i', 'Cost unknown'),
        ),
        h('p', null, entry.text),
      ),
    ),
  );
}

function rmDeliveryBlock(inEffect) {
  const place = inEffect?.branch ?? 'the main branch';
  const lines = inEffect?.state === 'missing' ? RM_FIRST_SETUP_LINES : RM_DELIVERY_LINES;
  return h(
    'div',
    { class: 'ui-rm-delivery' },
    h(
      'p',
      null,
      h('strong', null, 'Not in effect yet.'),
      ` Running the command only updates temrax.config.json in your working folder. To bring the file to ${place}:`,
    ),
    h('pre', { class: 'ui-rm-git', tabindex: 0 }, code(lines.join('\n'))),
  );
}

function rmEffortsFor(provider, model, pay, rolesData, currentEffort) {
  const catalogMatch = (rolesData.catalog?.models ?? []).find(
    (entry) => entry.model === model && entry.provider === provider,
  );
  const byPay = catalogMatch
    ? pay === 'api'
      ? catalogMatch.apiEfforts
      : catalogMatch.efforts
    : null;
  const fallback = rolesData.providerEfforts?.[provider]?.[
    pay === 'api' ? 'api' : 'subscription'
  ] ?? ['low', 'medium', 'high', 'xhigh'];
  const list = [...(byPay && byPay.length > 0 ? byPay : fallback)];
  if (currentEffort && !list.includes(currentEffort)) list.push(currentEffort);
  return list;
}

/** One model+effort picker row (catalog + existing models + "Other model…" with "Cost unknown"). */
function rmModelRowControl(item, index, total, options) {
  const { rolesData, pay, filterProvider, onChange, onMove, onRemove, canRemove } = options;
  const catalogModels = (rolesData.catalog?.models ?? []).filter(
    (entry) => !filterProvider || entry.provider === filterProvider,
  );
  const catalogNames = new Set(catalogModels.map((entry) => entry.model));
  const existingExtras = (rolesData.workingConfig?.existingModels ?? [])
    .filter(
      (entry) =>
        (!filterProvider || entry.provider === filterProvider) && !catalogNames.has(entry.model),
    )
    .filter((entry, pos, all) => all.findIndex((other) => other.model === entry.model) === pos);

  const inSelect =
    !item.custom &&
    (catalogNames.has(item.model) || existingExtras.some((entry) => entry.model === item.model));
  const selectValue = inSelect ? item.model : '__other__';

  const modelSelect = h('select', {
    class: 'tx-input ui-rm-select',
    'aria-label': `Model for choice ${index + 1}`,
    onchange: (event) => {
      const value = event.target.value;
      if (value === '__other__') {
        onChange({
          ...item,
          custom: true,
          provider: filterProvider ?? item.provider ?? 'openai',
          model: inSelect ? '' : item.model,
        });
        return;
      }
      const match =
        catalogModels.find((entry) => entry.model === value) ??
        existingExtras.find((entry) => entry.model === value);
      const nextProvider = match?.provider ?? item.provider;
      const allowed = rmEffortsFor(nextProvider, value, pay, rolesData, null);
      const nextEffort = allowed.includes(item.effort) ? item.effort : (allowed.at(-1) ?? 'high');
      onChange({ provider: nextProvider, model: value, effort: nextEffort, custom: false });
    },
  });

  const providerGroups = filterProvider
    ? RM_PROVIDERS.filter(([id]) => id === filterProvider)
    : RM_PROVIDERS;
  for (const [providerId, label] of providerGroups) {
    const groupModels = catalogModels.filter((entry) => entry.provider === providerId);
    if (groupModels.length === 0) continue;
    modelSelect.append(
      h(
        'optgroup',
        { label },
        groupModels.map((entry) =>
          h(
            'option',
            { value: entry.model, selected: selectValue === entry.model },
            `${entry.model} ($${entry.inputPerMillion}/$${entry.outputPerMillion})`,
          ),
        ),
      ),
    );
  }
  if (existingExtras.length > 0) {
    modelSelect.append(
      h(
        'optgroup',
        { label: 'Already in file (cost unknown)' },
        existingExtras.map((entry) =>
          h('option', { value: entry.model, selected: selectValue === entry.model }, entry.model),
        ),
      ),
    );
  }
  modelSelect.append(
    h('option', { value: '__other__', selected: selectValue === '__other__' }, 'Other model…'),
  );

  const efforts = rmEffortsFor(item.provider, item.model, pay, rolesData, item.effort);
  const effortSelect = h(
    'select',
    {
      class: 'tx-input ui-rm-effort-select',
      'aria-label': `Effort for choice ${index + 1}`,
      onchange: (event) => onChange({ ...item, effort: event.target.value }),
    },
    efforts.map((effort) =>
      h('option', { value: effort, selected: effort === item.effort }, effort),
    ),
  );

  const customControls =
    selectValue === '__other__'
      ? h(
          'div',
          { class: 'ui-rm-custom-row' },
          filterProvider
            ? null
            : h(
                'select',
                {
                  class: 'tx-input ui-rm-provider-select',
                  'aria-label': `Provider for custom model ${index + 1}`,
                  onchange: (event) => {
                    const nextProvider = event.target.value;
                    const allowed = rmEffortsFor(nextProvider, item.model, pay, rolesData, null);
                    onChange({
                      ...item,
                      provider: nextProvider,
                      effort: allowed.includes(item.effort) ? item.effort : 'high',
                    });
                  },
                },
                RM_PROVIDERS.map(([id, label]) =>
                  h('option', { value: id, selected: id === item.provider }, label),
                ),
              ),
          h('input', {
            class: 'tx-input ui-rm-model-input',
            type: 'text',
            value: item.model,
            placeholder:
              item.provider === 'anthropic'
                ? 'e.g. claude-example-6'
                : item.provider === 'google'
                  ? 'e.g. gemini-example'
                  : 'e.g. gpt-example',
            'aria-label': `Custom model name for choice ${index + 1}`,
            oninput: (event) =>
              onChange({ ...item, custom: true, model: event.target.value.trim() }),
          }),
          rmState('tx-warn', '!', 'Cost unknown'),
        )
      : !catalogNames.has(item.model)
        ? h('div', { class: 'ui-rm-custom-row' }, rmState('tx-warn', '!', 'Cost unknown'))
        : null;

  const actions = h(
    'div',
    { class: 'ui-rm-row-actions' },
    onMove
      ? [
          h(
            'button',
            {
              class: 'tx-btn ui-rm-icon-btn',
              type: 'button',
              disabled: index === 0,
              'aria-label': `Move choice ${index + 1} up`,
              onclick: () => onMove(index, index - 1),
            },
            '↑',
          ),
          h(
            'button',
            {
              class: 'tx-btn ui-rm-icon-btn',
              type: 'button',
              disabled: index === total - 1,
              'aria-label': `Move choice ${index + 1} down`,
              onclick: () => onMove(index, index + 1),
            },
            '↓',
          ),
        ]
      : null,
    canRemove
      ? h(
          'button',
          {
            class: 'tx-btn ui-rm-icon-btn',
            type: 'button',
            'aria-label': `Remove choice ${index + 1}`,
            onclick: () => onRemove(index),
          },
          'Remove',
        )
      : null,
  );

  return h(
    'div',
    { class: 'ui-rm-picker-row' },
    h(
      'div',
      { class: 'ui-rm-picker-main' },
      h('span', { class: 'ui-rm-rank' }, `${index + 1}.`),
      modelSelect,
      effortSelect,
      actions,
    ),
    customControls,
  );
}

function rmStrip(report) {
  const { inEffect, workingFolder } = report;
  const branch = inEffect.branch ?? 'main branch';
  const mainBody =
    inEffect.state === 'read'
      ? [
          rmState('tx-ok', '✓', RM_SETUPS[inEffect.matrix.setup] ?? inEffect.matrix.setup),
          sub(
            inEffect.commit ? [code(inEffect.commit.slice(0, 12)), ' · as last fetched · '] : '',
            `schema v${inEffect.matrix.schemaVersion}`,
          ),
        ]
      : [
          rmState(
            inEffect.state === 'refused' ? 'tx-error' : 'tx-warn',
            inEffect.state === 'refused' ? '×' : '!',
            inEffect.state === 'missing'
              ? 'Not on main yet'
              : inEffect.state === 'refused'
                ? 'Refused'
                : 'Unknown',
          ),
          sub(inEffect.cause),
        ];

  let workBody;
  if (workingFolder.state === 'read') {
    if (inEffect.state === 'read' && workingFolder.rolesDiffer === false) {
      workBody = [
        rmState('tx-ok', '✓', 'Same roles as main'),
        sub(
          code(workingFolder.fingerprint),
          workingFolder.differs ? ' · other sections in file differ' : ' · identical file',
        ),
      ];
    } else if (inEffect.state === 'read' && workingFolder.rolesDiffer === true) {
      workBody = [
        rmState('tx-warn', '!', 'Differs from main — not in effect yet'),
        sub(
          RM_SETUPS[workingFolder.matrix.setup] ?? workingFolder.matrix.setup,
          ' · ',
          code(workingFolder.fingerprint),
        ),
      ];
    } else {
      workBody = [
        rmState('tx-warn', '!', 'Not on main yet'),
        sub(
          RM_SETUPS[workingFolder.matrix.setup] ?? workingFolder.matrix.setup,
          ' · ',
          code(workingFolder.fingerprint),
        ),
      ];
    }
  } else {
    workBody = [
      rmState(
        workingFolder.state === 'refused' ? 'tx-error' : 'tx-warn',
        workingFolder.state === 'refused' ? '×' : '!',
        workingFolder.state === 'missing' ? 'Missing' : 'Refused',
      ),
      sub(workingFolder.cause),
    ];
  }

  return h(
    'section',
    { class: 'tx-panel tx-pad ui-rm-strip', 'aria-label': 'State of role settings' },
    h(
      'dl',
      { class: 'ui-rm-status-list' },
      h('div', null, h('dt', null, `In effect on ${branch}`), h('dd', null, mainBody)),
      h('div', null, h('dt', null, 'In working folder'), h('dd', null, workBody)),
    ),
  );
}

function rmHintsSection(report) {
  const { inEffect, workingFolder } = report;
  const items = [];
  if (workingFolder.state !== 'read') {
    items.push(
      rmHintNote(
        {
          level: workingFolder.state === 'refused' ? 'blocking' : 'warning',
          code: workingFolder.code,
          cause: workingFolder.cause,
          next: workingFolder.next,
        },
        'Working folder',
      ),
    );
  }
  if (inEffect.state !== 'read' && inEffect.state !== 'unknown') {
    items.push(
      rmHintNote(
        {
          level: inEffect.state === 'refused' ? 'blocking' : 'info',
          code: inEffect.code,
          cause: inEffect.cause,
          next: inEffect.next,
        },
        inEffect.branch ?? 'Main branch',
      ),
    );
  }
  const workHints = workingFolder.state === 'read' ? workingFolder.matrix.hints : [];
  const mainHints = inEffect.state === 'read' ? inEffect.matrix.hints : [];
  const label = workingFolder.rolesDiffer === true ? 'Working folder' : null;
  for (const hint of workHints) items.push(rmHintNote(hint, label));
  if (workingFolder.rolesDiffer === true && mainHints.length > 0) {
    const seen = new Set(workHints.map((item) => JSON.stringify(item)));
    for (const hint of mainHints) {
      if (!seen.has(JSON.stringify(hint)))
        items.push(rmHintNote(hint, inEffect.branch ?? 'Main branch'));
    }
  } else if (workingFolder.state !== 'read') {
    for (const hint of mainHints) items.push(rmHintNote(hint, inEffect.branch ?? 'Main branch'));
  }
  if (items.length === 0) return null;
  return h('section', { class: 'ui-rm-hints', 'aria-label': 'Hints' }, items);
}

/** Interactive setup chooser (`temrax roles apply … --expect`). Used in empty state and below matrix. */
function rmSetupChooser(rolesData, options = {}) {
  const { report, workingConfig } = rolesData;
  const { workingFolder, inEffect } = report;
  const missing = workingFolder.state === 'missing';
  const workingMatrix = workingFolder.state === 'read' ? workingFolder.matrix : null;
  const fp = workingFolder.state === 'read' ? workingFolder.fingerprint : null;
  const catalogModels = rolesData.catalog?.models ?? [];

  const currentReview = (workingMatrix?.roles ?? [])
    .filter((entry) => entry.duty === 'review' && entry.required !== null)
    .map((entry) => ({
      provider: entry.provider,
      model: entry.model,
      effort: entry.effort,
      custom: !catalogModels.some((m) => m.model === entry.model),
    }));
  const currentQa = (workingMatrix?.roles ?? []).find(
    (entry) => entry.duty === 'qa' && entry.required !== null,
  );
  const initialSetup = options.empty
    ? 'review'
    : workingMatrix?.setup === 'review-and-qa'
      ? 'review-and-qa'
      : workingMatrix?.setup === 'review'
        ? 'review'
        : 'verify';
  const initialScopePaths =
    workingConfig && Array.isArray(workingConfig.scope) ? workingConfig.scope.join(', ') : '';

  const state = {
    setup: initialSetup,
    writers: workingConfig?.writers?.length > 0 ? [...workingConfig.writers] : ['claude'],
    customReviewers: false,
    reviewers:
      currentReview.length > 0
        ? currentReview
        : [{ provider: 'openai', model: 'gpt-6.1-sol', effort: 'xhigh', custom: false }],
    customQa: false,
    qa: currentQa
      ? {
          provider: currentQa.provider,
          model: currentQa.model,
          effort: currentQa.effort,
          custom: !catalogModels.some((m) => m.model === currentQa.model),
        }
      : { provider: 'anthropic', model: 'claude-fable-5-2', effort: 'high', custom: false },
    scopeKind: initialScopePaths ? 'paths' : 'repository',
    scopePaths: initialScopePaths,
    scopeChanged: false,
    pay:
      workingMatrix && workingMatrix.setup !== 'verify' && workingConfig?.route === 'api-first'
        ? 'api'
        : 'subscription',
  };

  const body = h('div', { class: 'ui-rm-chooser' });

  function render() {
    const setupName = options.empty ? 'rm-empty-setup' : 'rm-panel-setup';
    const setupCards = h(
      'fieldset',
      { class: 'ui-rm-opts' },
      h('legend', null, options.empty ? 'Three setups to choose from' : 'Setup'),
      RM_SETUP_CARDS.map(([id, title, description]) =>
        h(
          'label',
          { class: 'ui-rm-opt' },
          h('input', {
            type: 'radio',
            name: setupName,
            value: id,
            checked: state.setup === id,
            onchange: () => {
              state.setup = id;
              render();
            },
          }),
          h('strong', null, title),
          h('span', { class: 'ui-rm-opt-desc' }, description),
        ),
      ),
    );

    const details = [];
    if (state.setup !== 'verify') {
      details.push(
        h(
          'fieldset',
          { class: 'ui-rm-group' },
          h('legend', null, 'Who writes here'),
          h(
            'div',
            { class: 'ui-rm-checks' },
            RM_WRITER_LIST.map(({ writer, client }) =>
              h(
                'label',
                { class: 'ui-rm-check' },
                h('input', {
                  type: 'checkbox',
                  value: writer,
                  checked: state.writers.includes(writer),
                  onchange: (event) => {
                    if (event.target.checked) {
                      if (!state.writers.includes(writer)) state.writers.push(writer);
                    } else if (state.writers.length > 1) {
                      state.writers = state.writers.filter((item) => item !== writer);
                    }
                    render();
                  },
                }),
                client,
              ),
            ),
          ),
        ),
      );

      const reviewerSection = h(
        'fieldset',
        { class: 'ui-rm-group' },
        h('legend', null, 'Reviewer models'),
        h(
          'label',
          { class: 'ui-rm-check' },
          h('input', {
            type: 'checkbox',
            checked: state.customReviewers,
            onchange: (event) => {
              state.customReviewers = event.target.checked;
              render();
            },
          }),
          'Choose specific reviewer models (otherwise Temrax suggests cross-family defaults)',
        ),
        state.customReviewers
          ? [
              h(
                'div',
                { class: 'ui-rm-picker-list' },
                state.reviewers.map((item, index) =>
                  rmModelRowControl(item, index, state.reviewers.length, {
                    rolesData,
                    pay: state.pay,
                    filterProvider: null,
                    canRemove: state.reviewers.length > 1,
                    onChange: (next) => {
                      state.reviewers[index] = next;
                      render();
                    },
                    onMove: (from, to) => {
                      const [moved] = state.reviewers.splice(from, 1);
                      state.reviewers.splice(to, 0, moved);
                      render();
                    },
                    onRemove: (at) => {
                      state.reviewers.splice(at, 1);
                      render();
                    },
                  }),
                ),
              ),
              h(
                'button',
                {
                  class: 'tx-btn',
                  type: 'button',
                  onclick: () => {
                    state.reviewers.push({
                      provider: 'anthropic',
                      model: 'claude-opus-5-5',
                      effort: 'high',
                      custom: false,
                    });
                    render();
                  },
                },
                '+ Add fallback reviewer',
              ),
            ]
          : null,
      );
      details.push(reviewerSection);

      if (state.setup === 'review-and-qa') {
        details.push(
          h(
            'fieldset',
            { class: 'ui-rm-group' },
            h('legend', null, 'QA engineer model (Anthropic)'),
            h(
              'label',
              { class: 'ui-rm-check' },
              h('input', {
                type: 'checkbox',
                checked: state.customQa,
                onchange: (event) => {
                  state.customQa = event.target.checked;
                  render();
                },
              }),
              'Choose specific QA model (otherwise claude-fable-5-2:high)',
            ),
            state.customQa
              ? rmModelRowControl(state.qa, 0, 1, {
                  rolesData,
                  pay: state.pay,
                  filterProvider: 'anthropic',
                  canRemove: false,
                  onChange: (next) => {
                    state.qa = next;
                    render();
                  },
                })
              : null,
          ),
        );
      }

      const scopeName = options.empty ? 'rm-empty-scope' : 'rm-panel-scope';
      const payName = options.empty ? 'rm-empty-pay' : 'rm-panel-pay';
      details.push(
        h(
          'div',
          { class: 'ui-rm-two-col' },
          h(
            'fieldset',
            { class: 'ui-rm-group' },
            h('legend', null, 'Scope'),
            h(
              'div',
              { class: 'ui-rm-checks' },
              h(
                'label',
                { class: 'ui-rm-check' },
                h('input', {
                  type: 'radio',
                  name: scopeName,
                  checked: state.scopeKind === 'repository',
                  onchange: () => {
                    state.scopeKind = 'repository';
                    state.scopeChanged = Boolean(initialScopePaths);
                    render();
                  },
                }),
                'Whole repository',
              ),
              h(
                'label',
                { class: 'ui-rm-check' },
                h('input', {
                  type: 'radio',
                  name: scopeName,
                  checked: state.scopeKind === 'paths',
                  onchange: () => {
                    state.scopeKind = 'paths';
                    state.scopeChanged = true;
                    render();
                  },
                }),
                'Selected paths',
              ),
            ),
            state.scopeKind === 'paths'
              ? h('input', {
                  class: 'tx-input ui-rm-scope-input',
                  type: 'text',
                  value: state.scopePaths,
                  placeholder: 'src/, packages/core/',
                  'aria-label': 'Reviewed paths, comma separated',
                  oninput: (event) => {
                    state.scopePaths = event.target.value;
                    updateCommandOnly();
                  },
                })
              : null,
          ),
          h(
            'fieldset',
            { class: 'ui-rm-group' },
            h('legend', null, 'Payment'),
            h(
              'div',
              { class: 'ui-rm-checks' },
              h(
                'label',
                { class: 'ui-rm-check' },
                h('input', {
                  type: 'radio',
                  name: payName,
                  checked: state.pay === 'subscription',
                  onchange: () => {
                    state.pay = 'subscription';
                    render();
                  },
                }),
                'Subscription',
              ),
              h(
                'label',
                { class: 'ui-rm-check' },
                h('input', {
                  type: 'radio',
                  name: payName,
                  checked: state.pay === 'api',
                  onchange: () => {
                    state.pay = 'api';
                    render();
                  },
                }),
                'API key',
              ),
            ),
          ),
        ),
      );
    }

    const outputBox = h('div', { class: 'ui-rm-setup-cmd' });
    function updateCommandOnly() {
      const notices = missing
        ? []
        : rmApplyNotices(state, workingMatrix, workingConfig, catalogModels);
      const cmd = missing ? 'temrax init' : rmBuildApplyCommand(state, fp);
      const incomplete =
        !missing &&
        state.setup !== 'verify' &&
        ((state.customReviewers && state.reviewers.some((item) => !item.model)) ||
          (state.setup === 'review-and-qa' && state.customQa && !state.qa.model));
      const noticeNode = rmNoticeBlocks(notices);
      const children = [
        noticeNode,
        ...(incomplete
          ? [
              h(
                'p',
                { class: 'tx-muted', role: 'alert' },
                'Enter a model name to generate the command.',
              ),
            ]
          : [
              muted(
                missing
                  ? 'Run temrax init first, then apply a setup:'
                  : 'Copy and run in your project folder:',
              ),
              command(cmd),
              missing ? null : rmDeliveryBlock(inEffect),
            ]),
      ].filter(Boolean);
      outputBox.replaceChildren(...children);
    }
    updateCommandOnly();

    body.replaceChildren(setupCards, ...details, outputBox);
  }

  render();
  return body;
}

function rmEmptyPanel(rolesData) {
  const missing = rolesData.report.workingFolder.state === 'missing';
  return h(
    'section',
    { class: 'tx-panel tx-pad ui-rm-empty', 'aria-labelledby': 'rm-no-roles' },
    h('h2', { id: 'rm-no-roles' }, 'No roles configured yet'),
    h(
      'p',
      null,
      missing
        ? 'This folder has no temrax.config.json yet. Run temrax init to start with Verify only, or choose a setup below.'
        : 'Verify only: tests and the merge gate decide on every change, and no model reviews changes or writes a QA plan.',
    ),
    rmSetupChooser(rolesData, { empty: true }),
  );
}

function rmSetupPanel(rolesData) {
  const { report, workingConfig } = rolesData;
  if (report.workingFolder.state !== 'read') return null;
  if (workingConfig?.exceedsSetups) {
    return h(
      'section',
      { class: 'tx-panel tx-pad ui-rm-setup-note', 'aria-labelledby': 'rm-setup-note-title' },
      h('h2', { id: 'rm-setup-note-title' }, 'Overall setup'),
      muted(
        'This file configures more than one review or QA role, which no single template covers. Change any cell directly in the Role matrix above.',
      ),
    );
  }
  return h(
    'details',
    { class: 'tx-panel ui-rm-setup-details' },
    h(
      'summary',
      { class: 'tx-pad ui-rm-setup-summary' },
      'Choose a setup (verify, review, review and QA)',
    ),
    h('div', { class: 'tx-pad ui-rm-setup-body' }, rmSetupChooser(rolesData, { empty: false })),
  );
}

/** Interactive whole Role matrix with inline cell editor, Add role, pending summary, and ONE copyable command. */
function rmMatrixPanel(rolesData) {
  const { report, workingConfig } = rolesData;
  const { inEffect, workingFolder } = report;
  const workRows = workingFolder.state === 'read' ? workingFolder.matrix.matrix : [];
  const mainRows = inEffect.state === 'read' ? inEffect.matrix.matrix : [];
  if (workRows.length === 0 && mainRows.length === 0) return null;

  const canEdit = workingFolder.state === 'read';
  const bothRead = inEffect.state === 'read' && workingFolder.state === 'read';
  const branchLabel = inEffect.branch ? `On ${inEffect.branch}` : 'On main';
  const workMap = new Map(workRows.map((row) => [row.role, row.set]));
  const mainMap = new Map(mainRows.map((row) => [row.role, row.set]));
  const catalogModels = rolesData.catalog?.models ?? [];
  const existingModels = workingConfig?.existingModels ?? [];
  const pay = workingConfig?.route === 'api-first' ? 'api' : 'subscription';

  const pendingEdits = new Map();
  let editor = null;

  const section = h('section', { class: 'tx-panel', 'aria-labelledby': 'rm-matrix-title' });
  const tableRegion = h('div', {
    class: 'tx-scroll ui-whole',
    role: 'region',
    'aria-label': 'Role matrix',
    tabindex: 0,
  });
  const editorRegion = h('div', { class: 'ui-rm-editor-host' });
  const pendingRegion = h('div', { class: 'ui-rm-pending-host' });

  function defaultModelFor(starter) {
    if (starter === 'claude-code')
      return { provider: 'anthropic', model: 'claude-opus-5-6', effort: 'high', custom: false };
    if (starter === 'codex')
      return { provider: 'openai', model: 'gpt-6.3-astra', effort: 'high', custom: false };
    if (starter === 'antigravity')
      return { provider: 'google', model: 'gemini-4-neon', effort: 'high', custom: false };
    return { provider: 'openai', model: 'gpt-6.1-sol', effort: 'xhigh', custom: false };
  }

  function effectiveChoice(role, starter) {
    const key = `${role}@${starter}`;
    if (pendingEdits.has(key)) {
      const staged = pendingEdits.get(key);
      if (staged.remove) return null;
      return {
        callerModel: staged.callerModel,
        profiles: staged.models.map((item) => ({
          id: '',
          provider: item.provider,
          family: RM_PROVIDER_FAMILY[item.provider] ?? item.provider,
          model: item.model,
          effort: item.effort,
        })),
      };
    }
    return workMap.get(role)?.[starter] ?? null;
  }

  function roleKind(role) {
    if (effectiveChoice(role, 'temrax')) return 'temrax';
    for (const [id] of RM_STARTERS) {
      if (id !== 'temrax' && effectiveChoice(role, id)) return 'client';
    }
    if (workMap.get(role)?.temrax || mainMap.get(role)?.temrax) return 'temrax';
    return 'client';
  }

  function openEditor(mode, role, starter) {
    const current = mode === 'edit' ? effectiveChoice(role, starter) : null;
    const catalogNames = new Set(catalogModels.map((entry) => entry.model));
    const models =
      current && current.profiles.length > 0
        ? current.profiles.map((profile) => ({
            provider: profile.provider,
            model: profile.model,
            effort: profile.effort,
            custom: !catalogNames.has(profile.model),
          }))
        : current?.callerModel
          ? []
          : [defaultModelFor(starter)];
    editor = {
      mode,
      role,
      starter,
      callerModel: Boolean(current?.callerModel),
      models,
      hasOriginal: Boolean(workMap.get(role)?.[starter]),
      error: null,
    };
    renderAll();
    const heading = editorRegion.querySelector('h3');
    if (heading) heading.focus();
  }

  function validateAndKeep() {
    const role = editor.role.trim();
    if (!RM_ROLE_ID.test(role)) {
      editor.error = 'Role name must start with a lowercase letter and use only a-z, 0-9, - or _.';
      renderEditor();
      return;
    }
    const starter = editor.starter;
    const oppositeConflict =
      starter === 'temrax'
        ? RM_STARTERS.some(([id]) => id !== 'temrax' && effectiveChoice(role, id))
        : Boolean(effectiveChoice(role, 'temrax'));
    if (oppositeConflict) {
      editor.error =
        starter === 'temrax'
          ? `${role} is currently a client role. Remove its client cells first or edit it under a client.`
          : `${role} is started by Temrax. Edit it under Started by Temrax instead.`;
      renderEditor();
      return;
    }
    if (!editor.callerModel && editor.models.length === 0) {
      editor.error = 'Choose at least one model (or enable "Model of the caller").';
      renderEditor();
      return;
    }
    if (editor.models.some((item) => !item.model)) {
      editor.error = 'Enter a name for every custom model row, or remove the empty row.';
      renderEditor();
      return;
    }
    const specs = editor.models.map((item) => `${item.provider}/${item.model}:${item.effort}`);
    if (new Set(specs).size < specs.length) {
      editor.error = 'Each model and effort combination may appear only once in a cell.';
      renderEditor();
      return;
    }

    const key = `${role}@${starter}`;
    const nextEdit = {
      role,
      starter,
      remove: false,
      callerModel: starter !== 'temrax' && editor.callerModel,
      models: editor.models.map(({ provider, model, effort }) => ({ provider, model, effort })),
    };
    const original = workMap.get(role)?.[starter] ?? null;
    const candidateChoice = {
      callerModel: nextEdit.callerModel,
      profiles: nextEdit.models.map((item) => ({
        provider: item.provider,
        model: item.model,
        effort: item.effort,
      })),
    };
    if (rmChoiceKey(original) === rmChoiceKey(candidateChoice)) {
      pendingEdits.delete(key);
    } else {
      pendingEdits.set(key, nextEdit);
    }
    editor = null;
    renderAll();
  }

  function stageRemove() {
    const key = `${editor.role}@${editor.starter}`;
    if (workMap.get(editor.role)?.[editor.starter]) {
      pendingEdits.set(key, {
        role: editor.role,
        starter: editor.starter,
        remove: true,
        callerModel: false,
        models: [],
      });
    } else {
      pendingEdits.delete(key);
    }
    editor = null;
    renderAll();
  }

  function renderTable() {
    const roleOrder = [...workRows.map((row) => row.role)];
    for (const row of mainRows) if (!roleOrder.includes(row.role)) roleOrder.push(row.role);
    for (const edit of pendingEdits.values()) {
      if (!roleOrder.includes(edit.role)) roleOrder.push(edit.role);
    }
    const starters = canEdit
      ? RM_STARTERS
      : RM_STARTERS.filter(([id]) =>
          roleOrder.some((role) => workMap.get(role)?.[id] || mainMap.get(role)?.[id]),
        );

    const headCells = [
      h('th', { scope: 'col' }, 'Role'),
      ...starters.map(([, label]) => h('th', { scope: 'col' }, label)),
    ];

    const bodyRows = roleOrder.map((role) => {
      const workSet = workMap.get(role) ?? {};
      const mainSet = mainMap.get(role) ?? {};
      const kind = roleKind(role);
      return h(
        'tr',
        null,
        h('th', { scope: 'row' }, role),
        starters.map(([starterId, starterLabel]) => {
          const key = `${role}@${starterId}`;
          const staged = pendingEdits.get(key) ?? null;
          const w = staged ? effectiveChoice(role, starterId) : workSet[starterId];
          const m = mainSet[starterId];
          const differs = !staged && bothRead && rmChoiceKey(w) !== rmChoiceKey(m);
          const isEditing =
            editor &&
            editor.mode === 'edit' &&
            editor.role === role &&
            editor.starter === starterId;
          const compatible = (kind === 'temrax') === (starterId === 'temrax');

          let bodyNode;
          if (staged) {
            bodyNode = h(
              'div',
              { class: 'ui-rm-cell-staged' },
              h('span', { class: 'ui-rm-diff-label ui-rm-diff-working' }, 'Pending change'),
              staged.remove ? h('span', { class: 'tx-muted' }, 'Remove') : rmChoiceContent(w),
            );
          } else if (differs) {
            bodyNode = rmDiffCell(w, m, branchLabel);
          } else {
            const active = workingFolder.state === 'read' ? w : m;
            bodyNode = rmChoiceContent(active);
          }

          let actionBtn = null;
          if (canEdit && (w || staged || compatible)) {
            const hasValue = Boolean(w || staged);
            actionBtn = h(
              'button',
              {
                class: `ui-rm-cell-btn${hasValue ? '' : ' ui-rm-cell-add'}`,
                type: 'button',
                'aria-label': `${hasValue ? 'Edit' : 'Set'} ${role} for ${starterLabel}`,
                onclick: () => openEditor('edit', role, starterId),
              },
              hasValue ? 'Edit' : '+',
            );
          }

          const cellClasses = [
            differs ? 'ui-rm-cell-diff' : '',
            staged ? 'ui-rm-cell-pending' : '',
            isEditing ? 'ui-rm-cell-editing' : '',
          ]
            .filter(Boolean)
            .join(' ');

          return h(
            'td',
            cellClasses ? { class: cellClasses } : null,
            h('div', { class: 'ui-rm-cell-wrap' }, bodyNode, actionBtn),
          );
        }),
      );
    });

    tableRegion.replaceChildren(
      h(
        'table',
        { class: 'tx-table ui-table ui-rm-matrix' },
        h('caption', { class: 'tx-sr' }, 'Role matrix'),
        h('thead', null, h('tr', null, headCells)),
        h('tbody', null, bodyRows),
      ),
    );
  }

  function renderEditor() {
    if (!editor) {
      editorRegion.replaceChildren();
      return;
    }
    const title =
      editor.mode === 'add'
        ? 'Add role'
        : `Edit ${editor.role} · ${RM_STARTER_LABEL[editor.starter] ?? editor.starter}`;
    const addFields =
      editor.mode === 'add'
        ? h(
            'div',
            { class: 'ui-rm-editor-add-fields' },
            h(
              'label',
              { class: 'tx-field' },
              h('span', null, 'Role name'),
              h('input', {
                class: 'tx-input',
                type: 'text',
                value: editor.role,
                placeholder: 'e.g. reviewer-docs or helper',
                oninput: (event) => {
                  editor.role = event.target.value;
                  editor.error = null;
                },
              }),
            ),
            h(
              'label',
              { class: 'tx-field' },
              h('span', null, 'Started by'),
              h(
                'select',
                {
                  class: 'tx-input',
                  onchange: (event) => {
                    editor.starter = event.target.value;
                    if (editor.starter === 'temrax') editor.callerModel = false;
                    editor.error = null;
                    renderEditor();
                  },
                },
                RM_STARTERS.map(([id, label]) =>
                  h('option', { value: id, selected: id === editor.starter }, label),
                ),
              ),
            ),
          )
        : null;

    const callerField =
      editor.starter !== 'temrax'
        ? h(
            'label',
            { class: 'ui-rm-check' },
            h('input', {
              type: 'checkbox',
              checked: editor.callerModel,
              onchange: (event) => {
                editor.callerModel = event.target.checked;
                editor.error = null;
                renderEditor();
              },
            }),
            'Try model of the caller first (before the fallback models below)',
          )
        : null;

    const rows = h(
      'div',
      { class: 'ui-rm-picker-list' },
      editor.models.map((item, index) =>
        rmModelRowControl(item, index, editor.models.length, {
          rolesData,
          pay,
          filterProvider: null,
          canRemove: editor.callerModel || editor.models.length > 1,
          onChange: (next) => {
            editor.models[index] = next;
            editor.error = null;
            renderEditor();
          },
          onMove: (from, to) => {
            const [moved] = editor.models.splice(from, 1);
            editor.models.splice(to, 0, moved);
            editor.error = null;
            renderEditor();
          },
          onRemove: (at) => {
            editor.models.splice(at, 1);
            editor.error = null;
            renderEditor();
          },
        }),
      ),
    );

    const drawer = h(
      'div',
      {
        class: 'tx-pad ui-rm-editor',
        role: 'region',
        'aria-label': title,
        onkeydown: (event) => {
          if (event.key === 'Escape') {
            editor = null;
            renderAll();
          }
        },
      },
      h(
        'div',
        { class: 'ui-rm-editor-head' },
        h('h3', { tabindex: -1 }, title),
        h(
          'button',
          {
            class: 'tx-btn',
            type: 'button',
            onclick: () => {
              editor = null;
              renderAll();
            },
          },
          'Close',
        ),
      ),
      addFields,
      callerField,
      rows,
      h(
        'div',
        { class: 'tx-row ui-rm-editor-bar' },
        h(
          'button',
          {
            class: 'tx-btn',
            type: 'button',
            onclick: () => {
              editor.models.push(defaultModelFor(editor.starter));
              editor.error = null;
              renderEditor();
            },
          },
          '+ Add fallback',
        ),
      ),
      editor.error ? h('p', { class: 'tx-note tx-error', role: 'alert' }, editor.error) : null,
      h(
        'div',
        { class: 'tx-row ui-rm-editor-actions' },
        h(
          'button',
          { class: 'tx-btn ui-rm-btn-primary', type: 'button', onclick: validateAndKeep },
          'Keep change',
        ),
        editor.mode === 'edit' &&
          (editor.hasOriginal || pendingEdits.has(`${editor.role}@${editor.starter}`))
          ? h('button', { class: 'tx-btn', type: 'button', onclick: stageRemove }, 'Remove cell')
          : null,
        h(
          'button',
          {
            class: 'tx-btn',
            type: 'button',
            onclick: () => {
              editor = null;
              renderAll();
            },
          },
          'Cancel',
        ),
      ),
    );
    editorRegion.replaceChildren(drawer);
  }

  function renderPending() {
    if (pendingEdits.size === 0) {
      pendingRegion.replaceChildren();
      return;
    }
    const edits = [...pendingEdits.values()];
    const cmd = rmBuildSetCommand(edits, workingFolder.fingerprint, catalogModels, existingModels);
    const notices = rmSetNotices(edits, workingFolder.matrix, catalogModels);

    const summaryItems = edits.map((edit) => {
      const key = `${edit.role}@${edit.starter}`;
      const before = workMap.get(edit.role)?.[edit.starter] ?? null;
      const starterName = RM_STARTER_LABEL[edit.starter] ?? edit.starter;
      const afterText = edit.remove
        ? 'remove cell'
        : rmChoiceSummaryText({
            callerModel: edit.callerModel,
            profiles: edit.models,
          });
      const beforeText = before ? ` (was ${rmChoiceSummaryText(before)})` : ' (new)';
      return h(
        'li',
        { class: 'ui-rm-pending-item' },
        h(
          'span',
          null,
          h('strong', null, edit.role),
          ` (${starterName}): `,
          afterText,
          h('span', { class: 'tx-muted' }, beforeText),
        ),
        h(
          'button',
          {
            class: 'ui-rm-cell-btn',
            type: 'button',
            'aria-label': `Undo change to ${edit.role} for ${starterName}`,
            onclick: () => {
              pendingEdits.delete(key);
              renderAll();
            },
          },
          'Undo',
        ),
      );
    });

    pendingRegion.replaceChildren(
      h(
        'div',
        { class: 'tx-pad ui-rm-pending', role: 'region', 'aria-label': 'Pending changes' },
        h(
          'div',
          { class: 'ui-rm-editor-head' },
          h('h3', null, `Pending changes (${edits.length})`),
          h(
            'button',
            {
              class: 'tx-btn',
              type: 'button',
              onclick: () => {
                pendingEdits.clear();
                renderAll();
              },
            },
            'Clear all',
          ),
        ),
        h('ul', { class: 'ui-rm-pending-list' }, summaryItems),
        rmNoticeBlocks(notices),
        h(
          'div',
          { class: 'ui-rm-setup-cmd' },
          muted('Copy and run in your project folder to apply all pending changes in one write:'),
          command(cmd),
          rmDeliveryBlock(inEffect),
        ),
      ),
    );
  }

  function renderAll() {
    renderTable();
    renderEditor();
    renderPending();
  }

  const header = h(
    'div',
    { class: 'tx-pad ui-head ui-rm-head-bar' },
    h(
      'div',
      null,
      h('h2', { id: 'rm-matrix-title' }, 'Role matrix'),
      muted(
        bothRead && workingFolder.rolesDiffer
          ? `Showing working folder alongside ${inEffect.branch ?? 'main'}. Cells that differ show both.`
          : 'Every role configured in temrax.config.json, with first choice and fallbacks in order.',
      ),
    ),
    canEdit
      ? h(
          'button',
          {
            class: 'tx-btn',
            type: 'button',
            onclick: () => openEditor('add', '', 'claude-code'),
          },
          '+ Add role',
        )
      : null,
  );

  renderAll();
  section.append(
    header,
    tableRegion,
    editorRegion,
    pendingRegion,
    h(
      'div',
      { class: 'tx-pad ui-end' },
      muted(
        'What stands under a client is what this project wants there. Temrax neither starts nor checks it.',
      ),
    ),
  );
  return section;
}

function rmPairingsPanel(matrix) {
  if (!matrix || matrix.pairings.length === 0) return null;
  const several = new Set(matrix.pairings.map((p) => p.role)).size > 1;
  const roleByProfile = (role, profileId) =>
    matrix.roles.find((entry) => entry.role === role && entry.id === profileId) ?? null;

  const head = [
    h('th', { scope: 'col' }, 'Written by'),
    h('th', { scope: 'col' }, 'Reviewed by'),
    h('th', { scope: 'col' }, 'If unavailable'),
    ...(several ? [h('th', { scope: 'col' }, 'Role')] : []),
    h('th', { scope: 'col' }, 'On this computer'),
  ];

  const rows = matrix.pairings.map((pairing) => {
    const authorLabel = `${pairing.author.client ?? 'Another client'} (${pairing.author.model ?? pairing.author.family})`;
    const reviewerCell =
      pairing.code === null && pairing.reviewer
        ? h('div', { class: 'ui-rm-primary' }, setup(pairing.reviewer))
        : [rmState('tx-error', '×', 'Nobody'), pairing.code ? sub(code(pairing.code)) : null];
    const fallbackCell =
      pairing.code === null && pairing.fallback
        ? h('div', { class: 'ui-rm-primary' }, setup(pairing.fallback))
        : nothing();
    const roleEntry = pairing.reviewer ? roleByProfile(pairing.role, pairing.reviewer.id) : null;
    const readyCell =
      pairing.code !== null
        ? rmState('tx-error', '×', 'Blocked')
        : roleEntry
          ? [
              rmAccessBadge(roleEntry.access),
              sub(roleEntry.access.payments.map((p) => RM_PAYMENTS[p] ?? p).join(', then ')),
            ]
          : nothing();
    return h(
      'tr',
      null,
      h('th', { scope: 'row' }, authorLabel),
      h('td', null, reviewerCell),
      h('td', null, fallbackCell),
      ...(several ? [h('td', null, code(pairing.role))] : []),
      h('td', null, readyCell),
    );
  });

  return h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'rm-pairings-title' },
    h(
      'div',
      { class: 'tx-pad ui-head' },
      h('h2', { id: 'rm-pairings-title' }, 'Who reviews whom'),
      muted(
        'Selected by the family rule of review run: no model reviews work from its own family.',
      ),
    ),
    h(
      'div',
      {
        class: 'tx-scroll ui-whole',
        role: 'region',
        'aria-label': 'Who reviews whom',
        tabindex: 0,
      },
      h(
        'table',
        { class: 'tx-table ui-table ui-rm-pairings' },
        h('caption', { class: 'tx-sr' }, 'Who reviews whom'),
        h('thead', null, h('tr', null, head)),
        h('tbody', null, rows),
      ),
    ),
  );
}

function rmTemraxRolesPanel(matrix) {
  if (!matrix || matrix.roles.length === 0) return null;
  const grouped = new Map();
  for (const entry of matrix.roles) {
    if (!grouped.has(entry.role)) grouped.set(entry.role, []);
    grouped.get(entry.role).push(entry);
  }
  const head = [
    h('th', { scope: 'col' }, 'Role'),
    h('th', { scope: 'col' }, 'Model and effort'),
    h('th', { scope: 'col' }, 'What it does'),
    h('th', { scope: 'col' }, 'Provider and payment'),
    h('th', { scope: 'col' }, 'On this computer'),
  ];
  const rows = [...grouped.entries()].map(([role, entries]) => {
    const first = entries[0];
    const choice = { callerModel: false, profiles: entries };
    const payments = first.access.payments.map((p) => RM_PAYMENTS[p] ?? p).join(', then ');
    return h(
      'tr',
      null,
      h('th', { scope: 'row' }, role),
      h('td', null, rmChoiceContent(choice)),
      h('td', null, `${RM_DUTIES[first.duty] ?? first.duty}${rmScopeText(first)}`),
      h('td', null, rmProviderLabel(first.provider), sub(payments)),
      h('td', null, rmAccessBadge(first.access)),
    );
  });

  const { limits, shares } = matrix;
  const usesApi = matrix.roles.some((entry) => entry.access.payments[0] === 'api');
  const limitSummary =
    `Each job: at most ${Math.round(limits.timeoutMs / 60_000)} minutes` +
    (usesApi
      ? `, and over an API key ${limits.maxBudgetUsd} USD (${limits.budgetPolicy === 'warn' ? 'warns' : 'stops'}).`
      : '.');

  const shareList =
    shares.length === 0
      ? muted('Data release: no provider is allowed to receive project data.')
      : h(
          'ul',
          { class: 'ui-list ui-rm-shares' },
          shares.map((share) =>
            h(
              'li',
              null,
              h('strong', null, rmProviderLabel(share.provider)),
              `: ${share.operations.join(', ')} (${share.sides.join(' and ')}`,
              share.attachments ? ', attachments allowed' : ', no attachments',
              share.withheld.length > 0 ? `, excluding ${share.withheld.join(', ')}` : '',
              ').',
            ),
          ),
        );

  return h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'rm-temrax-title' },
    h(
      'div',
      { class: 'tx-pad ui-head' },
      h('h2', { id: 'rm-temrax-title' }, 'Started by Temrax'),
      muted('Roles that Temrax invokes through the router, with payment, readiness and limits.'),
    ),
    h(
      'div',
      {
        class: 'tx-scroll ui-whole',
        role: 'region',
        'aria-label': 'Started by Temrax',
        tabindex: 0,
      },
      h(
        'table',
        { class: 'tx-table ui-table ui-rm-temrax' },
        h('caption', { class: 'tx-sr' }, 'Started by Temrax'),
        h('thead', null, h('tr', null, head)),
        h('tbody', null, rows),
      ),
    ),
    h('div', { class: 'tx-pad ui-end ui-rm-foot-stack' }, muted(limitSummary), shareList),
  );
}

function rmComputerPanel(computer) {
  const clientItems = RM_PROVIDERS.map(([, , clientName, program]) => {
    const found = Boolean(computer.clients[program]);
    return h(
      'li',
      null,
      h('span', { class: 'ui-rm-k' }, clientName),
      found ? rmState('tx-ok', '✓', 'Found') : rmState('', '–', 'Not found'),
    );
  });

  const subBody = computer.ci
    ? rmState('tx-warn', '!', 'None (CI run)')
    : computer.subscriptions.length > 0
      ? h(
          'div',
          { class: 'tx-row' },
          computer.subscriptions.map((provider) =>
            rmState('tx-ok', '✓', rmProviderLabel(provider)),
          ),
        )
      : [
          rmState('', '–', 'None allowed yet'),
          sub('Run ', code('temrax host mark-personal --subscription openai,anthropic,google')),
        ];

  const keyEntries = Object.entries(computer.keys);
  const keyBody =
    keyEntries.length === 0
      ? muted('No API keys required by the current configuration.')
      : h(
          'ul',
          { class: 'ui-rm-kv' },
          keyEntries.map(([name, state]) =>
            h(
              'li',
              null,
              code(name),
              state === 'set'
                ? rmState('tx-ok', '✓', 'Set')
                : state === 'not_set'
                  ? rmState('tx-warn', '!', 'Not set')
                  : rmState('', '○', 'Unknown (check ~/.temrax/keys.env)'),
            ),
          ),
        );

  return h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'rm-computer-title' },
    h(
      'div',
      { class: 'tx-pad ui-head' },
      h('h2', { id: 'rm-computer-title' }, 'This computer'),
      muted(
        'Readiness for roles started by Temrax. Key values are never read into or shown on this page.',
      ),
    ),
    h(
      'div',
      { class: 'tx-pad ui-rm-computer' },
      h(
        'div',
        { class: 'ui-rm-comp-col' },
        h('h3', null, 'Clients'),
        h('ul', { class: 'ui-rm-kv' }, clientItems),
        muted('Whether you are signed in is not checked.'),
      ),
      h('div', { class: 'ui-rm-comp-col' }, h('h3', null, 'Subscriptions allowed here'), subBody),
      h('div', { class: 'ui-rm-comp-col' }, h('h3', null, 'API key names'), keyBody),
    ),
  );
}

function drawRoles() {
  const head = h(
    'div',
    { class: 'tx-intro' },
    h('h1', { id: 'title', tabindex: -1 }, 'Roles'),
    standing(),
    muted(
      'Who writes, who reviews, and with which model. Temrax reads enforced settings from ',
      code('temrax.config.json'),
      ' on the main branch.',
    ),
  );
  const rolesData = DATA.roles;
  if (!rolesData || !rolesData.report) {
    return [
      head,
      note('Roles not included', [
        'This page was generated without role matrix data. Run ',
        code('temrax ui'),
        ' to refresh.',
      ]),
    ];
  }
  const { report } = rolesData;
  const active =
    report.workingFolder.state === 'read'
      ? report.workingFolder.matrix
      : report.inEffect.state === 'read'
        ? report.inEffect.matrix
        : null;
  const hasAnyRole =
    (report.workingFolder.state === 'read' &&
      (report.workingFolder.matrix.matrix.length > 0 ||
        report.workingFolder.matrix.roles.length > 0)) ||
    (report.inEffect.state === 'read' &&
      (report.inEffect.matrix.matrix.length > 0 || report.inEffect.matrix.roles.length > 0));

  return [
    head,
    rmStrip(report),
    rmHintsSection(report),
    hasAnyRole ? rmMatrixPanel(rolesData) : rmEmptyPanel(rolesData),
    hasAnyRole ? rmSetupPanel(rolesData) : null,
    hasAnyRole ? rmPairingsPanel(active) : null,
    hasAnyRole ? rmTemraxRolesPanel(active) : null,
    rmComputerPanel(report.computer),
  ];
}

if (typeof addArea === 'function') {
  addArea({
    id: 'roles',
    title: 'Roles',
    draw: drawRoles,
  });
}
