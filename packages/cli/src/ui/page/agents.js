// The area "Agents" (`#/agents`, page title "Agents in the Matrix"): grouped agent table
// (Plan, Build, Check, Other), "Edit agents" mode generating one copyable `temrax agents set`
// command, and the "Cross-model review" section ("By vendor" and "By agent") below it.
// Every value becomes a text node or attribute via `h(...)` from `parts.js`, never markup.
const AG_AGENT_ID = /^[a-z][a-z0-9_-]{0,63}$/u;
const AG_SETUP_CARDS = [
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

const AG_GROUP_ORDER = ['Plan', 'Build', 'Check', 'Other'];
const AG_PLAN_WORDS = new Set(['architect', 'define', 'harness']);
const AG_BUILD_WORDS = new Set(['implementer', 'work', 'advisor', 'co', 'helper', 'runner']);
const AG_CHECK_WORDS = new Set(['qa', 'image', 'img']);

const AG_STATE = {
  edit: false,
  reviewMode: 'vendor',
  staged: new Map(),
  editor: null,
  setup: null,
  openStats: new Set(),
};

const AG_PLAIN_CLIENT_ROLES = new Set(['architect', 'implementer', 'advisor', 'helper']);
const AG_WINDOW_DAYS = 30;
const AG_DAY_MS = 86_400_000;

/**
 * Pure 30-day activity summary for one agent from `DATA.cost` (RM-5).
 * Router agents read jobs, cost, median duration and (for review agents) verdict outcomes.
 * Client agents read only what sessions reported (`observe session --role`).
 * Missing records produce a dash with an explicit reason, never a zero.
 */
function agStatsFor(
  costModel,
  generatedAt,
  agent,
  { kind = 'client', duty = null, soloQa = false, soloReview = false } = {},
) {
  const isRouter = kind === 'router';
  if (!costModel || !Array.isArray(costModel.outcomes)) {
    const reason = 'No cost records included on this page yet';
    return {
      kind,
      agent,
      available: false,
      jobs: null,
      jobsReason: reason,
      jobsNote: null,
      cost: null,
      costReason: reason,
      costNotes: [],
      medianSeconds: null,
      medianReason: reason,
      medianNote: null,
      outcomes: null,
      outcomeReason: reason,
    };
  }

  const now = Date.parse(generatedAt);
  const since = Number.isFinite(now) ? now - AG_WINDOW_DAYS * AG_DAY_MS : -Infinity;
  const recent = (at) =>
    since === -Infinity || (at !== null && at !== undefined && Date.parse(at) >= since);

  const matchedWork = [];
  const matchedReviews = [];
  for (const outcome of costModel.outcomes) {
    const fallbackAt = outcome.landedAt ?? outcome.lastUsageAt ?? null;
    for (const entry of outcome.work ?? []) {
      const at = entry.to ?? entry.from ?? fallbackAt;
      if (!recent(at)) continue;
      if (isRouter) {
        if (entry.client !== null && entry.client !== 'router') continue;
        const match =
          entry.name === agent ||
          (soloQa && duty === 'qa' && entry.role === 'qa' && entry.name === null) ||
          (soloReview && duty === 'review' && entry.role === 'review' && entry.name === null);
        if (match) matchedWork.push(entry);
      } else {
        if (entry.client === 'router') continue;
        const match =
          entry.name === agent ||
          (AG_PLAIN_CLIENT_ROLES.has(agent) && entry.name === null && entry.role === agent);
        if (match) matchedWork.push(entry);
      }
    }
    if (isRouter && duty === 'review') {
      for (const rev of outcome.evidence?.reviews ?? []) {
        const at = rev.at ?? fallbackAt;
        if (!recent(at)) continue;
        if (rev.role === agent || (soloReview && rev.role === null)) matchedReviews.push(rev);
      }
    }
  }

  let runSum = 0;
  let uncountedRuns = 0;
  let pricedRuns = 0;
  let missingCostEntries = 0;
  const clientCounts = new Map();
  const amounts = [];
  const paidBy = new Set();
  const samples = [];

  for (const entry of matchedWork) {
    if (typeof entry.runs === 'number') {
      runSum += entry.runs;
      if (!isRouter && entry.client) {
        clientCounts.set(entry.client, (clientCounts.get(entry.client) ?? 0) + entry.runs);
      }
    } else {
      uncountedRuns += 1;
    }
    pricedRuns += entry.priced ?? 0;
    if (entry.cost !== null && entry.cost !== undefined) amounts.push(entry.cost);
    else missingCostEntries += 1;
    for (const p of entry.paidBy ?? []) paidBy.add(p);
    if (typeof entry.seconds === 'number' && entry.timed > 0) {
      const perJob = entry.seconds / entry.timed;
      for (let i = 0; i < entry.timed; i += 1) samples.push(perJob);
    }
  }

  const noDataReason = isRouter
    ? 'No jobs recorded in the last 30 days'
    : `No sessions recorded in the last 30 days — run temrax observe session --role ${agent}`;

  // 1. Jobs / Sessions
  let jobs = null;
  let jobsReason = null;
  let jobsNote = null;
  if (matchedWork.length === 0 && matchedReviews.length === 0) {
    jobsReason = noDataReason;
  } else if (runSum > 0) {
    jobs = runSum;
    const notes = [];
    if (uncountedRuns > 0) notes.push(`plus ${plural(uncountedRuns, 'uncounted run')}`);
    if (!isRouter && clientCounts.size > 0) {
      notes.push(
        [...clientCounts.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .map(([c, n]) => `${AG_STARTER_LABEL[c] ?? c}: ${n}`)
          .join(', '),
      );
    }
    jobsNote = notes.length > 0 ? notes.join(' · ') : null;
  } else if (isRouter && duty === 'review' && matchedReviews.length > 0) {
    jobs = matchedReviews.length;
    jobsNote = 'from stored review verdicts';
  } else {
    jobsReason = 'Run count not recorded';
  }

  // 2. Cost (USD)
  let cost = null;
  let costReason = null;
  const costNotes = [];
  if (matchedWork.length === 0) {
    costReason =
      matchedReviews.length > 0
        ? 'No usage recorded for these review verdicts'
        : isRouter
          ? 'No jobs recorded in the last 30 days'
          : 'No sessions recorded in the last 30 days';
  } else {
    const total = totalOf(amounts);
    const missingGaps = Object.keys(total.gaps);
    if (total.valued === 0) {
      costReason =
        missingGaps.length > 0 ? unpriced(missingGaps) : 'Cost not recorded for these runs';
    } else {
      const sure =
        missingCostEntries === 0 &&
        uncountedRuns === 0 &&
        pricedRuns >= runSum &&
        missingGaps.length === 0;
      cost = money({ ...total, sure });
      if (paidBy.has('subscription')) {
        costNotes.push('API equivalent; amount paid is unknown');
      } else if (paidBy.size === 0) {
        costNotes.push('API equivalent; payment method not recorded');
      } else {
        costNotes.push('paid via API');
      }
      if (!sure) {
        costNotes.push(
          missingGaps.length > 0
            ? `partial: ${unpriced(missingGaps)}`
            : pricedRuns < runSum
              ? `known for ${pricedRuns} of ${runSum} ${isRouter ? 'jobs' : 'sessions'}`
              : 'partial cost recorded',
        );
      }
    }
  }

  // 3. Median time
  let medianSeconds = null;
  let medianReason = null;
  let medianNote = null;
  if (samples.length === 0) {
    if (matchedWork.length === 0 && matchedReviews.length === 0) {
      medianReason = isRouter
        ? 'No jobs recorded in the last 30 days'
        : 'Not recorded for client sessions';
    } else {
      medianReason = isRouter ? 'No job duration recorded' : 'Not recorded for client sessions';
    }
  } else {
    samples.sort((a, b) => a - b);
    const mid = samples.length >> 1;
    medianSeconds = samples.length % 2 === 1 ? samples[mid] : (samples[mid - 1] + samples[mid]) / 2;
    if (jobs !== null && samples.length < jobs) {
      medianNote = `from ${samples.length} of ${plural(jobs, isRouter ? 'timed job' : 'timed session')}`;
    } else if (samples.length < 3) {
      medianNote = `from ${plural(samples.length, isRouter ? 'timed job' : 'timed session')}`;
    }
  }

  // 4. Outcome (approve / request_changes / blocked are the only verdicts CostModel carries;
  // timeouts are not separated from blocked in the cost data.)
  let outcomes = null;
  let outcomeReason = null;
  if (isRouter && duty === 'review') {
    if (matchedReviews.length === 0) {
      outcomeReason =
        jobs !== null
          ? 'No review verdict recorded for these jobs'
          : 'No reviews recorded in the last 30 days';
    } else {
      let approved = 0;
      let changesRequested = 0;
      let blocked = 0;
      for (const rev of matchedReviews) {
        if (rev.status === 'finished' && rev.verdict === 'approve') approved += 1;
        else if (rev.status === 'finished' && rev.verdict === 'request_changes')
          changesRequested += 1;
        else blocked += 1;
      }
      outcomes = { total: matchedReviews.length, approved, changesRequested, blocked };
    }
  } else if (isRouter) {
    outcomeReason =
      jobs !== null
        ? 'No verdict recorded in cost data for this agent'
        : 'No jobs recorded in the last 30 days';
  } else {
    outcomeReason = 'Client sessions do not record a verdict of their own';
  }

  return {
    kind,
    agent,
    available: true,
    jobs,
    jobsReason,
    jobsNote,
    cost,
    costReason,
    costNotes,
    medianSeconds,
    medianReason,
    medianNote,
    outcomes,
    outcomeReason,
  };
}

function agStatCell(label, valueNode, notes) {
  const cleanNotes = (notes ?? []).filter(Boolean);
  return h(
    'div',
    { class: 'ui-ag-stat' },
    h('dt', null, label),
    h('dd', { class: 'ui-ag-stat-val' }, valueNode),
    cleanNotes.map((line) => h('dd', { class: 'ui-ag-stat-note' }, line)),
  );
}

function agRenderStatsBox(stats) {
  const isRouter = stats.kind === 'router';
  const dash = () => h('span', { class: 'tx-muted' }, '–');

  const jobsVal = stats.jobs !== null ? String(stats.jobs) : dash();
  const jobsNotes = stats.jobs !== null ? [stats.jobsNote] : [stats.jobsReason];

  const costVal =
    stats.cost !== null ? [stats.cost, h('span', { class: 'ui-ag-stat-unit' }, ' USD')] : dash();
  const costNotes = stats.cost !== null ? stats.costNotes : [stats.costReason];

  const timeVal = stats.medianSeconds !== null ? lasted(stats.medianSeconds) : dash();
  const timeNotes = stats.medianSeconds !== null ? [stats.medianNote] : [stats.medianReason];

  let outcomeVal = dash();
  let outcomeNotes = [stats.outcomeReason];
  if (stats.outcomes) {
    const parts = [];
    if (stats.outcomes.approved > 0) parts.push(`${stats.outcomes.approved} approved`);
    if (stats.outcomes.changesRequested > 0)
      parts.push(`${stats.outcomes.changesRequested} changes requested`);
    if (stats.outcomes.blocked > 0) parts.push(`${stats.outcomes.blocked} blocked`);
    outcomeVal = parts.length > 0 ? parts.join(' · ') : dash();
    outcomeNotes = [
      `${plural(stats.outcomes.total, 'review')} recorded (timeouts are counted under blocked)`,
    ];
  }

  return h(
    'div',
    { class: 'ui-ag-stats-wrap' },
    h(
      'div',
      { class: 'ui-ag-stats-head' },
      h(
        'span',
        { class: 'ui-ag-stats-title' },
        `Last ${AG_WINDOW_DAYS} days · `,
        isRouter
          ? 'Smart API Router'
          : ['Client sessions via ', code(`temrax observe session --role ${stats.agent}`)],
      ),
      h('a', { href: '#/cost', class: 'ui-ag-stats-link' }, 'Open Cost area'),
    ),
    h(
      'dl',
      { class: 'ui-ag-stats-grid' },
      agStatCell(isRouter ? 'Jobs' : 'Sessions', jobsVal, jobsNotes),
      agStatCell('Cost', costVal, costNotes),
      agStatCell('Median time', timeVal, timeNotes),
      agStatCell('Outcome', outcomeVal, outcomeNotes),
    ),
  );
}

/** Assigns an agent row to Plan, Build, Check or Other following `temrax agents` word priority. Pure. */
function agGroupOf(agent, duty) {
  if (duty === 'qa') return 'Check';
  const words = agent.toLowerCase().split(/[-_]/u);
  for (const word of words) {
    if (AG_PLAN_WORDS.has(word)) return 'Plan';
    if (AG_BUILD_WORDS.has(word)) return 'Build';
    if (AG_CHECK_WORDS.has(word)) return 'Check';
  }
  return 'Other';
}

function agModelToken(item, catalogNames, existingNames) {
  const known = catalogNames.has(item.model) || existingNames.has(item.model);
  const head = known ? item.model : `${item.provider}/${item.model}`;
  return `${head}:${item.effort}`;
}

/** Pure command builder for `temrax agents set`, combining every staged cell into one call. */
function agBuildSetCommand(edits, fingerprint, catalogModels = [], existingModels = []) {
  const catalogNames = new Set(catalogModels.map((entry) => entry.model));
  const existingNames = new Set(existingModels.map((entry) => entry.model));
  const parts = ['temrax', 'agents', 'set'];
  for (const edit of edits) {
    parts.push('--agent', agShellQuote(edit.agent));
    if (edit.starter !== 'temrax') parts.push('--client', agShellQuote(edit.starter));
    if (edit.remove) {
      parts.push('--remove');
    } else {
      const tokens = [
        ...(edit.callerModel ? ['caller'] : []),
        ...edit.models.map((item) => agModelToken(item, catalogNames, existingNames)),
      ];
      parts.push('--models', agShellQuote(tokens.join(',')));
    }
  }
  if (fingerprint) parts.push('--expect', agShellQuote(fingerprint));
  return parts.join(' ');
}

/** Pure notices for staged agent edits: review/QA turning off, data release, unknown cost. */
function agSetNotices(edits, workingMatrix, catalogModels = []) {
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
  const routed = workingMatrix?.agents ?? [];
  const shares = workingMatrix?.shares ?? [];

  for (const edit of edits) {
    const existing = routed.filter((entry) => entry.agent === edit.agent);
    if (edit.starter === 'temrax' && edit.remove) {
      if (existing.some((entry) => entry.duty === 'review' && entry.required !== null)) {
        add({
          check: true,
          text: `Review turns off for agent ${edit.agent}. Changes will merge without that review.`,
        });
      }
      if (existing.some((entry) => entry.duty === 'qa' && entry.required !== null)) {
        add({
          check: true,
          text: `The QA plan turns off for agent ${edit.agent}.`,
        });
      }
    }
    if (edit.starter === 'temrax' && !edit.remove) {
      const isQa = existing.some((entry) => entry.duty === 'qa');
      const isWork = existing.some((entry) => entry.duty === 'work');
      const op = isQa ? 'qa' : isWork ? null : 'review';
      if (op) {
        const sides = op === 'qa' ? ['base'] : ['base', 'candidate'];
        for (const item of edit.models) {
          const share = shares.find((entry) => entry.provider === item.provider);
          const needsMore =
            !share ||
            !share.operations.includes(op) ||
            sides.some((side) => !share.sides.includes(side));
          if (needsMore) {
            add({
              check: true,
              text: `${agProviderLabel(item.provider)} will newly receive project data for ${op} (${sides.join(' and ')}).`,
            });
          }
        }
      }
    }
    if (!edit.remove) {
      for (const item of edit.models) {
        if (!catalogNames.has(item.model)) {
          add({
            check: false,
            text: `No price is known for ${item.model}. Its cost will be recorded as unknown, not zero.`,
          });
        }
      }
    }
  }
  return notices;
}

/** Pure command builder for `temrax agents apply` (whole setup chooser). */
function agBuildApplyCommand(choice, fingerprint) {
  const parts = ['temrax', 'agents', 'apply', '--setup', choice.setup];
  if (choice.setup !== 'verify') {
    if (choice.writers.length > 0) parts.push('--writers', choice.writers.join(','));
    if (choice.reviewers.length > 0) parts.push('--reviewers', choice.reviewers.join(','));
    if (choice.setup === 'review-and-qa' && choice.qa) parts.push('--qa', choice.qa);
    if (choice.scope && choice.scope !== 'repository')
      parts.push('--scope', agShellQuote(choice.scope));
    if (choice.pay) parts.push('--pay', choice.pay);
  }
  if (fingerprint) parts.push('--expect', agShellQuote(fingerprint));
  return parts.join(' ');
}

function agCellKey(agent, starter) {
  return `${agent}@@${starter}`;
}

function agEqualChoice(a, b) {
  const norm = (choice) => {
    if (!choice) return null;
    const caller = Boolean(choice.callerModel);
    const profiles = (choice.profiles ?? []).map((p) => `${p.provider}/${p.model}:${p.effort}`);
    return !caller && profiles.length === 0 ? null : JSON.stringify({ caller, profiles });
  };
  return norm(a) === norm(b);
}

function agEditToChoice(edit) {
  if (edit.remove) return null;
  return {
    callerModel: edit.callerModel,
    profiles: edit.models.map((item) => ({
      id: `${item.model}-${item.effort}`,
      provider: item.provider,
      family: AG_PROVIDER_FAMILY[item.provider] ?? item.provider,
      model: item.model,
      effort: item.effort,
    })),
  };
}

function agAvailableModels(agentsData) {
  const byKey = new Map();
  for (const entry of agentsData.catalog?.models ?? []) {
    byKey.set(`${entry.provider}/${entry.model}`, {
      provider: entry.provider,
      model: entry.model,
      efforts: entry.efforts,
      apiEfforts: entry.apiEfforts,
    });
  }
  for (const entry of agentsData.workingConfig?.existingModels ?? []) {
    const key = `${entry.provider}/${entry.model}`;
    if (!byKey.has(key)) {
      const defaults = agentsData.providerEfforts?.[entry.provider];
      byKey.set(key, {
        provider: entry.provider,
        model: entry.model,
        efforts: defaults?.subscription ?? null,
        apiEfforts: defaults?.api ?? null,
      });
    }
  }
  return [...byKey.values()].sort(
    (a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model),
  );
}

function agEffortsFor(agentsData, provider, model, starter) {
  const isApi = starter === 'temrax' && agentsData.workingConfig?.route === 'api-first';
  const catalog = (agentsData.catalog?.models ?? []).find(
    (entry) => entry.provider === provider && entry.model === model,
  );
  if (catalog)
    return (isApi ? catalog.apiEfforts : catalog.efforts) ?? ['low', 'medium', 'high', 'xhigh'];
  const providerList = agentsData.providerEfforts?.[provider];
  const fallback = isApi ? providerList?.api : providerList?.subscription;
  return fallback ?? ['low', 'medium', 'high', 'xhigh'];
}

function agChoiceItems(choice) {
  if (!choice) return [];
  return [
    ...(choice.callerModel ? [{ kind: 'caller' }] : []),
    ...choice.profiles.map((profile) => ({ kind: 'profile', profile })),
  ];
}

function agRenderChoice(choice) {
  const items = agChoiceItems(choice);
  if (items.length === 0) return nothing();
  const [first, ...rest] = items;
  return h(
    'div',
    { class: 'ui-rm-cell' },
    h(
      'div',
      { class: 'ui-rm-primary' },
      first.kind === 'caller'
        ? h('span', { class: 'ui-rm-caller' }, 'Model of the caller')
        : setup(first.profile),
    ),
    rest.map((item, index) =>
      h(
        'div',
        { class: 'ui-rm-fallback' },
        h('span', { class: 'ui-rm-rank' }, `${index + 2}.`),
        item.kind === 'caller' ? h('span', null, 'Model of the caller') : setup(item.profile),
      ),
    ),
  );
}

function agOpenEditor(agentsData, mode, agent, starter, initialChoice) {
  const models = (initialChoice?.profiles ?? []).map((p) => ({
    provider: p.provider,
    model: p.model,
    effort: p.effort,
    custom: false,
  }));
  if (models.length === 0 && !initialChoice?.callerModel) {
    const firstModel = agAvailableModels(agentsData)[0];
    if (firstModel) {
      const efforts = agEffortsFor(agentsData, firstModel.provider, firstModel.model, starter);
      models.push({
        provider: firstModel.provider,
        model: firstModel.model,
        effort: efforts.includes('high') ? 'high' : efforts[0],
        custom: false,
      });
    }
  }
  AG_STATE.editor = {
    mode,
    agent: agent ?? '',
    starter: starter ?? 'claude-code',
    callerModel: Boolean(initialChoice?.callerModel),
    models,
    error: null,
  };
  show();
}

function agStageEdit(workingMatrix, edit) {
  const key = agCellKey(edit.agent, edit.starter);
  const original = workingMatrix?.matrix.find((row) => row.agent === edit.agent)?.set[edit.starter];
  const nextChoice = agEditToChoice(edit);
  if (agEqualChoice(original, nextChoice)) AG_STATE.staged.delete(key);
  else AG_STATE.staged.set(key, edit);
}

function agEditorPanel(agentsData, workingMatrix) {
  const ed = AG_STATE.editor;
  if (!ed) return null;
  const available = agAvailableModels(agentsData);
  const availableSet = new Set(available.map((m) => `${m.provider}/${m.model}`));
  const isClient = ed.starter !== 'temrax';

  const commit = () => {
    const agent = ed.agent.trim();
    if (!AG_AGENT_ID.test(agent)) {
      ed.error =
        'Agent name must be lowercase letters, digits, hyphens or underscores (e.g. implementer).';
      show();
      return;
    }
    const existingRow = workingMatrix?.matrix.find((row) => row.agent === agent);
    const hasTemrax =
      Boolean(existingRow?.set.temrax) && !AG_STATE.staged.get(agCellKey(agent, 'temrax'))?.remove;
    const hasClient = AG_STARTERS.some(
      ([s]) =>
        s !== 'temrax' &&
        (Boolean(existingRow?.set[s]) ||
          (AG_STATE.staged.has(agCellKey(agent, s)) &&
            !AG_STATE.staged.get(agCellKey(agent, s)).remove)) &&
        !AG_STATE.staged.get(agCellKey(agent, s))?.remove,
    );
    if (ed.starter !== 'temrax' && hasTemrax) {
      ed.error = `${agent} is started by Smart API Router. Remove its router entry first, or edit it in that column.`;
      show();
      return;
    }
    if (ed.starter === 'temrax' && hasClient) {
      ed.error = `${agent} is a client agent. Remove its client entries first, or choose a client column.`;
      show();
      return;
    }
    const cleaned = ed.models
      .map((item) => ({
        provider: item.provider,
        model: item.model.trim(),
        effort: item.effort.trim(),
      }))
      .filter((item) => item.model.length > 0);
    if (!ed.callerModel && cleaned.length === 0) {
      ed.error = 'Choose at least one model (or use Remove to clear this cell).';
      show();
      return;
    }
    const seen = new Set();
    for (const item of cleaned) {
      if (!item.effort || !/^[a-z][a-z0-9_-]*$/u.test(item.effort)) {
        ed.error = `Choose a valid effort for ${item.model}.`;
        show();
        return;
      }
      const sig = `${item.provider}/${item.model}:${item.effort}`;
      if (seen.has(sig)) {
        ed.error = `Each model and effort may appear only once (${item.model}:${item.effort}).`;
        show();
        return;
      }
      seen.add(sig);
    }
    agStageEdit(workingMatrix, {
      agent,
      starter: ed.starter,
      remove: false,
      callerModel: isClient && ed.callerModel,
      models: cleaned,
    });
    AG_STATE.editor = null;
    show();
  };

  const rows = ed.models.map((item, idx) => {
    const key = `${item.provider}/${item.model}`;
    const isCustom = item.custom || !availableSet.has(key);
    const efforts = agEffortsFor(agentsData, item.provider, item.model, ed.starter);
    const effortOptions = efforts.includes(item.effort) ? efforts : [...efforts, item.effort];

    const modelSelect = h(
      'select',
      {
        class: 'tx-input ui-rm-select',
        'aria-label': `Choice ${idx + 1} model`,
        onchange: (event) => {
          const value = event.target.value;
          if (value === '__custom__') {
            item.custom = true;
            show();
            return;
          }
          const slash = value.indexOf('/');
          item.provider = value.slice(0, slash);
          item.model = value.slice(slash + 1);
          item.custom = false;
          const nextEfforts = agEffortsFor(agentsData, item.provider, item.model, ed.starter);
          if (!nextEfforts.includes(item.effort))
            item.effort = nextEfforts.includes('high') ? 'high' : nextEfforts[0];
          show();
        },
      },
      [
        ...AG_PROVIDERS.map(([prov, label]) => {
          const group = available.filter((m) => m.provider === prov);
          if (group.length === 0) return null;
          return h(
            'optgroup',
            { label },
            group.map((m) =>
              h(
                'option',
                {
                  value: `${m.provider}/${m.model}`,
                  selected: !isCustom && key === `${m.provider}/${m.model}`,
                },
                m.model,
              ),
            ),
          );
        }),
        h('option', { value: '__custom__', selected: isCustom }, 'Other model (enter name)...'),
      ],
    );

    const effortSelect = h(
      'select',
      {
        class: 'tx-input ui-rm-effort-select',
        'aria-label': `Choice ${idx + 1} effort`,
        onchange: (event) => {
          item.effort = event.target.value;
        },
      },
      effortOptions.map((eff) => h('option', { value: eff, selected: item.effort === eff }, eff)),
    );

    const customFields = isCustom
      ? h(
          'div',
          { class: 'ui-rm-custom-row' },
          h(
            'select',
            {
              class: 'tx-input ui-rm-provider-select',
              'aria-label': `Choice ${idx + 1} provider`,
              onchange: (event) => {
                item.provider = event.target.value;
                show();
              },
            },
            AG_PROVIDERS.map(([prov, label]) =>
              h('option', { value: prov, selected: item.provider === prov }, label),
            ),
          ),
          h('input', {
            class: 'tx-input ui-rm-model-input',
            type: 'text',
            placeholder: 'e.g. gpt-6.5-nova',
            'aria-label': `Choice ${idx + 1} custom model name`,
            value: item.model,
            oninput: (event) => {
              item.model = event.target.value;
            },
          }),
        )
      : null;

    const moveButtons = h(
      'div',
      { class: 'ui-rm-row-actions' },
      h(
        'button',
        {
          class: 'tx-btn ui-rm-icon-btn',
          type: 'button',
          disabled: idx === 0,
          'aria-label': `Move choice ${idx + 1} up`,
          onclick: () => {
            const copy = ed.models[idx];
            ed.models[idx] = ed.models[idx - 1];
            ed.models[idx - 1] = copy;
            show();
          },
        },
        '↑',
      ),
      h(
        'button',
        {
          class: 'tx-btn ui-rm-icon-btn',
          type: 'button',
          disabled: idx === ed.models.length - 1,
          'aria-label': `Move choice ${idx + 1} down`,
          onclick: () => {
            const copy = ed.models[idx];
            ed.models[idx] = ed.models[idx + 1];
            ed.models[idx + 1] = copy;
            show();
          },
        },
        '↓',
      ),
      h(
        'button',
        {
          class: 'tx-btn ui-rm-icon-btn',
          type: 'button',
          'aria-label': `Remove choice ${idx + 1}`,
          onclick: () => {
            ed.models.splice(idx, 1);
            show();
          },
        },
        'Remove',
      ),
    );

    return h(
      'div',
      { class: 'ui-rm-picker-row' },
      h(
        'div',
        { class: 'ui-rm-picker-main' },
        h('span', { class: 'ui-rm-rank' }, `${idx + 1}.`),
        modelSelect,
        effortSelect,
        moveButtons,
      ),
      customFields,
    );
  });

  const addFields =
    ed.mode === 'add'
      ? h(
          'div',
          { class: 'ui-rm-editor-add-fields' },
          h(
            'label',
            { class: 'tx-field' },
            'Agent name',
            h('input', {
              class: 'tx-input',
              type: 'text',
              placeholder: 'e.g. implementer-risk',
              value: ed.agent,
              oninput: (event) => {
                ed.agent = event.target.value;
              },
            }),
          ),
          h(
            'label',
            { class: 'tx-field' },
            'Column',
            h(
              'select',
              {
                class: 'tx-input',
                onchange: (event) => {
                  ed.starter = event.target.value;
                  if (ed.starter === 'temrax') ed.callerModel = false;
                  show();
                },
              },
              AG_STARTERS.map(([id, label]) =>
                h('option', { value: id, selected: ed.starter === id }, label),
              ),
            ),
          ),
        )
      : null;

  const canRemove =
    ed.mode === 'cell' &&
    (Boolean(workingMatrix?.matrix.find((r) => r.agent === ed.agent)?.set[ed.starter]) ||
      AG_STATE.staged.has(agCellKey(ed.agent, ed.starter)));

  return h(
    'div',
    { class: 'tx-pad ui-rm-editor', role: 'region', 'aria-label': 'Edit agent cell' },
    h(
      'div',
      { class: 'ui-rm-editor-head' },
      h(
        'h3',
        null,
        ed.mode === 'add'
          ? 'Add an agent'
          : ['Edit ', code(ed.agent), ' in ', AG_STARTER_LABEL[ed.starter] ?? ed.starter],
      ),
      h(
        'button',
        {
          class: 'tx-btn ui-rm-icon-btn',
          type: 'button',
          onclick: () => {
            AG_STATE.editor = null;
            show();
          },
        },
        'Cancel',
      ),
    ),
    addFields,
    isClient
      ? h(
          'label',
          { class: 'ui-rm-check' },
          h('input', {
            type: 'checkbox',
            checked: ed.callerModel,
            onchange: (event) => {
              ed.callerModel = event.target.checked;
              show();
            },
          }),
          'Try the model of the calling session first',
        )
      : null,
    h('div', { class: 'ui-rm-picker-list' }, rows),
    ed.error ? h('div', { class: 'tx-note tx-error' }, h('p', null, ed.error)) : null,
    h(
      'div',
      { class: 'tx-row' },
      h(
        'button',
        {
          class: 'tx-btn ui-rm-icon-btn',
          type: 'button',
          onclick: () => {
            const nextModel = available[0] ?? { provider: 'openai', model: 'gpt-6.1-sol' };
            const efforts = agEffortsFor(
              agentsData,
              nextModel.provider,
              nextModel.model,
              ed.starter,
            );
            ed.models.push({
              provider: nextModel.provider,
              model: nextModel.model,
              effort: efforts.includes('high') ? 'high' : efforts[0],
              custom: false,
            });
            show();
          },
        },
        '+ Add replacement',
      ),
      h('button', { class: 'tx-btn tx-primary', type: 'button', onclick: commit }, 'Keep change'),
      canRemove
        ? h(
            'button',
            {
              class: 'tx-btn',
              type: 'button',
              onclick: () => {
                agStageEdit(workingMatrix, {
                  agent: ed.agent,
                  starter: ed.starter,
                  remove: true,
                  callerModel: false,
                  models: [],
                });
                AG_STATE.editor = null;
                show();
              },
            },
            'Remove from this column',
          )
        : null,
    ),
  );
}

function agPendingPanel(agentsData, workingMatrix) {
  if (AG_STATE.staged.size === 0) return null;
  const edits = [...AG_STATE.staged.values()];
  const working = agentsData.report.workingFolder;
  const fingerprint = working.state === 'read' ? working.fingerprint : null;
  const cmd = agBuildSetCommand(
    edits,
    fingerprint,
    agentsData.catalog?.models ?? [],
    agentsData.workingConfig?.existingModels ?? [],
  );
  const notices = agSetNotices(edits, workingMatrix, agentsData.catalog?.models ?? []);
  const isFirstSetup = agentsData.report.inEffect.state === 'missing';

  const describeEdit = (edit) => {
    const place = AG_STARTER_LABEL[edit.starter] ?? edit.starter;
    if (edit.remove) return `Remove ${edit.agent} from ${place}`;
    const list = [
      ...(edit.callerModel ? ['model of the caller'] : []),
      ...edit.models.map((item) => `${item.model}:${item.effort}`),
    ];
    return `Set ${edit.agent} in ${place} to ${list.join(' → ')}`;
  };

  return h(
    'div',
    { class: 'tx-pad ui-rm-pending', role: 'region', 'aria-label': 'Staged agent changes' },
    h(
      'div',
      { class: 'ui-rm-editor-head' },
      h('h3', null, `Changes to copy (${plural(edits.length, 'cell')})`),
      h(
        'button',
        {
          class: 'tx-btn ui-rm-icon-btn',
          type: 'button',
          onclick: () => {
            AG_STATE.staged.clear();
            show();
          },
        },
        'Discard all',
      ),
    ),
    h(
      'ul',
      { class: 'ui-rm-pending-list' },
      edits.map((edit) =>
        h(
          'li',
          { class: 'ui-rm-pending-item' },
          h('span', null, describeEdit(edit)),
          h(
            'button',
            {
              class: 'tx-btn ui-rm-icon-btn',
              type: 'button',
              onclick: () => {
                AG_STATE.staged.delete(agCellKey(edit.agent, edit.starter));
                show();
              },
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
          notices.map((entry) =>
            h(
              'div',
              { class: entry.check ? 'tx-note tx-warn' : 'tx-note ui-rm-info' },
              h('strong', null, entry.check ? 'Check before copying' : 'Note'),
              h('p', null, entry.text),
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
  );
}

function agMatrixPanel(agentsData) {
  const { report } = agentsData;
  const mainMatrix = report.inEffect.state === 'read' ? report.inEffect.matrix : null;
  const workingMatrix = report.workingFolder.state === 'read' ? report.workingFolder.matrix : null;
  const active = workingMatrix ?? mainMatrix;
  const compare =
    mainMatrix !== null && workingMatrix !== null && report.workingFolder.agentsDiffer === true;
  const editable = workingMatrix !== null;

  const dutyByAgent = new Map();
  for (const source of [mainMatrix, workingMatrix]) {
    for (const entry of source?.agents ?? []) {
      if (!dutyByAgent.has(entry.agent)) dutyByAgent.set(entry.agent, entry.duty);
    }
  }

  const orderedAgents = [];
  const addAgentName = (name) => {
    if (!orderedAgents.includes(name) && !agIsReviewAgent(name, dutyByAgent.get(name) ?? null))
      orderedAgents.push(name);
  };
  for (const row of active?.matrix ?? []) addAgentName(row.agent);
  if (compare) {
    for (const row of mainMatrix.matrix) addAgentName(row.agent);
  }
  for (const edit of AG_STATE.staged.values()) {
    if (!edit.remove) addAgentName(edit.agent);
  }

  const byGroup = new Map(AG_GROUP_ORDER.map((group) => [group, []]));
  for (const agent of orderedAgents) {
    const group = agGroupOf(agent, dutyByAgent.get(agent) ?? null);
    byGroup.get(group).push(agent);
  }

  const soloQa =
    new Set(
      (active?.agents ?? []).filter((entry) => entry.duty === 'qa').map((entry) => entry.agent),
    ).size === 1;

  const bodyRows = [];
  let rowIndex = 0;
  for (const groupName of AG_GROUP_ORDER) {
    const list = byGroup.get(groupName);
    if (!list || list.length === 0) continue;
    bodyRows.push(
      h('tr', { class: 'ui-ag-group' }, h('th', { colspan: '5', scope: 'rowgroup' }, groupName)),
    );
    for (const agent of list) {
      rowIndex += 1;
      const mainRow = mainMatrix?.matrix.find((row) => row.agent === agent);
      const workingRow = workingMatrix?.matrix.find((row) => row.agent === agent);
      const cells = AG_STARTERS.map(([starter, starterLabel]) => {
        const mainChoice = mainRow?.set[starter];
        const workingChoice = workingRow?.set[starter];
        const staged = AG_STATE.staged.get(agCellKey(agent, starter));
        const shownChoice = staged ? agEditToChoice(staged) : (workingChoice ?? mainChoice);
        const isEditing =
          AG_STATE.editor?.mode === 'cell' &&
          AG_STATE.editor.agent === agent &&
          AG_STATE.editor.starter === starter;
        const differs = compare && !agEqualChoice(mainChoice, workingChoice);

        let content;
        if (staged) {
          content = h(
            'div',
            { class: 'ui-rm-cell-staged' },
            h('span', { class: 'ui-rm-diff-label ui-rm-diff-working' }, 'Staged change'),
            shownChoice ? agRenderChoice(shownChoice) : h('span', { class: 'tx-muted' }, 'Removed'),
          );
        } else if (differs) {
          content = h(
            'div',
            { class: 'ui-rm-diff-stack' },
            h(
              'div',
              { class: 'ui-rm-diff-part' },
              h('span', { class: 'ui-rm-diff-label' }, 'In effect on main'),
              agRenderChoice(mainChoice),
            ),
            h(
              'div',
              { class: 'ui-rm-diff-part' },
              h('span', { class: 'ui-rm-diff-label ui-rm-diff-working' }, 'Working folder'),
              agRenderChoice(workingChoice),
            ),
          );
        } else {
          content = agRenderChoice(shownChoice);
        }

        const editButton =
          editable && AG_STATE.edit
            ? h(
                'span',
                { class: 'ui-ag-edit-slot' },
                h(
                  'button',
                  {
                    class: 'tx-btn ui-rm-cell-btn',
                    type: 'button',
                    'aria-label': `${shownChoice ? 'Edit' : 'Set'} ${agent} in ${starterLabel}`,
                    onclick: () => agOpenEditor(agentsData, 'cell', agent, starter, shownChoice),
                  },
                  shownChoice ? 'Edit' : '+',
                ),
              )
            : null;

        const cls = [
          staged ? 'ui-rm-cell-pending' : differs ? 'ui-rm-cell-diff' : '',
          isEditing ? 'ui-rm-cell-editing' : '',
        ]
          .filter(Boolean)
          .join(' ');
        return h('td', { class: cls || null, 'data-label': starterLabel }, content, editButton);
      });
      const statsKey = `agent:${agent}`;
      const isOpen = AG_STATE.openStats.has(statsKey);
      const statsId = `ag-stats-${rowIndex}`;
      const toggleStats = () => {
        if (AG_STATE.openStats.has(statsKey)) AG_STATE.openStats.delete(statsKey);
        else AG_STATE.openStats.add(statsKey);
        show();
      };
      const rowClicked = (event) => {
        if (event.target.closest('button, a, input, select')) return;
        const sel = typeof getSelection === 'function' ? getSelection() : null;
        if (event.detail > 2 || (event.detail === 1 && sel && !sel.isCollapsed)) return;
        toggleStats();
      };
      const toggleBtn = h(
        'button',
        {
          class: 'tx-sort ui-fold ui-ag-row-toggle',
          type: 'button',
          'aria-expanded': String(isOpen),
          'aria-controls': statsId,
          'data-keep': `ag-stats-${agent}`,
          onclick: toggleStats,
        },
        arrow('closed'),
        code(agent),
      );
      bodyRows.push(
        h(
          'tr',
          { class: 'ui-row ui-ag-agent-row', onclick: rowClicked },
          h('th', { scope: 'row' }, toggleBtn),
          cells,
        ),
      );
      if (isOpen) {
        const isRouter = Boolean(workingRow?.set.temrax ?? mainRow?.set.temrax);
        const rawDuty = dutyByAgent.get(agent) ?? null;
        const duty = rawDuty === 'review' && !agIsReviewAgent(agent, rawDuty) ? 'other' : rawDuty;
        const stats = agStatsFor(DATA.cost ?? null, DATA.generatedAt, agent, {
          kind: isRouter ? 'router' : 'client',
          duty,
          soloQa,
        });
        bodyRows.push(
          h(
            'tr',
            { class: 'ui-below ui-ag-stats-row', id: statsId },
            h('td', { class: 'ui-inside', colspan: '5' }, agRenderStatsBox(stats)),
          ),
        );
      }
    }
  }

  const headActions = editable
    ? h(
        'div',
        { class: 'tx-row' },
        h(
          'button',
          {
            class: `tx-btn${AG_STATE.edit ? ' tx-primary' : ''}`,
            type: 'button',
            'aria-pressed': String(AG_STATE.edit),
            onclick: () => {
              AG_STATE.edit = !AG_STATE.edit;
              if (!AG_STATE.edit) AG_STATE.editor = null;
              show();
            },
          },
          AG_STATE.edit ? 'Done' : 'Edit agents',
        ),
        AG_STATE.edit
          ? h(
              'button',
              {
                class: 'tx-btn',
                type: 'button',
                onclick: () => agOpenEditor(agentsData, 'add', '', 'claude-code', null),
              },
              '+ Add agent',
            )
          : null,
      )
    : null;

  return h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'ag-matrix-title' },
    h(
      'div',
      { class: 'tx-pad ui-head' },
      h('div', { class: 'ui-ag-bar' }, h('h2', { id: 'ag-matrix-title' }, 'Agents'), headActions),
      muted(
        compare
          ? 'First choice in bold, replacements below it. Highlighted cells differ between main and your working folder.'
          : 'First choice in bold, the replacements below it in their order.',
      ),
    ),
    h(
      'div',
      { class: 'tx-scroll ui-whole' },
      h(
        'table',
        { class: 'tx-table ui-rm-matrix ui-stacked ui-ag-stacked' },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            h('th', { scope: 'col' }, 'Agent'),
            AG_STARTERS.map(([, label]) => h('th', { scope: 'col' }, label)),
          ),
        ),
        h('tbody', null, bodyRows),
      ),
    ),
    agEditorPanel(agentsData, workingMatrix),
    agPendingPanel(agentsData, workingMatrix),
    h(
      'div',
      { class: 'tx-pad ui-end' },
      muted(
        'What stands under a client is what this project wants there. What stands under the router is started by Temrax itself. Click any row for its last 30 days.',
      ),
    ),
  );
}

function agVendorReviewAgent(matrix, providerId) {
  if (!matrix) return null;
  const reviewEntries = matrix.agents.filter(
    (entry) => entry.provider === providerId && agIsReviewAgent(entry.agent, entry.duty),
  );
  if (reviewEntries.length === 0) return null;
  const sorted = [...reviewEntries].sort((a, b) => a.place - b.place);
  return sorted[0];
}

function agPairingLabel(pairing) {
  if (!pairing) return h('span', { class: 'tx-muted' }, '– nobody');
  if (pairing.code === 'author_unknown') return agState('tx-warn', '!', 'Author unknown');
  if (pairing.code === 'no_eligible_profile')
    return agState('tx-warn', '!', 'No eligible reviewer');
  if (pairing.code === 'first_review_missing')
    return h('span', { class: 'tx-muted' }, 'Needs first review');
  if (pairing.code === 'provider_data_missing' || pairing.code === 'provider_data_unreleased')
    return agState('tx-warn', '!', 'Data not released');
  if (pairing.code) return agState('tx-warn', '!', pairing.code);
  return null;
}

function agVendorCell(pairing, pickFallback, label) {
  const err = !pickFallback ? agPairingLabel(pairing) : null;
  if (err) return h('td', { 'data-label': label }, err);
  const profile = pickFallback ? pairing?.fallback : pairing?.reviewer;
  if (!profile)
    return h('td', { 'data-label': label }, h('span', { class: 'tx-muted' }, '– nobody'));
  // Never display a vendor as first reviewer of its own work.
  if (!pickFallback && profile.family === pairing.author.family) {
    return h('td', { 'data-label': label }, agState('tx-warn', '!', 'No eligible reviewer'));
  }
  return h(
    'td',
    { 'data-label': label },
    h('span', { class: 'ui-ag-vendor' }, agProviderLabel(profile.provider)),
    sub(setup(profile)),
  );
}

function agAgentListCell(profiles, pairing, isFallback, label) {
  const err = !isFallback ? agPairingLabel(pairing) : null;
  if (err) return h('td', { 'data-label': label }, err);
  const list = profiles.filter(Boolean);
  if (list.length === 0)
    return h('td', { 'data-label': label }, h('span', { class: 'tx-muted' }, '– nobody'));
  const [first, ...rest] = list;
  return h(
    'td',
    { 'data-label': label },
    h(
      'div',
      { class: 'ui-rm-cell' },
      h('div', { class: 'ui-rm-primary' }, setup(first)),
      rest.map((item, idx) =>
        h(
          'div',
          { class: 'ui-rm-fallback' },
          h('span', { class: 'ui-rm-rank' }, `${idx + 2}.`),
          setup(item),
        ),
      ),
    ),
  );
}

function agCrossModelPanel(agentsData) {
  const { report } = agentsData;
  const workingMatrix = report.workingFolder.state === 'read' ? report.workingFolder.matrix : null;
  const active = agActiveMatrix(report);
  const pairings = active?.pairings ?? [];
  const reviewAgents = [...new Set(pairings.map((p) => p.agent))];
  const firstAgent = reviewAgents[0] ?? 'review';
  const secondAgent = reviewAgents[1] ?? null;

  const modeToggle = h(
    'div',
    { class: 'ui-ag-seg', role: 'group', 'aria-label': 'How to view cross-model review' },
    [
      ['vendor', 'By vendor'],
      ['agent', 'By agent'],
    ].map(([id, label]) =>
      h(
        'button',
        {
          type: 'button',
          'aria-pressed': String(AG_STATE.reviewMode === id),
          onclick: () => {
            AG_STATE.reviewMode = id;
            show();
          },
        },
        label,
      ),
    ),
  );

  // Build rows: always show Anthropic, OpenAI, Google plus any extra families or model exceptions.
  const rowSpecs = [];
  const seenKey = new Set();
  for (const [providerId, label, , , , family] of AG_PROVIDERS) {
    const match = pairings.filter((p) => p.agent === firstAgent && p.author.family === family);
    if (match.length === 0) {
      rowSpecs.push({ key: `${family}:`, label, model: null, family, providerId });
      seenKey.add(`${family}:`);
      continue;
    }
    const base = match.find((p) => p.author.model === null);
    if (base) {
      rowSpecs.push({ key: `${family}:`, label, model: null, family, providerId });
      seenKey.add(`${family}:`);
    }
    for (const p of match) {
      if (p.author.model !== null) {
        const k = `${family}:${p.author.model}`;
        if (!seenKey.has(k)) {
          rowSpecs.push({ key: k, label, model: p.author.model, family, providerId });
          seenKey.add(k);
        }
      }
    }
  }
  for (const p of pairings) {
    if (p.agent !== firstAgent) continue;
    const k = `${p.author.family}:${p.author.model ?? ''}`;
    if (seenKey.has(k)) continue;
    const prov = AG_FAMILY_PROVIDER[p.author.family] ?? p.author.family;
    rowSpecs.push({
      key: k,
      label: agProviderLabel(prov),
      model: p.author.model,
      family: p.author.family,
      providerId: prov,
    });
    seenKey.add(k);
  }

  const findPairing = (agentName, spec) =>
    agentName
      ? (pairings.find(
          (p) =>
            p.agent === agentName &&
            p.author.family === spec.family &&
            p.author.model === spec.model,
        ) ?? null)
      : null;

  let body;
  if (AG_STATE.reviewMode === 'vendor') {
    const cards = h(
      'div',
      { class: 'ui-ag-three' },
      AG_PROVIDERS.map(([providerId, label]) => {
        const entry = agVendorReviewAgent(active, providerId);
        return h(
          'div',
          { class: 'ui-ag-card' },
          h('span', { class: 'ui-ag-vendor' }, `${label} reviews with`),
          entry ? setup(entry) : h('span', { class: 'tx-muted' }, 'Not configured in review list'),
          sub('One agent for every review this vendor gives'),
        );
      }),
    );

    const vendorRows = rowSpecs
      .filter((spec) => spec.model === null)
      .map((spec) => {
        const p1 = findPairing(firstAgent, spec);
        const p2 = findPairing(secondAgent, spec);
        return h(
          'tr',
          null,
          h('th', { scope: 'row' }, spec.label),
          agVendorCell(p1, false, 'First review'),
          agVendorCell(p1, true, 'If unavailable'),
          agVendorCell(p2, false, 'Second review (risk)'),
        );
      });

    body = [
      cards,
      h(
        'div',
        { class: 'tx-scroll ui-whole' },
        h(
          'table',
          { class: 'tx-table ui-rm-pairings ui-stacked ui-ag-stacked' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              h('th', { scope: 'col' }, 'Work written by'),
              h('th', { scope: 'col' }, 'First review'),
              h('th', { scope: 'col' }, 'If unavailable'),
              h('th', { scope: 'col' }, 'Second review (risk)'),
            ),
          ),
          h('tbody', null, vendorRows),
        ),
      ),
      h(
        'div',
        { class: 'tx-pad ui-end' },
        muted(
          'Showing who reviews each vendor from the active review list. Per-vendor review choices will appear here once configured.',
        ),
      ),
    ];
  } else {
    const agentRows = rowSpecs.map((spec) => {
      const p1 = findPairing(firstAgent, spec);
      const p2 = findPairing(secondAgent, spec);
      const headerCell = spec.model
        ? h('th', { scope: 'row' }, 'only ', h('span', { class: 'ui-setup' }, spec.model))
        : h('th', { scope: 'row' }, spec.label);
      return h(
        'tr',
        { class: spec.model ? 'ui-ag-exc' : null },
        headerCell,
        agAgentListCell([p1?.reviewer], p1, false, 'First review'),
        agAgentListCell([p1?.fallback], p1, true, 'If unavailable'),
        agAgentListCell([p2?.reviewer, p2?.fallback], p2, false, 'Second review (risk)'),
      );
    });

    const editReviewBtn =
      workingMatrix && AG_STATE.edit
        ? h(
            'div',
            { class: 'tx-row ui-ag-edit-slot' },
            reviewAgents.map((agentName) => {
              const row = workingMatrix.matrix.find((r) => r.agent === agentName);
              return h(
                'button',
                {
                  class: 'tx-btn',
                  type: 'button',
                  onclick: () =>
                    agOpenEditor(agentsData, 'cell', agentName, 'temrax', row?.set.temrax ?? null),
                },
                `Edit ${agentName} list`,
              );
            }),
          )
        : null;

    body = [
      h(
        'div',
        { class: 'tx-scroll ui-whole' },
        h(
          'table',
          { class: 'tx-table ui-rm-pairings ui-stacked ui-ag-stacked' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              h('th', { scope: 'col' }, 'Work written by'),
              h('th', { scope: 'col' }, 'First review'),
              h('th', { scope: 'col' }, 'If unavailable'),
              h('th', { scope: 'col' }, 'Second review (risk)'),
            ),
          ),
          h('tbody', null, agentRows),
        ),
      ),
      h(
        'div',
        { class: 'tx-pad ui-end' },
        muted(
          'A row for a vendor holds for all its models. A row below it holds for one model and wins.',
        ),
        editReviewBtn,
      ),
    ];
  }

  const configuredReviewAgents = [];
  const addReviewAgent = (name) => {
    if (name && !configuredReviewAgents.includes(name)) configuredReviewAgents.push(name);
  };
  for (const name of reviewAgents) addReviewAgent(name);
  for (const row of active?.matrix ?? []) {
    const duty = active?.agents?.find((entry) => entry.agent === row.agent)?.duty ?? null;
    if (agIsReviewAgent(row.agent, duty)) addReviewAgent(row.agent);
  }
  const soloReview = configuredReviewAgents.length === 1;
  const reviewActivity =
    configuredReviewAgents.length > 0
      ? h(
          'div',
          { class: 'tx-pad ui-ag-review-activity' },
          h('h3', { class: 'ui-ag-subhead' }, `Review agents · last ${AG_WINDOW_DAYS} days`),
          h(
            'div',
            { class: 'ui-ag-review-list' },
            configuredReviewAgents.map((agentName, idx) => {
              const key = `review:${agentName}`;
              const isOpen = AG_STATE.openStats.has(key);
              const boxId = `ag-review-stats-${idx + 1}`;
              const toggle = () => {
                if (AG_STATE.openStats.has(key)) AG_STATE.openStats.delete(key);
                else AG_STATE.openStats.add(key);
                show();
              };
              return h(
                'div',
                { class: 'ui-ag-review-item' },
                h(
                  'button',
                  {
                    class: 'tx-sort ui-fold ui-ag-row-toggle',
                    type: 'button',
                    'aria-expanded': String(isOpen),
                    'aria-controls': boxId,
                    'data-keep': `ag-review-stats-${agentName}`,
                    onclick: toggle,
                  },
                  arrow('closed'),
                  code(agentName),
                ),
                isOpen
                  ? h(
                      'div',
                      { class: 'ui-ag-review-panel', id: boxId },
                      agRenderStatsBox(
                        agStatsFor(DATA.cost ?? null, DATA.generatedAt, agentName, {
                          kind: 'router',
                          duty: 'review',
                          soloReview,
                        }),
                      ),
                    )
                  : null,
              );
            }),
          ),
        )
      : null;

  return h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'ag-cross-title' },
    h(
      'div',
      { class: 'tx-pad ui-head' },
      h(
        'div',
        { class: 'ui-ag-bar' },
        h('h2', { id: 'ag-cross-title' }, 'Cross-model review'),
        modeToggle,
      ),
      muted(
        'Who reviews whose work. The first review never comes from the vendor that wrote the change.',
      ),
    ),
    body,
    reviewActivity,
  );
}

function agInitSetup(agentsData) {
  if (AG_STATE.setup) return AG_STATE.setup;
  const active = agActiveMatrix(agentsData.report);
  const working = agentsData.workingConfig;
  const setup = active?.setup === 'qa' ? 'review-and-qa' : (active?.setup ?? 'review-and-qa');
  const writers = working?.writers?.length ? [...working.writers] : ['claude', 'codex'];
  const pay = working?.route === 'api-first' ? 'api' : 'subscription';
  const scope =
    working?.scope === 'repository' || !working?.scope ? 'repository' : working.scope.join(', ');
  AG_STATE.setup = { setup, writers, pay, scope, reviewers: [], qa: '' };
  return AG_STATE.setup;
}

function agEmptyPanel(agentsData) {
  const s = agInitSetup(agentsData);
  const working = agentsData.report.workingFolder;
  const fingerprint = working.state === 'read' ? working.fingerprint : null;
  const cmd = agBuildApplyCommand(s, fingerprint);

  return h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'ag-empty-title' },
    h(
      'div',
      { class: 'tx-pad ui-head' },
      h('h2', { id: 'ag-empty-title' }, 'No agents configured yet'),
      muted(
        'Choose how Temrax should check changes in this project, then run the command in your project folder.',
      ),
    ),
    h(
      'div',
      { class: 'tx-pad ui-rm-empty' },
      h(
        'fieldset',
        { class: 'ui-rm-opts' },
        h('legend', null, 'Choose a setup'),
        AG_SETUP_CARDS.map(([value, title, desc]) =>
          h(
            'label',
            { class: 'ui-rm-opt' },
            h('input', {
              type: 'radio',
              name: 'ag-setup',
              value,
              checked: s.setup === value,
              onchange: () => {
                s.setup = value;
                show();
              },
            }),
            h('strong', null, title),
            h('span', { class: 'ui-rm-opt-desc' }, desc),
          ),
        ),
      ),
      s.setup !== 'verify'
        ? h(
            'fieldset',
            { class: 'ui-rm-group' },
            h('legend', null, 'Who writes code here'),
            h(
              'div',
              { class: 'ui-rm-checks' },
              AG_WRITER_LIST.map(({ client, writer }) =>
                h(
                  'label',
                  { class: 'ui-rm-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: s.writers.includes(writer),
                    onchange: (event) => {
                      if (event.target.checked) {
                        if (!s.writers.includes(writer)) s.writers.push(writer);
                      } else if (s.writers.length > 1) {
                        s.writers = s.writers.filter((item) => item !== writer);
                      }
                      show();
                    },
                  }),
                  client,
                ),
              ),
            ),
          )
        : null,
      h(
        'div',
        { class: 'ui-rm-setup-cmd' },
        h('p', null, 'Copy and run this command in your project folder:'),
        command(cmd),
      ),
      agDeliveryBox(agentsData.report.inEffect.state === 'missing'),
    ),
  );
}

