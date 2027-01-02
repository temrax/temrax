// The area "Overview" (`#/overview`, default start page) plus shared helpers for the Agents
// (`#/agents`) and Smart API Router (`#/router`) areas. Every value becomes a text node or
// attribute via `h(...)` from `parts.js`, never raw markup. The page never writes or sends
// anything.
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

function agImageCheckerOf(matrix) {
  return (
    (matrix?.agents ?? []).find(
      (entry) =>
        entry.agent === 'image-checker' && (entry.place === 1 || entry.place === undefined),
    ) ?? null
  );
}

function agState(kind, sign, label) {
  return h('span', { class: `tx-state ${kind}` }, h('span', { 'aria-hidden': true }, sign), label);
}

function agProviderLabel(id) {
  return AG_PROVIDER_LABEL[id] ?? id;
}

function agShellQuote(value) {
  if (/^[A-Za-z0-9._:/+-]+$/u.test(value)) return value;
  if (!/["$`\\!]/u.test(value)) return `"${value}"`;
  return `'${value.replaceAll("'", "'\\''")}'`;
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
  const prefix = `TEMRAX_${providerId.toUpperCase()}_`;
  const alt = Object.entries(computer.keys ?? {}).find(([key]) => key.startsWith(prefix));
  return alt ? alt[1] : 'not_set';
}

function agKeySourceFor(agentsData, providerId) {
  const name = agKeyNameFor(agentsData, providerId);
  const source = agentsData?.keySources?.[name];
  if (
    source === 'environment' ||
    source === 'key_file' ||
    source === 'not_set' ||
    source === 'unreadable'
  )
    return source;
  const state = agKeyStateFor(agentsData, providerId);
  if (state === 'set') return 'environment';
  if (state === 'unknown') return 'key_file_present';
  return 'not_set';
}

function agKeyNeeded(agentsData, providerId) {
  const report = agentsData?.report;
  const matrix = agActiveMatrix(report);
  const cfg = agentsData?.workingConfig ?? agentsData?.inEffectConfig ?? null;
  const route = cfg?.route ?? 'subscription-only';
  const keyName = agKeyNameFor(agentsData, providerId);
  const entries = (matrix?.agents ?? []).filter((entry) => entry.provider === providerId);
  const keyUsers = agentsData?.keyUsers?.[keyName];
  if (
    (Array.isArray(keyUsers) && keyUsers.length > 0) ||
    entries.some(
      (entry) =>
        entry.access?.payments?.includes('api') ||
        entry.access?.keyName === keyName ||
        entry.access?.code === 'key_missing',
    )
  )
    return true;
  if (entries.length === 0) return false;
  if (route === 'api-first' && entries.some((entry) => entry.duty !== 'work')) return true;
  return entries.some(
    (entry) =>
      !entry.access?.payments?.includes('subscription') ||
      entry.access?.code === 'subscription_not_personal' ||
      entry.access?.code === 'route_unsupported',
  );
}

function agKeyStatusBadge(state, source = null, needed = true, verified = false) {
  const isLive = Boolean(agLiveConnection());
  const showWorks = Boolean(verified && isLive);
  const keyFileLabel = showWorks ? 'Works' : isLive ? 'Set, not checked yet' : 'Set';
  if (source === 'environment') return [agState('tx-ok', '✓', 'Set'), sub('in your shell')];
  if (source === 'key_file')
    return [agState('tx-ok', '✓', keyFileLabel), sub('in ~/.temrax/keys.env')];
  if (source === 'unreadable')
    return [agState('tx-warn', '!', 'Key file unreadable'), sub('run temrax keys')];
  if (source === 'key_file_present')
    return [agState('', '○', 'Key file present'), sub('check with temrax keys')];
  if (source === 'not_set')
    return needed
      ? agState('tx-warn', '!', 'Not set')
      : h('span', { class: 'tx-muted' }, 'Not set, not needed');
  if (state === 'set') return agState('tx-ok', '✓', keyFileLabel);
  if (state === 'unknown') return agState('', '○', 'Key file present');
  return needed
    ? agState('tx-warn', '!', 'Not set')
    : h('span', { class: 'tx-muted' }, 'Not set, not needed');
}

function agDefaultBranch(agentsData) {
  return agentsData?.report?.inEffect?.branch || 'main';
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
    if (hint.link && !group.link) group.link = hint.link;
  }
  return [...byKey.values()];
}

function agHintLink(code) {
  if (code === 'verification_not_green')
    return { href: '#/cost?result=not_verified', label: 'Open not verified outcomes' };
  if (
    code === 'key_missing' ||
    code === 'subscription_not_personal' ||
    code === 'route_unsupported' ||
    code === 'budget_exceeded' ||
    code === 'time_limit_exceeded' ||
    code === 'provider_data_missing' ||
    code === 'provider_data_unreleased' ||
    code === 'attachments_unreleased'
  )
    return { href: '#/router', label: 'Open Smart API Router' };
  return { href: '#/agents', label: 'Open Agents' };
}

let AG_LIVE_SAVED = null;
let AG_LIVE_NOTICE = null;
let AG_LIVE_ACTION_FEEDBACK = null;

function agLiveConnection() {
  return typeof LIVE !== 'undefined' && LIVE !== null ? LIVE : null;
}

/** Clears the post-landing "In effect on <branch> now." line once the user starts a new edit. */
function agClearEffectiveBanner() {
  if (AG_LIVE_SAVED?.effectiveBranch) AG_LIVE_SAVED = null;
}

/**
 * Reconciles the live Save banner with the latest observed `agents` state:
 * - working file changed by somebody else (or moved after landing) -> drops our banner
 * - working file now matches default branch -> collapses to one short "In effect on <branch> now." line
 * - still different -> replaces displayed steps with the current Git state's remaining steps.
 */
function agSyncSavedBanner(agentsData) {
  if (!AG_LIVE_SAVED) return;
  const saved = AG_LIVE_SAVED;
  if (saved.effectiveBranch) {
    const hasPendingUiEdit =
      (typeof AG_STATE !== 'undefined' &&
        (AG_STATE.staged.size > 0 ||
          AG_STATE.reviewEdits.size > 0 ||
          Boolean(AG_STATE.setup?.edited))) ||
      (typeof RT_STATE !== 'undefined' && Boolean(RT_STATE.draft));
    if (hasPendingUiEdit) {
      AG_LIVE_SAVED = null;
      return;
    }
  }
  const working = agentsData?.report?.workingFolder;
  const inEffect = agentsData?.report?.inEffect;
  const hasWorkingReading =
    working &&
    (working.state === 'read' || working.state === 'refused' || working.state === 'missing');
  if (hasWorkingReading && saved.fingerprint) {
    const workingFp = working.state === 'read' ? working.fingerprint : null;
    if (workingFp !== saved.fingerprint) {
      AG_LIVE_SAVED = null;
      return;
    }
    const inEffectFp = inEffect?.state === 'read' ? inEffect.fingerprint : null;
    if (inEffectFp === saved.fingerprint) {
      if (!saved.inEffect) {
        saved.effectiveBranch = inEffect?.branch ?? 'the default branch';
      }
      return;
    }
    saved.effectiveBranch = null;
    if (Array.isArray(agentsData?.workingDelivery)) {
      saved.deliverySteps = agentsData.workingDelivery;
    }
  }
}

/** Shows the live Save banner driven by the current observed Git and configuration state. */
function agSavedBanner() {
  agSyncSavedBanner(DATA.agents);
  if (!AG_LIVE_SAVED) return null;
  const saved = AG_LIVE_SAVED;
  const targetBranch = DATA.agents?.report?.inEffect?.branch ?? 'the default branch';
  if (saved.effectiveBranch) {
    return h(
      'section',
      { class: 'tx-panel ui-rm-delivery', role: 'status', 'data-live-saved': 'true' },
      h(
        'div',
        { class: 'tx-pad ui-rm-pending' },
        h(
          'div',
          { class: 'ui-rm-editor-head' },
          h('strong', null, `In effect on ${saved.effectiveBranch} now.`),
          h(
            'button',
            {
              class: 'tx-btn ui-rm-icon-btn',
              type: 'button',
              onclick: () => {
                AG_LIVE_SAVED = null;
                show();
              },
            },
            'Dismiss',
          ),
        ),
      ),
    );
  }
  const deliveryNodes = [];
  if (!saved.inEffect) {
    const steps = Array.isArray(saved.deliverySteps)
      ? saved.deliverySteps
      : (saved.delivery ?? []).map((line) => ({ kind: 'text', text: String(line).trim() }));
    let commandBuffer = [];
    const flushCommands = () => {
      if (commandBuffer.length === 0) return;
      deliveryNodes.push(command(commandBuffer.join('\n')));
      commandBuffer = [];
    };
    for (const step of steps) {
      const text = typeof step?.text === 'string' ? step.text.trim() : '';
      if (!text) continue;
      if (step.kind === 'command') {
        commandBuffer.push(text);
      } else {
        flushCommands();
        deliveryNodes.push(h('p', null, text));
      }
    }
    flushCommands();
  }
  const heading =
    saved.changed === false
      ? saved.inEffect
        ? 'Already saved and in effect.'
        : 'Already saved. Not in effect yet.'
      : saved.inEffect
        ? 'Saved to temrax.config.json.'
        : 'Saved. Not in effect yet.';
  return h(
    'section',
    { class: 'tx-panel ui-rm-delivery', role: 'status', 'data-live-saved': 'true' },
    h(
      'div',
      { class: 'tx-pad ui-rm-pending' },
      h(
        'div',
        { class: 'ui-rm-editor-head' },
        h('strong', null, heading),
        h(
          'button',
          {
            class: 'tx-btn ui-rm-icon-btn',
            type: 'button',
            onclick: () => {
              AG_LIVE_SAVED = null;
              show();
            },
          },
          'Dismiss',
        ),
      ),
      saved.changes?.length
        ? h(
            'ul',
            { class: 'ui-rm-pending-list' },
            saved.changes.map((line) => h('li', null, line)),
          )
        : null,
      !saved.inEffect
        ? h(
            'p',
            null,
            'Temrax enforces ',
            code('temrax.config.json'),
            ` from ${targetBranch}. In effect on ${targetBranch} is unchanged until you deliver this file:`,
          )
        : null,
      ...deliveryNodes,
    ),
  );
}

function agLiveNoticeBanner() {
  if (!AG_LIVE_NOTICE) return null;
  const current = AG_LIVE_NOTICE;
  return h(
    'div',
    { class: `tx-note ${current.kind === 'error' ? 'tx-error' : 'tx-warn'}`, role: 'alert' },
    h('p', null, current.message),
    h(
      'button',
      {
        class: 'tx-btn ui-rm-icon-btn',
        type: 'button',
        onclick: () => {
          AG_LIVE_NOTICE = null;
          show();
        },
      },
      'Dismiss',
    ),
  );
}

/**
 * One action slot for configuration changes. On a static file it renders only the command to copy;
 * in live mode with a structured `savePayload` it adds a direct Save button backed by the local
 * service (handling `200`, `409 confirmation_required`, `409 config_changed` and refusals).
 */
function agActionBar({
  commandText,
  lead,
  savePayload = null,
  onSaved = null,
  onConfigChanged = null,
  upgrade = null,
  technical = true,
}) {
  const details = [
    upgrade
      ? muted(
          `This changes temrax.config.json to schemaVersion ${upgrade}. Update older clients before using the file.`,
        )
      : null,
    technical
      ? muted(
          'Also writes the technical entries these agents need. The command lists every change.',
        )
      : null,
  ];
  const live = agLiveConnection();
  const canSave = Boolean(live && savePayload);
  if (!canSave) {
    return h(
      'div',
      { class: 'ui-rm-setup-cmd ui-ag-action-slot', 'data-action-mode': 'copy' },
      ...details,
      lead ? h('p', null, lead) : null,
      command(commandText),
    );
  }

  const actionKey = commandText || JSON.stringify(savePayload);
  const feedback =
    AG_LIVE_ACTION_FEEDBACK && AG_LIVE_ACTION_FEEDBACK.key === actionKey
      ? AG_LIVE_ACTION_FEEDBACK
      : null;
  const isBusy = feedback?.kind === 'busy';

  async function submit(confirmed) {
    if (!live.isConnected()) return;
    AG_LIVE_ACTION_FEEDBACK = { key: actionKey, kind: 'busy' };
    show();
    const body = confirmed ? { ...savePayload, confirmed: true } : savePayload;
    const response = await live.saveAgents(body);
    if (response.status === 200 && response.body?.ok) {
      AG_LIVE_ACTION_FEEDBACK = null;
      AG_LIVE_NOTICE = null;
      AG_LIVE_SAVED = {
        changed: response.body.changed !== false,
        fingerprint: response.body.fingerprint ?? null,
        delivery: response.body.delivery ?? [],
        deliverySteps: response.body.deliverySteps ?? null,
        changes: response.body.changes ?? [],
        inEffect: Boolean(response.body.inEffect),
      };
      if (typeof onSaved === 'function') onSaved();
      if (response.body.agents) live.publishAgents(response.body.agents, response.body.generation);
      else show();
      live.flushPending?.();
      return;
    }
    if (response.status === 409 && response.body?.code === 'confirmation_required') {
      AG_LIVE_ACTION_FEEDBACK = {
        key: actionKey,
        kind: 'confirm',
        message: response.body.message || 'Confirm this change before saving.',
        warnings: response.body.warnings ?? [],
      };
      show();
      return;
    }
    if (
      response.status === 409 &&
      (response.body?.code === 'config_changed' ||
        (response.body?.code === 'stale_generation' && response.body?.agents))
    ) {
      AG_LIVE_ACTION_FEEDBACK = null;
      AG_LIVE_NOTICE = {
        kind: 'warn',
        message:
          response.body.message ||
          'temrax.config.json changed since you opened this page. Review the new state and save again.',
      };
      if (typeof onConfigChanged === 'function') onConfigChanged(response.body.agents ?? null);
      if (response.body.agents) live.publishAgents(response.body.agents, response.body.generation);
      else show();
      live.flushPending?.();
      return;
    }
    AG_LIVE_ACTION_FEEDBACK = {
      key: actionKey,
      kind: 'error',
      message: response.body?.message || 'Save was refused.',
    };
    show();
  }

  const saveButton = h(
    'button',
    {
      class: 'tx-btn tx-primary',
      type: 'button',
      'data-live-action': 'save',
      disabled: !live.isConnected() || isBusy,
      onclick: () => void submit(false),
    },
    'Save',
  );
  const statusSlot = h(
    'div',
    { class: 'ui-ag-live-feedback' },
    feedback?.kind === 'busy'
      ? h('p', { class: 'tx-muted', role: 'status' }, 'Saving…')
      : feedback?.kind === 'confirm'
        ? h(
            'div',
            { class: 'tx-note tx-warn', role: 'alert', 'data-confirmation': 'required' },
            h('strong', null, feedback.message),
            ...(feedback.warnings ?? []).map((text) => h('p', null, text)),
            h(
              'div',
              { class: 'tx-row' },
              h(
                'button',
                {
                  class: 'tx-btn tx-primary',
                  type: 'button',
                  'data-live-action': 'confirm',
                  disabled: !live.isConnected(),
                  onclick: () => void submit(true),
                },
                'Confirm and save',
              ),
              h(
                'button',
                {
                  class: 'tx-btn',
                  type: 'button',
                  onclick: () => {
                    if (AG_LIVE_ACTION_FEEDBACK?.key === actionKey) AG_LIVE_ACTION_FEEDBACK = null;
                    show();
                    live.flushPending?.();
                  },
                },
                'Cancel',
              ),
            ),
          )
        : feedback?.kind === 'error'
          ? h('div', { class: 'tx-note tx-error', role: 'alert' }, h('p', null, feedback.message))
          : null,
  );

  function agLiveLead(lead) {
    if (!lead) return null;
    if (typeof lead === 'string') return lead.startsWith('Run ') ? 'Or r' + lead.slice(1) : lead;
    if (Array.isArray(lead) && typeof lead[0] === 'string' && lead[0].startsWith('Run '))
      return ['Or r' + lead[0].slice(1), ...lead.slice(1)];
    return lead;
  }

  const liveLead = agLiveLead(lead);
  return h(
    'div',
    { class: 'ui-rm-setup-cmd ui-ag-action-slot', 'data-action-mode': 'save' },
    ...details,
    h(
      'div',
      { class: 'tx-row' },
      saveButton,
      h('span', { class: 'tx-muted' }, 'Writes ', code('temrax.config.json'), ' in this checkout.'),
    ),
    statusSlot,
    liveLead ? h('p', null, liveLead) : null,
    command(commandText),
  );
}

function agDeliveryBox(isFirstSetup = false) {
  const live = Boolean(agLiveConnection());
  return h(
    'div',
    { class: 'ui-rm-delivery' },
    h(
      'p',
      null,
      h('strong', null, 'Not in effect yet. '),
      isFirstSetup
        ? live
          ? 'Save writes temrax.config.json in your working folder and shows the exact Git lines to commit and push your setup to the main branch.'
          : 'The command writes temrax.config.json in your working folder and prints the exact Git lines to commit and push your setup to the main branch.'
        : live
          ? 'Temrax enforces temrax.config.json from the main branch. After you save (or run the command above), follow the exact Git lines shown for this checkout to deliver the change.'
          : 'Temrax enforces temrax.config.json from the main branch. When you run the command above, follow the exact Git lines it prints for this checkout to deliver the change.',
    ),
  );
}

function ovSummaryFromData() {
  const cost = DATA.cost;
  if (cost !== null && Array.isArray(cost.outcomes) && cost.outcomes.length > 0) {
    const figures = figuresOf(cost);
    const {
      verified,
      landed,
      open,
      refused,
      allIn,
      verifiedTime,
      time,
      clean,
      previous,
      proofOpen,
      oldCount,
    } = figures;
    const medianSeconds = verifiedTime.value ?? time.value;
    const medianCount = verifiedTime.value !== null ? verifiedTime.count : time.count;
    const reviewedLanded = figures.outcomes.filter(
      (item) => item.landedAt !== null && reviewsOf(item) !== null,
    );
    const askedForChangesCount = reviewedLanded.filter((item) => !isClean(reviewsOf(item))).length;
    const askedForChangesShare =
      clean.count > 0 && clean.value !== null ? Math.round((1 - clean.value) * 100) : null;
    return {
      hasDeliveries: true,
      outcomeCount: figures.outcomes.length,
      previous,
      proofsStarted: Boolean(cost.proofsStarted),
      verified,
      landed,
      proofOpen,
      oldCount,
      refused,
      open,
      allIn,
      medianSeconds,
      medianCount,
      reviewedCount: clean.count,
      askedForChangesCount,
      askedForChangesShare,
    };
  }
  const compact = DATA.overview ?? null;
  if (!compact || !compact.hasDeliveries) return null;
  const rawAllIn = compact.allIn;
  return {
    ...compact,
    allIn:
      rawAllIn === null
        ? null
        : {
            valued: rawAllIn.valued,
            method: rawAllIn.method,
            min: rawAllIn.min === null ? null : BigInt(rawAllIn.min),
            max: rawAllIn.max === null ? null : BigInt(rawAllIn.max),
            sure: rawAllIn.sure,
          },
  };
}

function ovFiguresPanel() {
  if (DATA.journal.state === 'loading' && !ovSummaryFromData()) {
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
          h('dd', { class: 'ui-value ui-ag-empty-val' }, 'First collection running'),
          h('dd', { class: 'ui-notes' }, 'Reading deliveries and sessions for the first time.'),
        ),
        h(
          'div',
          { class: 'ui-figure' },
          h('dt', null, 'Verified outcomes'),
          h('dd', { class: 'ui-value ui-ag-empty-val' }, 'Loading'),
          h('dd', { class: 'ui-notes' }, 'Figures appear once the first collection finishes.'),
        ),
        h(
          'div',
          { class: 'ui-figure' },
          h('dt', null, 'From start to merge'),
          h('dd', { class: 'ui-value ui-ag-empty-val' }, 'Loading'),
          h('dd', { class: 'ui-notes' }, 'Median appears once the first collection finishes.'),
        ),
        h(
          'div',
          { class: 'ui-figure' },
          h('dt', null, 'Reviews that asked for changes'),
          h('dd', { class: 'ui-value ui-ag-empty-val' }, 'Loading'),
          h('dd', { class: 'ui-notes' }, 'Review outcomes appear once collected.'),
        ),
      ),
    );
  }

  const summary = ovSummaryFromData();
  if (!summary) {
    if (DATA.journal.state === 'unreadable') {
      const reason = DATA.journal.message || 'The delivery journal could not be read.';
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
            h('dd', { class: 'ui-value ui-ag-empty-val' }, 'Unavailable'),
            h(
              'dd',
              { class: 'ui-notes' },
              DATA.journal.code ? [code(DATA.journal.code), ' · '] : null,
              reason,
              ' Run temrax observe to check the journal, then refresh with temrax ui. ',
              h('a', { href: '#/cost' }, 'Cost area'),
            ),
          ),
          h(
            'div',
            { class: 'ui-figure' },
            h('dt', null, 'Verified outcomes'),
            h('dd', { class: 'ui-value ui-ag-empty-val' }, 'Unavailable'),
            h('dd', { class: 'ui-notes' }, 'Could not read delivery records.'),
          ),
          h(
            'div',
            { class: 'ui-figure' },
            h('dt', null, 'From start to merge'),
            h('dd', { class: 'ui-value ui-ag-empty-val' }, 'Unavailable'),
            h(
              'dd',
              { class: 'ui-notes' },
              'Could not read delivery times. ',
              h('a', { href: '#/performance' }, 'Performance'),
            ),
          ),
          h(
            'div',
            { class: 'ui-figure' },
            h('dt', null, 'Reviews that asked for changes'),
            h('dd', { class: 'ui-value ui-ag-empty-val' }, 'Unavailable'),
            h('dd', { class: 'ui-notes' }, 'Could not read review records.'),
          ),
        ),
      );
    }
    if (DATA.journal.state === 'not_set_up') {
      const reason = DATA.journal.message || 'This repository is not set up with Temrax yet.';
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
            h('dd', { class: 'ui-value ui-ag-empty-val' }, 'Not set up'),
            h('dd', { class: 'ui-notes' }, reason, ' ', h('a', { href: '#/cost' }, 'Cost area')),
          ),
          h(
            'div',
            { class: 'ui-figure' },
            h('dt', null, 'Verified outcomes'),
            h('dd', { class: 'ui-value ui-ag-empty-val' }, 'Not set up'),
            h('dd', { class: 'ui-notes' }, 'Run temrax init to start recording deliveries.'),
          ),
          h(
            'div',
            { class: 'ui-figure' },
            h('dt', null, 'From start to merge'),
            h('dd', { class: 'ui-value ui-ag-empty-val' }, 'Not set up'),
            h(
              'dd',
              { class: 'ui-notes' },
              'Delivery times appear after setup. ',
              h('a', { href: '#/performance' }, 'Performance'),
            ),
          ),
          h(
            'div',
            { class: 'ui-figure' },
            h('dt', null, 'Reviews that asked for changes'),
            h('dd', { class: 'ui-value ui-ag-empty-val' }, 'Not set up'),
            h('dd', { class: 'ui-notes' }, 'Review outcomes appear after setup.'),
          ),
        ),
      );
    }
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
          h(
            'dd',
            { class: 'ui-notes' },
            'Run temrax deliver on a pull request, then refresh with temrax ui. ',
            h('a', { href: '#/cost' }, 'Cost area'),
          ),
        ),
        h(
          'div',
          { class: 'ui-figure' },
          h('dt', null, 'Verified outcomes'),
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

  const {
    outcomeCount,
    verified,
    landed,
    open,
    refused,
    allIn,
    medianSeconds,
    medianCount,
    reviewedCount,
    askedForChangesCount,
    askedForChangesShare,
    previous,
    proofsStarted,
    proofOpen,
    oldCount,
  } = summary;
  const heroLabel = previous ? 'Cost per change with passed checks' : 'Cost per verified outcome';
  const unitLabel = previous ? 'change with passed checks' : 'verified outcome';
  const unitPlural = previous ? 'changes with passed checks' : 'verified outcomes';
  const costText = verified === 0 || allIn === null || allIn.valued === 0 ? null : money(allIn);
  const costValue =
    verified === 0
      ? previous
        ? 'None with passed checks'
        : 'None verified yet'
      : costText === null
        ? 'Cost unknown'
        : costText;
  const costUnit = costText === null ? null : allIn.sure ? 'USD' : 'USD recorded';
  const costNote =
    verified === 0
      ? `${plural(outcomeCount, 'recorded outcome')}, none ${previous ? 'with passed checks' : 'verified'} yet.`
      : `${plural(verified, unitLabel, unitPlural)} of ${outcomeCount} recorded${previous && proofsStarted ? ' (earlier rule before 1.6.0)' : ''}.`;

  const notChecked = landed - verified - proofOpen;
  const deliveredLabel = previous ? 'Changes with passed checks' : 'Verified outcomes';
  const deliveredValue = landed === 0 ? 'None landed' : `${verified} of ${landed} landed`;
  const deliveredNote = [
    proofOpen > 0 ? `${plural(proofOpen, 'change')} with checks passed, proof open` : null,
    notChecked > 0 ? `${notChecked} landed without proof` : null,
    !previous && oldCount > 0 ? `${oldCount} earlier before 1.6.0` : null,
    refused > 0 ? `${refused} refused` : null,
    open > 0 ? `${open} still open` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const timeValue =
    medianSeconds !== null
      ? lasted(medianSeconds)
      : medianCount === 0
        ? 'Not recorded'
        : 'Too few yet';
  const timeNote =
    medianSeconds !== null
      ? `median over ${plural(medianCount, 'outcome')}`
      : medianCount === 0
        ? 'No delivery durations recorded yet.'
        : `Known for ${plural(medianCount, 'outcome')} (median needs ${MINIMUM}).`;

  const reviewValue =
    askedForChangesShare !== null
      ? `${askedForChangesShare} %`
      : reviewedCount === 0
        ? 'No reviews yet'
        : 'Too few';
  const reviewNote =
    askedForChangesShare !== null
      ? `${askedForChangesCount} of ${plural(reviewedCount, 'reviewed outcome')}`
      : reviewedCount === 0
        ? 'No reviewed outcomes recorded yet.'
        : `${askedForChangesCount} of ${plural(reviewedCount, 'reviewed outcome')} (needs ${MINIMUM} for a percentage).`;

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
        h('dt', null, heroLabel),
        h(
          'dd',
          { class: 'ui-value' },
          costValue,
          costUnit !== null ? [' ', h('span', { class: 'ui-unit' }, costUnit)] : null,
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
        h('dt', null, deliveredLabel),
        h('dd', { class: 'ui-value' }, deliveredValue),
        h(
          'dd',
          { class: 'ui-notes' },
          deliveredNote || 'All landed outcomes verified.',
          ' ',
          h('a', { href: '#/cost' }, 'Outcomes'),
        ),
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
  const verifiedSet = new Set(agentsData?.verifiedKeys ?? []);
  const rows = AG_PROVIDERS.map(([id, label, client, program]) => {
    const installed = Boolean(computer?.clients?.[program]);
    const allowed = Boolean(computer?.subscriptions?.includes(id));
    const keyName = agKeyNameFor(agentsData, id);
    const keyState = agKeyStateFor(agentsData, id);
    const keySource = agKeySourceFor(agentsData, id);
    const keyNeeded = agKeyNeeded(agentsData, id);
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
      h(
        'td',
        { 'data-label': 'API key' },
        agKeyStatusBadge(keyState, keySource, keyNeeded, verifiedSet.has(keyName)),
      ),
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
        { class: 'tx-table ui-stacked ui-ag-stacked', 'aria-labelledby': 'ov-conn-title' },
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
      agLiveConnection()
        ? muted(
            'Key values are never read into this page. Open Smart API Router to enter, check or remove keys here, or run ',
            code('temrax keys'),
            ' in a terminal. Whether a client is signed in is not checked.',
          )
        : muted(
            'Key values are never read into this page. Run ',
            code('temrax keys'),
            ' in a terminal to check or change keys. Whether a client is signed in is not checked.',
          ),
    ),
  );
}

function ovInEffectCard(agentsData) {
  const report = agentsData?.report;
  const inEffect = report?.inEffect;
  const working = report?.workingFolder;
  const cfg = agentsData?.inEffectConfig ?? null;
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

    const scope = cfg?.scope;
    const hasWrittenBy =
      (matrix.agents ?? []).some((entry) => entry.writtenBy !== null) ||
      (matrix.pairings ?? []).some((pairing) => pairing.chosenBy !== null);
    const reviews = [];
    if (matrix.setup !== 'verify' && matrix.setup !== 'qa' && cfg?.firstReviews?.length !== 0) {
      reviews.push(
        !scope || scope === 'repository' ? 'every change' : plural(scope.length, 'path'),
      );
    }
    if (matrix.taggedReview) {
      const { tags, role } = matrix.taggedReview;
      reviews.push(`changes tagged ${tags.join(', ')} by ${role}`);
    }
    const reviewText = reviews.join(' and ') || 'off';
    items.push(['Reviews', hasWrittenBy ? [reviewText, ' ', tag('by vendor')] : reviewText]);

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

    const imageChecker = agImageCheckerOf(matrix);
    items.push([
      'Image checker',
      imageChecker
        ? [
            setup({ model: imageChecker.model, effort: imageChecker.effort }),
            ' ',
            h('a', { href: '#/agents' }, 'Agents'),
          ]
        : h('span', { class: 'tx-muted' }, 'off'),
    ]);

    const route = cfg?.route ?? 'subscription-only';
    items.push(['Paid by', route === 'api-first' ? 'API key first' : 'your subscriptions']);

    const mode = cfg?.operationMode ?? cfg?.mode ?? 'single-user';
    const merge = cfg?.merge ?? 'default';
    items.push([
      'Merge',
      h(
        'span',
        { class: 'tx-row' },
        mode === 'team'
          ? 'Team merge rules'
          : merge === 'owner'
            ? 'You press merge'
            : 'Temrax merges',
        h('a', { href: '#/router' }, 'Change'),
      ),
    ]);

    const collect = cfg?.collectAfterDelivery ?? true;
    items.push([
      'Collect after delivery',
      h(
        'span',
        { class: 'tx-row' },
        collect ? agState('tx-ok', '✓', 'On') : agState('tx-muted', '–', 'Off'),
        h('a', { href: '#/router' }, 'Change'),
      ),
    ]);
  }

  items.push([
    'Criteria rule',
    h(
      'span',
      null,
      'Verified requires every active criterion named on the branch to be proven by tests (or a new file line) on the delivered commit; open criteria land as Checks passed, proof open.',
      cfg?.knowsCriteria ? ' AGENTS.md on this branch names criteria.' : null,
    ),
  ]);

  const branch = agDefaultBranch(agentsData);
  if (working) {
    if (working.state === 'missing') {
      items.push(['Working folder', agState('tx-warn', '!', 'No temrax.config.json')]);
    } else if (working.state === 'refused') {
      items.push(['Working folder', agState('tx-error', '×', `Refused (${working.code})`)]);
    } else if (working.differs === false) {
      items.push(['Working folder', agState('tx-ok', '✓', `same as ${branch}`)]);
    } else if (working.differs === true) {
      items.push([
        'Working folder',
        h(
          'span',
          { class: 'tx-row' },
          agState(
            'tx-warn',
            '!',
            working.agentsDiffer
              ? h(
                  'span',
                  null,
                  'Your agents differ from ',
                  code(branch),
                  '. Land ',
                  code('temrax.config.json'),
                  ' to make them count.',
                )
              : h(
                  'span',
                  null,
                  'Differs from ',
                  code(branch),
                  '. Land ',
                  code('temrax.config.json'),
                  ' to make changes count.',
                ),
          ),
          h('a', { href: working.agentsDiffer ? '#/agents' : '#/router' }, 'Compare'),
        ),
      ]);
    } else {
      items.push(['Working folder', agState('tx-ok', '✓', 'read')]);
    }
  }

  const branchLabel = `In effect on ${branch}`;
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

const OV_VERIFY_FAILURE = new Set([
  'verification_missing',
  'verification_order_unknown',
  'verification_not_green',
]);

function ovLandedTestsPassed(item) {
  if (item.landedAt === null || item.level === 'no test') return false;
  if (item.reasons.some((reason) => OV_VERIFY_FAILURE.has(reason))) return false;
  return (
    item.state === 'verified' ||
    item.state === 'proof_open' ||
    item.state === 'earlier' ||
    item.queued ||
    item.evidence.verification.some((run) => run.status === 'passed')
  );
}

function ovRedLandedFromData() {
  if (COST !== null) {
    const items = COST.outcomes;
    let latestGreen = -Infinity;
    for (const item of items) {
      if (!ovLandedTestsPassed(item)) continue;
      const at = Date.parse(item.landedAt);
      if (Number.isFinite(at) && at > latestGreen) latestGreen = at;
    }
    return items
      .filter((item) => {
        if (item.landedAt === null || !item.reasons.includes('verification_not_green'))
          return false;
        const at = Date.parse(item.landedAt);
        return !Number.isFinite(at) || at >= latestGreen;
      })
      .sort((a, b) => {
        const ta = Date.parse(a.landedAt);
        const tb = Date.parse(b.landedAt);
        if (Number.isFinite(ta) && Number.isFinite(tb) && tb !== ta) return tb - ta;
        return b.id.localeCompare(a.id);
      })
      .map(({ id, pullRequest }) => ({ id, pullRequest }));
  }
  return DATA.overview?.redLanded ?? [];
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

  const redLanded = ovRedLandedFromData();
  if (redLanded.length > 0) {
    const labelOf = (item) => (item.pullRequest === null ? item.id : `#${item.pullRequest}`);
    const names = redLanded.map(labelOf);
    const listed =
      names.length <= 3
        ? names.join(', ')
        : `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`;
    const first = redLanded[0];
    rawHints.push({
      level: 'warning',
      code: 'verification_not_green',
      cause:
        redLanded.length === 1
          ? `${names[0]} landed with failed tests.`
          : `${redLanded.length} changes landed with failed tests (${listed}).`,
      next: 'Run temrax verify check to see the failing tests, fix the cause, and deliver a passing change.',
      link:
        redLanded.length === 1
          ? {
              href: `#/cost/outcome/${encodeURIComponent(first.pullRequest ?? first.id)}`,
              label: `Inspect ${names[0]}`,
            }
          : { href: '#/cost?result=not_verified', label: 'Open not verified outcomes' },
    });
  }

  if (DATA.journal.state === 'stored' || DATA.journal.state === 'unreadable') {
    rawHints.push({
      level: 'blocking',
      code: DATA.journal.code,
      cause:
        DATA.journal.code === 'busy'
          ? 'Another collection is still running.'
          : 'The figures could not be refreshed.',
      next: DATA.journal.message || 'Run temrax ui again in some minutes.',
    });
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
            const link = group.link ?? agHintLink(group.code);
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

function ovMissingNames(data) {
  const messages = new Set();
  const matrix = agActiveMatrix(data.report);
  const check = (agent, starter, profile) => {
    if (!profile) return;
    const { provider, model } = profile;
    const list = data.modelLists?.[starter === 'temrax' ? provider : starter];
    if (list && !list.names.includes(model))
      messages.add(agent + ' · ' + list.label + ' does not list ' + model + '.');
  };
  for (const { agent, set } of matrix?.matrix ?? [])
    for (const [starter] of AG_STARTERS)
      for (const profile of set[starter]?.profiles ?? []) check(agent, starter, profile);
  for (const { agent, reviewer, fallback } of matrix?.pairings ?? []) {
    check(agent, 'temrax', reviewer);
    check(agent, 'temrax', fallback);
  }
  return messages;
}

function ovUnlistedModels(data) {
  if (!data?.modelLists) return null;
  const messages = ovMissingNames(data);
  if (!messages.size) return null;
  return note('Check the model list', [
    h(
      'ul',
      null,
      [...messages].map((message) => h('li', null, message)),
    ),
    'The saved choices stay in place. This does not block delivery. Open Agents to look up the names again.',
  ]);
}

function drawOverview() {
  agSyncSavedBanner(DATA.agents);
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
    ovUnlistedModels(agentsData),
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