function drawAgents() {
  const head = h(
    'div',
    { class: 'tx-intro' },
    h('h1', { id: 'title', tabindex: -1 }, 'Agents in the Matrix'),
    standing(),
    muted(
      'Which model does which work, in each client and through the Smart API Router. It reads ',
      code('temrax.config.json'),
      ' on the main branch.',
    ),
  );
  const agentsData = DATA.agents ?? null;
  if (!agentsData || !agentsData.report) {
    return [
      head,
      note('Agents not included', [
        'This page was generated without agent matrix data. Run ',
        code('temrax ui'),
        ' to refresh.',
      ]),
    ];
  }
  const { report } = agentsData;
  const hasAny =
    (report.workingFolder.state === 'read' &&
      (report.workingFolder.matrix.matrix.length > 0 ||
        report.workingFolder.matrix.agents.length > 0)) ||
    (report.inEffect.state === 'read' &&
      (report.inEffect.matrix.matrix.length > 0 || report.inEffect.matrix.agents.length > 0));

  if (!hasAny) return [head, agEmptyPanel(agentsData)];
  return [head, agMatrixPanel(agentsData), agCrossModelPanel(agentsData)];
}

if (typeof addArea === 'function') {
  addArea({
    id: 'agents',
    title: 'Agents',
    draw: drawAgents,
  });
}
