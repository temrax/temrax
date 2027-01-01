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
  fingerprint: undefined,
  stale: null,
  edit: false,
  reviewMode: null,
  review: {},
  reviewEdits: new Map(),
  staged: new Map(),
  editor: null,
  setup: null,
  openStats: new Set(),
  examplesOpen: false,
  standardOpen: false,
  modelsOpen: false,
  modelsRefreshing: false,
  modelsStatus: null,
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
  const since = now - AG_WINDOW_DAYS * AG_DAY_MS;
  const recent = (at) => {
    const end = Date.parse(at);
    return end >= since && end <= now;
  };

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
  let groupedTime = false;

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
      // The cost model may retain only a sum. A group average is not a sample.
      if (entry.timed === 1) samples.push(entry.seconds);
      else groupedTime = true;
    }
  }

  const noDataReason = isRouter
    ? 'No jobs recorded in the last 30 days'
    : 'No sessions recorded for this agent in the last 30 days';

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
        costNotes.push('API equivalent. Amount paid is unknown.');
      } else if (paidBy.size === 0) {
        costNotes.push('API equivalent. Payment method not recorded.');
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
  if (groupedTime) {
    medianReason = 'Only combined durations recorded for some jobs';
  } else if (samples.length === 0) {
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
    outcomeNotes = [`${plural(stats.outcomes.total, 'review')} recorded`];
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
        isRouter ? 'Smart API Router' : ['Sessions recorded under ', code(stats.agent)],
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

function agProvidersByModel(catalogModels = [], existingModels = [], modelLists = null) {
  const byModel = new Map();
  const add = (model, provider) => {
    if (!model || !provider) return;
    let set = byModel.get(model);
    if (!set) {
      set = new Set();
      byModel.set(model, set);
    }
    set.add(provider);
  };
  for (const entry of catalogModels) add(entry.model, entry.provider);
  for (const entry of existingModels) add(entry.model, entry.provider);
  for (const [provider] of AG_PROVIDERS) {
    const list = modelLists?.[provider];
    // A live list can make a known name ambiguous. It cannot teach the CLI a new name.
    for (const model of list?.names ?? []) if (byModel.has(model)) add(model, provider);
  }
  return byModel;
}

function agModelToken(item, providersByModel) {
  const firstSegment = item.model.includes('/') ? item.model.split('/')[0] : null;
  const needsProviderPrefix =
    firstSegment !== null && Object.hasOwn(AG_PROVIDER_FAMILY, firstSegment);
  const providers = providersByModel.get(item.model);
  const unambiguous =
    !needsProviderPrefix && providers && providers.size === 1 && providers.has(item.provider);
  const head = unambiguous ? item.model : `${item.provider}/${item.model}`;
  return `${head}:${item.effort}`;
}

/** Pure command builder for `temrax agents set`, combining every staged cell into one call. */
function agBuildSetCommand(
  edits,
  fingerprint,
  catalogModels = [],
  existingModels = [],
  modelLists = null,
) {
  return agSetAction(edits, fingerprint, catalogModels, existingModels, modelLists).commandText;
}

// Derive the clipboard text and the service request from the same choices.
// Never send a command string to the service or offer Save without a fingerprint.
function agSetAction(
  edits,
  fingerprint,
  catalogModels = [],
  existingModels = [],
  modelLists = null,
) {
  const providersByModel = agProvidersByModel(catalogModels, existingModels, modelLists);
  const parts = ['temrax', 'agents', 'set'];
  const payload = { kind: 'set', expect: fingerprint, edits: [] };
  for (const edit of edits) {
    if (edit.agent === 'image-checker' && edit.starter === 'temrax') {
      const image = edit.models[0];
      payload.image = edit.remove ? 'off' : agModelToken(image, providersByModel);
      parts.push('--image', agShellQuote(payload.image));
      continue;
    }
    const cell = { agent: edit.agent };
    parts.push('--agent', agShellQuote(cell.agent));
    if (edit.starter !== 'temrax') {
      cell.client = edit.starter;
      parts.push('--client', agShellQuote(cell.client));
    }
    if (edit.remove) {
      cell.remove = true;
      parts.push('--remove');
    } else {
      cell.models = edit.models.map((item) => agModelToken(item, providersByModel));
      if (edit.callerModel) cell.callerModel = true;
      const tokens = cell.callerModel ? ['caller', ...cell.models] : cell.models;
      parts.push('--models', agShellQuote(tokens.join(',')));
    }
    payload.edits.push(cell);
  }
  if (fingerprint) parts.push('--expect', agShellQuote(fingerprint));
  return { commandText: parts.join(' '), savePayload: fingerprint ? payload : null };
}

// A response can arrive after another edit. Clear only the entries actually sent.
function agSavedEntries(staged) {
  const submitted = new Map(staged);
  return () => {
    for (const [key, value] of submitted) if (staged.get(key) === value) staged.delete(key);
  };
}

function agImagePermission(shares = []) {
  const current = shares.find((entry) => entry.provider === 'openai');
  const sides = current?.sides.includes('candidate') ? ['base', 'candidate'] : ['base'];
  const operations = [...new Set([...(current?.operations ?? []), 'review'])];
  return agPermission('openai', operations, sides, true) + ' This updates security.providerData.';
}

/** Pure notices for staged agent edits: review/QA turning off, data release, unknown cost. */
function agSetNotices(edits, workingMatrix, catalogModels = [], agentsData) {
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
  const grants =
    agentsData?.workingConfig?.usesProviderData !== false ||
    edits.some(
      (edit) => edit.starter === 'temrax' && edit.agent === 'image-checker' && !edit.remove,
    );

  for (const edit of edits) {
    const existing = routed.filter((entry) => entry.agent === edit.agent);
    if (edit.agent === 'image-checker' && edit.starter === 'temrax') {
      add({
        check: true,
        text: edit.remove ? 'Image checks will turn off.' : agImagePermission(shares),
      });
      continue;
    }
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
      // Author lists always select reviewers. For a new assignment the role
      // can already be required even though the matrix has no entry yet.
      const duty = edit.author
        ? 'review'
        : agSingleModelOnly(agentsData, workingMatrix, edit.agent, edit.starter);
      const op = duty === 'work' ? null : (duty ?? 'review');
      if (op && (edit.author || grants)) {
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
              text: agPermission(
                item.provider,
                [op],
                [...new Set([...sides, ...(share?.sides ?? [])])],
                share?.attachments,
              ),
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

function agBuildApplyCommand(choice, fingerprint) {
  return agApplyAction(choice, fingerprint).commandText;
}

function agApplyAction(choice, fingerprint) {
  const payload = { kind: 'apply', expect: fingerprint, setup: choice.setup };
  const parts = ['temrax', 'agents', 'apply', '--setup', payload.setup];
  if (choice.setup !== 'verify') {
    if (choice.writers.length > 0) {
      payload.writers = [...choice.writers];
      parts.push('--writers', agShellQuote(payload.writers.join(',')));
    }
    if (choice.reviewers.length > 0) {
      payload.reviewers = [...choice.reviewers];
      parts.push('--reviewers', agShellQuote(payload.reviewers.join(',')));
    }
    if (choice.setup === 'review-and-qa' && choice.qa) {
      payload.qa = choice.qa;
      parts.push('--qa', agShellQuote(payload.qa));
    }
    if (choice.scope && choice.scope !== 'repository') {
      payload.scope = choice.scope;
      parts.push('--scope', agShellQuote(payload.scope));
    }
    if (choice.pay) {
      payload.pay = choice.pay;
      parts.push('--pay', payload.pay);
    }
  }
  if (fingerprint) parts.push('--expect', agShellQuote(fingerprint));
  return { commandText: parts.join(' '), savePayload: fingerprint ? payload : null };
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

const AG_CLIENT_PROVIDERS = { 'claude-code': 'anthropic', codex: 'openai', antigravity: 'google' };

function agSource(starter, provider) {
  return starter === 'temrax' ? provider : starter;
}

function agFreeProviders(data, starter) {
  return AG_PROVIDERS.filter(
    ([id]) =>
      (starter === 'temrax' || AG_CLIENT_PROVIDERS[starter] === id) &&
      !data.modelLists?.[agSource(starter, id)],
  );
}

function agClientProvider(data, starter, model) {
  return (
    data.catalog?.models?.find((entry) => entry.model === model)?.provider ??
    AG_PROVIDERS.find(([, , , , , family]) => model.startsWith(family + '-'))?.[0] ??
    data.workingConfig?.existingModels?.find((entry) => entry.model === model)?.provider ??
    AG_CLIENT_PROVIDERS[starter]
  );
}

function agAvailableModels(data, starter = 'temrax') {
  const clientList = starter === 'temrax' ? null : data.modelLists?.[starter];
  if (clientList)
    return clientList.names.map((model) => ({
      provider: agClientProvider(data, starter, model),
      model,
    }));
  const byKey = new Map();
  for (const [provider] of AG_PROVIDERS) {
    if (starter !== 'temrax' && provider !== AG_CLIENT_PROVIDERS[starter]) continue;
    const list = data.modelLists?.[agSource(starter, provider)];
    const entries = list
      ? list.names.map((model) => ({ provider, model }))
      : [...(data.catalog?.models ?? []), ...(data.workingConfig?.existingModels ?? [])];
    for (const entry of entries) {
      if (entry.provider !== provider) continue;
      byKey.set(provider + '/' + entry.model, { provider, model: entry.model });
    }
  }
  return [...byKey.values()].sort(
    (a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model),
  );
}

function agKnownLevels(data, provider, model, starter) {
  const list = data.modelLists?.[agSource(starter, provider)];
  return list && Object.hasOwn(list.efforts, model) ? list.efforts[model] : null;
}

function agEffortsFor(agentsData, provider, model, starter) {
  const confirmed = agKnownLevels(agentsData, provider, model, starter);
  if (confirmed) return confirmed.length ? confirmed : ['none'];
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

/** Edit distance within the selected source, keeping list order on ties. */
function agNearestModel(name, names) {
  let best;
  let distance = Infinity;
  const needle = name.toLowerCase().slice(0, 200);
  for (const candidate of names) {
    if (Math.abs(candidate.length - needle.length) >= distance) continue;
    const row = Array.from({ length: needle.length + 1 }, (_, i) => i);
    for (const letter of candidate.toLowerCase()) {
      let diagonal = row[0];
      row[0] = diagonal + 1;
      for (let i = 1; i < row.length; i++) {
        const above = row[i];
        row[i] = Math.min(above + 1, row[i - 1] + 1, diagonal + Number(needle[i - 1] !== letter));
        diagonal = above;
      }
    }
    if (row[needle.length] < distance) {
      best = candidate;
      distance = row[needle.length];
    }
  }
  return best;
}

function agChoiceProblem(data, starter, item, command = 'set') {
  const source = agSource(starter, item.provider);
  const list = data.modelLists?.[source];
  if (list && !list.names.includes(item.model)) {
    const nearest = agNearestModel(item.model, list.names);
    const refresh = starter === 'temrax' ? 'Look up again' : 'Update the client and look up again';
    const next = list.refreshProblem ?? refresh + ' with temrax agents models --refresh.';
    return (
      (nearest ? 'Try ' + nearest + '. ' : 'The list is empty. ') +
      list.label +
      ' does not list ' +
      item.model +
      '. ' +
      next +
      ' Use temrax agents ' +
      command +
      ' with --unchecked to keep this name.'
    );
  }
  if (
    starter !== 'temrax' &&
    item.provider !==
      (list ? agClientProvider(data, starter, item.model) : AG_CLIENT_PROVIDERS[starter])
  )
    return 'Choose a model for ' + AG_STARTER_LABEL[starter] + '.';
  const levels = agEffortsFor(data, item.provider, item.model, starter);
  if (!levels.includes(item.effort))
    return 'Choose an offered effort for ' + item.model + ' (' + levels.join(', ') + ').';
  return null;
}

function agRequiredQaRoles(agentsData, workingMatrix) {
  if (Array.isArray(agentsData?.workingConfig?.qaRequired)) {
    return agentsData.workingConfig.qaRequired;
  }
  return (workingMatrix?.agents ?? [])
    .filter((entry) => entry.duty === 'qa' && entry.required !== null)
    .map((entry) => entry.agent);
}

function agSingleModelOnly(agentsData, workingMatrix, agent, starter) {
  if (starter !== 'temrax') return null;
  if (agRequiredQaRoles(agentsData, workingMatrix).includes(agent)) return 'qa';
  if (agentsData?.workingConfig?.workRoles?.includes(agent)) return 'work';
  const duty = workingMatrix?.agents?.find((entry) => entry.agent === agent)?.duty ?? null;
  return duty === 'qa' || duty === 'work' ? duty : null;
}

function agQaFirstProblem(agentsData, workingMatrix, agent, starter, firstModel) {
  if (starter !== 'temrax' || !firstModel) return null;
  if (!agRequiredQaRoles(agentsData, workingMatrix).includes(agent)) return null;
  const allowed =
    Array.isArray(agentsData?.qaProviders) && agentsData.qaProviders.length > 0
      ? agentsData.qaProviders
      : ['anthropic'];
  if (allowed.includes(firstModel.provider)) return null;
  const names = allowed.map((id) => agProviderLabel(id)).join(' or ');
  return `The first model of a required QA agent must be from ${names}, because only ${names} models write QA plans.`;
}

function agSavedProfiles(data, edit, command) {
  const matrix = data.report?.workingFolder?.matrix;
  if (!matrix || !edit.agent) return [];
  if (command === 'review')
    return matrix.agents.filter(
      ({ agent, writtenBy }) =>
        agent === edit.agent &&
        writtenBy &&
        edit.author &&
        writtenBy.provider === edit.author.provider &&
        writtenBy.model === edit.author.model,
    );
  return matrix.matrix.find((row) => row.agent === edit.agent)?.set[edit.starter]?.profiles ?? [];
}

function agSameModel(a, b) {
  return a.provider === b.provider && a.model === b.model && a.effort === b.effort;
}

function agChangesProblem(
  data,
  edits,
  command = 'set',
  workingMatrix = data.report?.workingFolder?.matrix ?? null,
) {
  for (const edit of edits) {
    if (edit.remove) continue;
    const qaProblem = agQaFirstProblem(
      data,
      workingMatrix,
      edit.agent,
      edit.starter,
      edit.models[0],
    );
    if (qaProblem) return qaProblem;
    const saved = agSavedProfiles(data, edit, command);
    for (const item of edit.models) {
      if (!item.model || saved.some((profile) => agSameModel(profile, item))) continue;
      const problem = agChoiceProblem(data, edit.starter, item, command);
      if (problem) return problem;
    }
  }
  return null;
}

function agFirstModel(data, starter) {
  const first = agAvailableModels(data, starter)[0];
  const free = agFreeProviders(data, starter)[0];
  if (!first && !free) return null;
  const { provider, model } = first ?? { provider: free[0], model: '' };
  const efforts = agEffortsFor(data, provider, model, starter);
  return {
    provider,
    model,
    effort: efforts.includes('high') ? 'high' : efforts[0],
    custom: !first,
  };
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

function agFocusByKeep(key) {
  if (!key) return false;
  const nodes = document.querySelectorAll?.('[data-keep]');
  if (!nodes) return false;
  for (const node of nodes) {
    if (node.getAttribute?.('data-keep') === key && !node.disabled) {
      node.focus?.();
      return true;
    }
  }
  return false;
}

/** Redraws the area and keeps keyboard focus on the requested, fallback, or active control. */
function agRedraw(preferredKeep = null, fallbackKeep = null) {
  const activeKeep = document.activeElement?.getAttribute?.('data-keep') ?? null;
  show();
  if (preferredKeep && agFocusByKeep(preferredKeep)) return;
  if (fallbackKeep && agFocusByKeep(fallbackKeep)) return;
  if (activeKeep) agFocusByKeep(activeKeep);
}

function agFocusEditor() {
  const target =
    document.querySelector?.(
      '[aria-label="Edit agent cell"] input, [aria-label="Edit agent cell"] select',
    ) ?? document.querySelector?.('[aria-label="Edit agent cell"] button');
  target?.focus?.();
}

function agCloseEditor(preferredKey) {
  const fallbackKey = AG_STATE.editor?.returnFocus ?? null;
  AG_STATE.editor = null;
  agRedraw(preferredKey ?? fallbackKey, 'ag-edit-toggle');
}

function agOpenEditor(agentsData, mode, agent, starter, initialChoice, returnFocus = null) {
  const models = (initialChoice?.profiles ?? []).map((p) => ({
    provider: p.provider,
    model: p.model,
    effort: p.effort,
    custom: false,
  }));
  if (models.length === 0 && !initialChoice?.callerModel) {
    const firstModel = agFirstModel(agentsData, starter ?? 'claude-code');
    if (firstModel) models.push(firstModel);
  }
  AG_STATE.editor = {
    mode,
    agent: agent ?? '',
    starter: starter ?? 'claude-code',
    callerModel: Boolean(initialChoice?.callerModel),
    models,
    error: null,
    returnFocus,
  };
  show();
  agFocusEditor();
}

function agStageEdit(workingMatrix, edit) {
  if (typeof agClearEffectiveBanner === 'function') agClearEffectiveBanner();
  const key = agCellKey(edit.agent, edit.starter);
  const original = workingMatrix?.matrix.find((row) => row.agent === edit.agent)?.set[edit.starter];
  const nextChoice = agEditToChoice(edit);
  if (agEqualChoice(original, nextChoice)) AG_STATE.staged.delete(key);
  else AG_STATE.staged.set(key, edit);
}

function agEditorPanel(agentsData, workingMatrix) {
  const ed = AG_STATE.editor;
  if (!ed) return null;
  const available = agAvailableModels(agentsData, ed.starter);
  const free = agFreeProviders(agentsData, ed.starter);
  const availableSet = new Set(available.map((m) => `${m.provider}/${m.model}`));
  const isClient = ed.starter !== 'temrax';
  const singleKind = agSingleModelOnly(agentsData, workingMatrix, ed.agent.trim(), ed.starter);

  const commit = () => {
    const agent = ed.agent.trim();
    if (!AG_AGENT_ID.test(agent)) {
      ed.error =
        'Agent name must be lowercase letters, digits, hyphens or underscores (e.g. implementer).';
      agRedraw('ag-ed-keep');
      return;
    }
    if (ed.mode === 'add' && agent === 'image-checker') {
      ed.error = 'Use the Image checker selector below the matrix.';
      agRedraw('ag-ed-keep');
      return;
    }
    const existingRow = workingMatrix?.matrix.find((row) => row.agent === agent);
    const hasTemrax =
      (Boolean(existingRow?.set.temrax) || AG_STATE.staged.has(agCellKey(agent, 'temrax'))) &&
      !AG_STATE.staged.get(agCellKey(agent, 'temrax'))?.remove;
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
      agRedraw('ag-ed-keep');
      return;
    }
    if (ed.starter === 'temrax' && hasClient) {
      ed.error = `${agent} is a client agent. Remove its client entries first, or choose a client column.`;
      agRedraw('ag-ed-keep');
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
      agRedraw('ag-ed-keep');
      return;
    }
    const qaProblem = agQaFirstProblem(agentsData, workingMatrix, agent, ed.starter, cleaned[0]);
    if (qaProblem) {
      ed.error = qaProblem;
      agRedraw('ag-ed-keep');
      return;
    }
    const savedInCell = agSavedProfiles(agentsData, { agent, starter: ed.starter }, 'set');
    const seen = new Set();
    for (const item of cleaned) {
      const problem = savedInCell.some((profile) => agSameModel(profile, item))
        ? null
        : agChoiceProblem(agentsData, ed.starter, item, 'set');
      if (problem) {
        ed.error = problem;
        agRedraw('ag-ed-keep');
        return;
      }
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/u.test(item.model)) {
        ed.error =
          'Use a model name made of letters, digits, dots, underscores, colons, slashes or hyphens.';
        agRedraw('ag-ed-keep');
        return;
      }
      if (!item.effort || !/^[a-z][a-z0-9_-]*$/u.test(item.effort)) {
        ed.error = `Choose a valid effort for ${item.model}.`;
        agRedraw('ag-ed-keep');
        return;
      }
      const sig = `${item.provider}/${item.model}:${item.effort}`;
      if (seen.has(sig)) {
        ed.error = `Each model and effort may appear only once (${item.model}:${item.effort}).`;
        agRedraw('ag-ed-keep');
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
    agCloseEditor(ed.mode === 'add' ? `ag-cell:${agent}:${ed.starter}` : null);
  };

  const rows = ed.models.map((item, idx) => {
    const key = `${item.provider}/${item.model}`;
    const unchecked = free.some(([id]) => id === item.provider);
    const isCustom = unchecked && (item.custom || !availableSet.has(key));
    const missing = !isCustom && !availableSet.has(key);
    const levels = agKnownLevels(agentsData, item.provider, item.model, ed.starter);
    const saved = agSavedProfiles(agentsData, ed).some((profile) => agSameModel(profile, item));
    const problem =
      (idx === 0
        ? agQaFirstProblem(agentsData, workingMatrix, ed.agent.trim(), ed.starter, item)
        : null) ?? (item.model && !saved ? agChoiceProblem(agentsData, ed.starter, item) : null);
    const efforts = agEffortsFor(agentsData, item.provider, item.model, ed.starter);

    const modelSelect = h(
      'select',
      {
        class: 'tx-input ui-rm-select',
        'aria-label': `Choice ${idx + 1} model`,
        'data-keep': `ag-ed-model:${idx}`,
        onchange: (event) => {
          const value = event.target.value;
          if (value === '__custom__') {
            item.custom = true;
            if (!unchecked) {
              item.provider = free[0][0];
              item.model = '';
            }
            agRedraw(`ag-ed-model:${idx}`);
            return;
          }
          const slash = value.indexOf('/');
          item.provider = value.slice(0, slash);
          item.model = value.slice(slash + 1);
          item.custom = false;
          const nextEfforts = agEffortsFor(agentsData, item.provider, item.model, ed.starter);
          if (!nextEfforts.includes(item.effort))
            item.effort = nextEfforts.includes('high') ? 'high' : nextEfforts[0];
          agRedraw(`ag-ed-model:${idx}`);
        },
      },
      [
        missing
          ? h(
              'option',
              { value: '', disabled: true, selected: true },
              saved ? item.model + ' · ' + item.effort + ' (saved)' : 'Choose another model',
            )
          : null,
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
                m.model +
                  (agentsData.modelLists?.[agSource(ed.starter, m.provider)]
                    ? ''
                    : ' · not checked'),
              ),
            ),
          );
        }),
        free.length
          ? h('option', { value: '__custom__', selected: isCustom }, 'Other model (not checked)…')
          : null,
      ],
    );

    const effortSelect = missing
      ? null
      : levels?.length === 0 && (!saved || item.effort === 'none')
        ? muted('No effort setting')
        : h(
            'select',
            {
              class: 'tx-input ui-rm-effort-select',
              'aria-label': `Choice ${idx + 1} effort`,
              onchange: (event) => {
                item.effort = event.target.value;
              },
            },
            !efforts.includes(item.effort)
              ? h(
                  'option',
                  { value: '', disabled: true, selected: true },
                  saved ? item.effort + ' (saved)' : 'Choose effort',
                )
              : null,
            efforts.map((eff) => h('option', { value: eff, selected: item.effort === eff }, eff)),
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
              'data-keep': `ag-ed-provider:${idx}`,
              onchange: (event) => {
                item.provider = event.target.value;
                agRedraw(`ag-ed-provider:${idx}`);
              },
            },
            free.map(([prov, label]) =>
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
          'data-keep': `ag-ed-up:${idx}`,
          onclick: () => {
            const copy = ed.models[idx];
            ed.models[idx] = ed.models[idx - 1];
            ed.models[idx - 1] = copy;
            agRedraw(`ag-ed-up:${idx - 1}`, `ag-ed-down:${idx - 1}`);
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
          'data-keep': `ag-ed-down:${idx}`,
          onclick: () => {
            const copy = ed.models[idx];
            ed.models[idx] = ed.models[idx + 1];
            ed.models[idx + 1] = copy;
            agRedraw(`ag-ed-down:${idx + 1}`, `ag-ed-up:${idx + 1}`);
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
          'data-keep': `ag-ed-remove:${idx}`,
          onclick: () => {
            ed.models.splice(idx, 1);
            agRedraw(
              ed.models.length > 0 ? `ag-ed-model:${Math.min(idx, ed.models.length - 1)}` : null,
              'ag-ed-add',
            );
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
      problem ? h('p', { class: 'tx-note tx-warn' }, problem) : null,
      unchecked
        ? muted('Model name not checked. No list for this source.')
        : !levels && !missing
          ? muted('Effort levels not confirmed by the vendor.')
          : null,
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
              'data-keep': 'ag-ed-agent',
              value: ed.agent,
              oninput: (event) => {
                const prevSingle = agSingleModelOnly(
                  agentsData,
                  workingMatrix,
                  ed.agent.trim(),
                  ed.starter,
                );
                const prevQa = agQaFirstProblem(
                  agentsData,
                  workingMatrix,
                  ed.agent.trim(),
                  ed.starter,
                  ed.models[0] ?? null,
                );
                ed.agent = event.target.value;
                const nextSingle = agSingleModelOnly(
                  agentsData,
                  workingMatrix,
                  ed.agent.trim(),
                  ed.starter,
                );
                const nextQa = agQaFirstProblem(
                  agentsData,
                  workingMatrix,
                  ed.agent.trim(),
                  ed.starter,
                  ed.models[0] ?? null,
                );
                if (nextSingle !== prevSingle || nextQa !== prevQa) {
                  const pos = event.target.selectionStart;
                  agRedraw('ag-ed-agent');
                  if (typeof pos === 'number') {
                    const el = document.activeElement;
                    el?.setSelectionRange?.(pos, pos);
                  }
                }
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
                'data-keep': 'ag-ed-starter',
                onchange: (event) => {
                  ed.starter = event.target.value;
                  const first = agFirstModel(agentsData, ed.starter);
                  ed.models = first ? [first] : [];
                  ed.error = null;
                  if (ed.starter === 'temrax') ed.callerModel = false;
                  agRedraw('ag-ed-starter');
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
            agCloseEditor();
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
            'data-keep': 'ag-ed-caller',
            onchange: (event) => {
              ed.callerModel = event.target.checked;
              agRedraw('ag-ed-caller');
            },
          }),
          'Try the model of the calling session first',
        )
      : null,
    !available.length && !free.length
      ? muted(
          'The model list is empty. ',
          agManualHint(agentsData.modelLists?.[ed.starter]) ?? 'Look up again to refresh it.',
        )
      : null,
    singleKind
      ? muted(
          singleKind === 'qa'
            ? 'Only the first model runs for a QA plan. Later models are not used as replacements.'
            : 'Only the first model runs for a routed work agent. Later models are not used as replacements.',
        )
      : null,
    h('div', { class: 'ui-rm-picker-list' }, rows),
    ed.error
      ? h('div', { class: 'tx-note tx-error', role: 'alert' }, h('p', null, ed.error))
      : null,
    h(
      'div',
      { class: 'tx-row' },
      !singleKind || ed.models.length === 0
        ? h(
            'button',
            {
              class: 'tx-btn ui-rm-icon-btn',
              type: 'button',
              'data-keep': 'ag-ed-add',
              disabled: !available.length && !free.length,
              onclick: () => {
                if (
                  agSingleModelOnly(agentsData, workingMatrix, ed.agent.trim(), ed.starter) &&
                  ed.models.length > 0
                ) {
                  agRedraw('ag-ed-keep');
                  return;
                }
                const nextModel = agFirstModel(agentsData, ed.starter);
                if (nextModel) ed.models.push(nextModel);
                agRedraw(`ag-ed-model:${ed.models.length - 1}`, 'ag-ed-add');
              },
            },
            singleKind ? '+ Choose model' : '+ Add replacement',
          )
        : null,
      h(
        'button',
        { class: 'tx-btn tx-primary', type: 'button', 'data-keep': 'ag-ed-keep', onclick: commit },
        'Keep change',
      ),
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
                agCloseEditor();
              },
            },
            'Remove from this column',
          )
        : null,
    ),
  );
}

function agAcceptConflictFingerprint(freshAgents) {
  const nextFp = freshAgents?.report?.workingFolder?.fingerprint ?? null;
  if (!nextFp) return;
  const hasActiveDraft =
    Boolean(AG_STATE.editor) ||
    AG_STATE.staged.size > 0 ||
    Boolean(AG_STATE.review.author) ||
    AG_STATE.reviewEdits.size > 0 ||
    Boolean(AG_STATE.setup?.edited);
  AG_STATE.fingerprint = nextFp;
  if (!hasActiveDraft && AG_STATE.stale) {
    agReconsiderDraft();
  }
}

function agPendingPanel(agentsData, workingMatrix) {
  if (AG_STATE.staged.size === 0) return null;
  const edits = [...AG_STATE.staged.values()];
  const working = agentsData.report.workingFolder;
  const fingerprint = working.state === 'read' ? working.fingerprint : null;
  const action = agSetAction(
    edits,
    fingerprint,
    agentsData.catalog?.models ?? [],
    agentsData.workingConfig?.existingModels ?? [],
    agentsData.modelLists ?? null,
  );
  const problem = agChangesProblem(agentsData, edits, 'set', workingMatrix);
  const notices = agSetNotices(edits, workingMatrix, agentsData.catalog?.models ?? [], agentsData);

  const describeEdit = (edit) => {
    const place = AG_STARTER_LABEL[edit.starter] ?? edit.starter;
    if (edit.remove) return `Remove ${edit.agent} from ${place}`;
    const list = [
      ...(edit.callerModel ? ['model of the caller'] : []),
      ...edit.models.map((item) => `${item.model}:${item.effort}`),
    ];
    return `Set ${edit.agent} in ${place} to ${list.join(' → ')}`;
  };

  const live = Boolean(agLiveConnection());
  return h(
    'div',
    { class: 'tx-pad ui-rm-pending', role: 'region', 'aria-label': 'Staged agent changes' },
    h(
      'div',
      { class: 'ui-rm-editor-head' },
      h(
        'h3',
        null,
        `${live ? 'Pending changes' : 'Changes to copy'} (${plural(edits.length, 'cell')})`,
      ),
      h(
        'button',
        {
          class: 'tx-btn ui-rm-icon-btn',
          type: 'button',
          onclick: () => {
            AG_STATE.staged.clear();
            agRedraw('ag-edit-toggle');
          },
        },
        'Discard all',
      ),
    ),
    h(
      'ul',
      { class: 'ui-rm-pending-list' },
      edits.map((edit, idx) => {
        const key = agCellKey(edit.agent, edit.starter);
        const nextEdit = edits[idx + 1] ?? edits[idx - 1] ?? null;
        const nextKey = nextEdit
          ? `ag-pending-undo:${agCellKey(nextEdit.agent, nextEdit.starter)}`
          : null;
        return h(
          'li',
          { class: 'ui-rm-pending-item' },
          h('span', null, describeEdit(edit)),
          h(
            'button',
            {
              class: 'tx-btn ui-rm-icon-btn',
              type: 'button',
              'data-keep': `ag-pending-undo:${key}`,
              onclick: () => {
                AG_STATE.staged.delete(key);
                agRedraw(nextKey, 'ag-edit-toggle');
              },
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
          notices.map((entry) =>
            h(
              'div',
              { class: entry.check ? 'tx-note tx-warn' : 'tx-note ui-rm-info' },
              h(
                'strong',
                null,
                entry.check ? (live ? 'Check before saving' : 'Check before copying') : 'Note',
              ),
              h('p', null, entry.text),
            ),
          ),
        )
      : null,
    problem
      ? h('p', { class: 'tx-note tx-warn' }, problem)
      : agActionBar({
          ...action,
          onSaved: agSavedEntries(AG_STATE.staged),
          onConfigChanged: agAcceptConflictFingerprint,
          upgrade: edits.some((edit) => edit.starter !== 'temrax' && !edit.remove)
            ? agUpgrade(agentsData, 10)
            : null,
          lead: 'Run in your project folder to update temrax.config.json.',
        }),
    agDeliveryBox(),
  );
}

function agSharedDuties(entry) {
  if (!entry?.reviewPaths) return null;
  const paths = (scope) => (scope === 'repository' ? 'every change' : scope.join(', '));
  return sub(`QA on ${paths(entry.required)} · Review on ${paths(entry.reviewPaths)}`);
}

function agMatrixPanel(agentsData) {
  const { report } = agentsData;
  const mainMatrix = report.inEffect.state === 'read' ? report.inEffect.matrix : null;
  const workingMatrix = report.workingFolder.state === 'read' ? report.workingFolder.matrix : null;
  const active = workingMatrix ?? mainMatrix;
  const compare =
    mainMatrix !== null && workingMatrix !== null && report.workingFolder.agentsDiffer === true;
  const editable = workingMatrix !== null && !AG_STATE.stale && !agNeedsSchemaUpgrade(agentsData);
  const branch = agDefaultBranch(agentsData);

  const dutyByAgent = new Map();
  for (const source of [mainMatrix, workingMatrix]) {
    for (const entry of source?.agents ?? []) {
      if (!dutyByAgent.has(entry.agent)) dutyByAgent.set(entry.agent, entry.duty);
    }
  }

  const hasClientEntry = (name) =>
    [mainMatrix, workingMatrix].some((source) => {
      const row = source?.matrix?.find((entry) => entry.agent === name);
      return (
        row && ['claude-code', 'codex', 'antigravity'].some((client) => Boolean(row.set?.[client]))
      );
    }) ||
    ['claude-code', 'codex', 'antigravity'].some((client) =>
      AG_STATE.staged.has(agCellKey(name, client)),
    );

  const orderedAgents = [];
  const addAgentName = (name) => {
    if (
      !orderedAgents.includes(name) &&
      (hasClientEntry(name) || !agIsReviewAgent(name, dutyByAgent.get(name) ?? null))
    )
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
        const shownChoice = staged
          ? agEditToChoice(staged)
          : workingMatrix
            ? workingChoice
            : mainChoice;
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
              h('span', { class: 'ui-rm-diff-label' }, `In effect on ${branch}`),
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
          editable && AG_STATE.edit && (agent !== 'image-checker' || starter !== 'temrax')
            ? h(
                'span',
                { class: 'ui-ag-edit-slot' },
                h(
                  'button',
                  {
                    class: 'tx-btn ui-rm-cell-btn',
                    type: 'button',
                    'aria-label': `${shownChoice ? 'Edit' : 'Set'} ${agent} in ${starterLabel}`,
                    'data-keep': `ag-cell:${agent}:${starter}`,
                    onclick: () =>
                      agOpenEditor(
                        agentsData,
                        'cell',
                        agent,
                        starter,
                        shownChoice,
                        `ag-cell:${agent}:${starter}`,
                      ),
                  },
                  shownChoice ? 'Edit' : '+',
                ),
              )
            : null;

        const qaCellProblem = agQaFirstProblem(
          agentsData,
          active,
          agent,
          starter,
          shownChoice?.profiles?.[0] ?? null,
        );
        const singleCellNote =
          agSingleModelOnly(agentsData, active, agent, starter) &&
          (shownChoice?.profiles?.length ?? 0) > 1
            ? sub('Only the first model runs.')
            : null;

        const cls = [
          staged ? 'ui-rm-cell-pending' : differs ? 'ui-rm-cell-diff' : '',
          isEditing ? 'ui-rm-cell-editing' : '',
        ]
          .filter(Boolean)
          .join(' ');
        return h(
          'td',
          { class: cls || null, 'data-label': starterLabel },
          content,
          singleCellNote,
          qaCellProblem ? sub(agState('tx-warn', '!', qaCellProblem)) : null,
          editButton,
        );
      });
      const statsKey = `agent:${agent}`;
      const isOpen = AG_STATE.openStats.has(statsKey);
      const statsId = `ag-stats-${rowIndex}`;
      const toggleStats = () => {
        if (AG_STATE.openStats.has(statsKey)) AG_STATE.openStats.delete(statsKey);
        else AG_STATE.openStats.add(statsKey);
        agRedraw();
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
          h(
            'th',
            { scope: 'row' },
            toggleBtn,
            agSharedDuties(active?.agents?.find((entry) => entry.agent === agent)),
          ),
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
            'data-keep': 'ag-edit-toggle',
            onclick: () => {
              AG_STATE.edit = !AG_STATE.edit;
              if (!AG_STATE.edit) AG_STATE.editor = null;
              agRedraw('ag-edit-toggle');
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
                'data-keep': 'ag-add-agent',
                onclick: () =>
                  agOpenEditor(agentsData, 'add', '', 'claude-code', null, 'ag-add-agent'),
              },
              '+ Add agent',
            )
          : null,
      )
    : null;

  const hasClientAgents = orderedAgents.some((agent) => {
    const mainRow = mainMatrix?.matrix.find((row) => row.agent === agent);
    const workingRow = workingMatrix?.matrix.find((row) => row.agent === agent);
    const row = workingMatrix ? workingRow : mainRow;
    return ['claude-code', 'codex', 'antigravity'].some(
      (client) => Boolean(row?.set?.[client]) || AG_STATE.staged.has(agCellKey(agent, client)),
    );
  });

  return h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'ag-matrix-title' },
    h(
      'div',
      { class: 'tx-pad ui-head' },
      h('div', { class: 'ui-ag-bar' }, h('h2', { id: 'ag-matrix-title' }, 'Agents'), headActions),
      muted(
        compare
          ? [
              'Ordered choices, first in bold. Highlighted cells are only in your working folder. They count once they are on ',
              code(branch),
              '.',
            ]
          : 'Choices in the order set in your project. The first is in bold.',
      ),
      orderedAgents.length > 0 && !hasClientAgents
        ? muted(
            editable
              ? 'This project configures only Smart API Router agents so far. Click Edit agents or run '
              : 'This project configures only Smart API Router agents so far. Run ',
            code('temrax agents set --agent <name> --client <client> --models <model>:<effort>'),
            ' to add agents that work in Claude Code, Codex or Antigravity.',
          )
        : null,
    ),
    h(
      'div',
      { class: 'tx-scroll ui-whole' },
      h(
        'table',
        {
          class: 'tx-table ui-rm-matrix ui-stacked ui-ag-stacked',
          'aria-labelledby': 'ag-matrix-title',
        },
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
    agImageEditor(agentsData, workingMatrix),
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

function agPairingLabel(pairing) {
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

// A model-specific second review can have the same first review as the whole family,
// or the other way round. The reader omits each such repeated answer independently.
function agReviewRows(matrix, config) {
  const pairings = matrix.pairings;
  const second = config.secondReviewRole;
  const roles = [...new Set(pairings.map((p) => p.agent))];
  const first = roles.filter((role) => role !== second || config.firstReviews.includes(role));
  const authors = new Map();
  for (const { author } of pairings) {
    const family = author.family;
    if (!authors.has(family)) authors.set(family, new Map());
    authors.get(family).set(author.model, author);
  }
  const rows = [];
  for (const models of authors.values()) {
    for (const author of models.values()) {
      const forRole = (role) => {
        const candidates = pairings.filter(
          (p) => p.agent === role && p.author.family === author.family,
        );
        return (
          candidates.find((p) => p.author.model === author.model) ??
          candidates.find((p) => p.author.model === null) ??
          null
        );
      };
      for (const role of first.length ? first : [null]) {
        rows.push({ author, role, first: forRole(role), second: forRole(second) });
      }
    }
  }
  return rows;
}

function agReviewList(matrix, pairing) {
  if (!pairing) return [];
  const { family, model } = pairing.author;
  const assigned = matrix.agents.filter((entry) => entry.agent === pairing.agent);
  const specific = assigned.filter((entry) => model && entry.writtenBy?.model === model);
  if (specific.length) return specific;
  const general = assigned.filter(
    (entry) => entry.writtenBy?.family === family && entry.writtenBy.model === null,
  );
  return general.length ? general : assigned.filter((entry) => entry.writtenBy === null);
}

function agReviewCell(pairing, label, mode, fallback = false) {
  const issue = !fallback && pairing ? agPairingLabel(pairing) : null;
  const profile = fallback ? pairing?.fallback : pairing?.reviewer;
  const content = !profile
    ? null
    : mode === 'vendor'
      ? [
          h('span', { class: 'ui-ag-vendor' }, agProviderLabel(profile.provider)),
          sub(setup(profile)),
        ]
      : [
          h('div', { class: 'ui-rm-primary' }, setup(profile)),
          sub(agProviderLabel(profile.provider)),
        ];
  return h(
    'td',
    { 'data-label': label },
    content,
    issue,
    !content && !issue ? h('span', { class: 'tx-muted' }, '–') : null,
    !fallback && pairing?.chosenBy
      ? sub(pairing.chosenBy === 'model' ? 'Model rule' : 'Vendor rule')
      : null,
    label === 'Second review (risk)' && pairing?.fallback
      ? sub('Then ', setup(pairing.fallback))
      : null,
  );
}

function agReviewDetails(matrix, pairings) {
  return h(
    'details',
    null,
    h('summary', null, 'Configured lists'),
    pairings.filter(Boolean).map((pairing) => {
      const list = agReviewList(matrix, pairing);
      const rule = list[0]?.writtenBy;
      return h(
        'div',
        { class: 'ui-rm-cell' },
        code(pairing.agent),
        sub(rule?.model ?? (rule ? agProviderLabel(rule.provider ?? rule.family) : 'General')),
        list.length
          ? list.map((item, index) => sub(index + 1 + '. ', setup(item)))
          : sub('No profiles'),
      );
    }),
  );
}

// Review changes share a single fingerprint. Omitting --second preserves a project's
// existing rule. A replacement belongs to the same vendor as the first model.
function agReviewAction(rows, fingerprint) {
  if (!rows.length || !fingerprint) return null;
  const args = ['temrax', 'agents', 'review'];
  const payload = { kind: 'review', expect: fingerprint, rows: [] };
  for (const { author, by, fallback, second } of rows) {
    if (!by || by.provider === author.provider || (fallback && fallback.provider !== by.provider))
      return null;
    const row = {
      writtenBy: author.nameToken ?? author.model ?? author.provider,
      by: [by.token, fallback?.token].filter(Boolean),
    };
    args.push('--written-by', agShellQuote(row.writtenBy), '--by', agShellQuote(row.by.join(',')));
    if (second) {
      row.second = [second.token];
      args.push('--second', agShellQuote(second.token));
    }
    payload.rows.push(row);
  }
  args.push('--expect', agShellQuote(fingerprint));
  return { commandText: args.join(' '), savePayload: payload };
}

function agBuildReviewCommand(rows, fingerprint) {
  return agReviewAction(rows, fingerprint)?.commandText ?? null;
}

function agReviewName(data, provider, model) {
  const firstSegment = model.includes('/') ? model.split('/')[0] : null;
  if (firstSegment !== null && Object.hasOwn(AG_PROVIDER_FAMILY, firstSegment))
    return provider + '/' + model;
  const providersByModel = agProvidersByModel(
    data.catalog?.models ?? [],
    data.workingConfig?.existingModels ?? [],
    data.modelLists ?? null,
  );
  const providers = providersByModel.get(model);
  if (providers && providers.size > 1) return provider + '/' + model;
  return data.modelLists?.[provider] &&
    !data.catalog?.models.some((entry) => entry.model === model && entry.provider === provider)
    ? provider + '/' + model
    : model;
}

function agModelOptions(data) {
  return agAvailableModels(data)
    .filter(
      ({ provider, model }) =>
        AG_PROVIDER_FAMILY[provider] && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/u.test(model),
    )
    .flatMap(({ provider, model }) =>
      agEffortsFor(data, provider, model, 'temrax').map((effort) => ({
        provider,
        model,
        effort,
        token: agReviewName(data, provider, model) + ':' + effort,
        label:
          model +
          ' · ' +
          effort +
          (!data.modelLists?.[provider]
            ? ' · not checked'
            : !agKnownLevels(data, provider, model, 'temrax')
              ? ' · effort not confirmed by the vendor'
              : ''),
      })),
    );
}

function agSelect(label, choices, selected, update, placeholder) {
  return h(
    'label',
    { class: 'tx-field' },
    label,
    h(
      'select',
      {
        class: 'tx-input',
        'data-keep': 'ag-' + label,
        onchange: (event) => {
          update(choices.find((item) => item.token === event.target.value) ?? null);
          agRedraw('ag-' + label);
        },
      },
      h('option', { value: '', selected: !selected }, placeholder),
      choices.map(({ token, label }) =>
        h('option', { value: token, selected: selected?.token === token }, label),
      ),
    ),
  );
}

function agReviewOptions(data, author, agent) {
  const choices = agModelOptions(data);
  for (const saved of agSavedProfiles(data, { agent, author }, 'review')) {
    if (choices.some((item) => agSameModel(item, saved))) continue;
    const { provider, model, effort } = saved;
    choices.push({
      provider,
      model,
      effort,
      token: agReviewName(data, provider, model) + ':' + effort,
      label: model + ' · ' + effort + ' (saved)',
    });
  }
  return choices;
}

function agReviewEditor(data, mode, matrix) {
  if (!AG_STATE.edit || !matrix) return null;
  const config = data.workingConfig;
  if (config.reviewRoleCount !== 1)
    return h(
      'div',
      { class: 'tx-pad' },
      muted(
        config.reviewRoleCount
          ? 'This project has several required review roles. Edit their lists in temrax.config.json.'
          : 'Turn on required review before choosing reviewers by author.',
      ),
    );
  const state = AG_STATE.review;
  const vendors = AG_PROVIDERS.map(([provider, label]) => ({
    provider,
    label,
    token: provider,
    model: null,
  }));
  const savedAuthors = matrix.agents.flatMap(({ writtenBy }) =>
    writtenBy?.model && writtenBy.provider ? [writtenBy] : [],
  );
  const models = [...agModelOptions(data), ...savedAuthors];
  const exact = mode === 'agent';
  const exceptions = [
    ...new Map(
      models.map(({ model, provider }) => [
        provider + '/' + model,
        {
          provider,
          model,
          token: agReviewName(data, provider, model),
          nameToken: agReviewName(data, provider, model),
          label: 'Only ' + model + (data.modelLists?.[provider] ? '' : ' · not checked'),
        },
      ]),
    ).values(),
  ];
  const authors = exact ? [...vendors, ...exceptions] : vendors;
  const reviewers = (role) => (exact ? agReviewOptions(data, state.author, role) : vendors);
  const choices = reviewers(config.firstReviews[0]).filter(
    (item) => item.provider !== state.author?.provider,
  );
  const alternatives =
    exact && state.by
      ? choices.filter(
          (item) => item.provider === state.by.provider && item.token !== state.by.token,
        )
      : [];
  const seconds = reviewers(config.secondReviewRole).filter((item) =>
    item.model ? item.model !== state.by?.model : item.provider !== state.by?.provider,
  );

  const staged = AG_STATE.reviewEdits;
  const keep = () => {
    staged.set(state.author.token, { ...state });
    AG_STATE.review = {};
    agRedraw('ag-Work written by');
  };
  const rows = [...staged.values()];
  const rawAction = agReviewAction(rows, data.report.workingFolder.fingerprint);
  const changes = rows.flatMap((row) => {
    const cell = { author: row.author, starter: 'temrax', remove: false };
    return [
      { ...cell, agent: config.firstReviews[0], models: [row.by, row.fallback].filter(Boolean) },
      ...(row.second ? [{ ...cell, agent: config.secondReviewRole, models: [row.second] }] : []),
    ];
  });
  const payment = rawAction ? agReviewPayment(data, false) : {};
  const problem = payment.problem ?? agChangesProblem(data, changes, 'review');
  const action = problem ? null : rawAction;
  const notices = agSetNotices(changes, matrix, data.catalog.models, data).filter((n) => n.check);
  return h(
    'div',
    { class: 'tx-pad ui-rm-editor', role: 'region', 'aria-label': 'Edit review lists' },
    h('h3', null, exact ? 'Choose reviewers by model' : 'Choose reviewers by vendor'),
    h(
      'div',
      { class: 'ui-rm-editor-add-fields' },
      agSelect(
        'Work written by',
        authors,
        state.author,
        (author) => {
          AG_STATE.review = { author };
        },
        'Choose author',
      ),
      state.author
        ? agSelect(
            'First review',
            choices,
            state.by,
            (by) => {
              AG_STATE.review = { author: state.author, by };
            },
            'Choose reviewer',
          )
        : null,
      alternatives.length
        ? agSelect(
            'If unavailable',
            alternatives,
            state.fallback,
            (item) => {
              state.fallback = item;
            },
            'No replacement',
          )
        : null,
      state.by && config.firstReviews[0] !== config.secondReviewRole
        ? agSelect(
            'Second review (risk)',
            seconds,
            state.second,
            (item) => {
              state.second = item;
            },
            'Keep current rule',
          )
        : null,
    ),
    h(
      'div',
      { class: 'tx-row' },
      h(
        'button',
        {
          class: 'tx-btn tx-primary',
          type: 'button',
          'data-keep': 'ag-review-keep',
          disabled: !state.by,
          onclick: keep,
        },
        'Keep review rule',
      ),
    ),
    rows.length
      ? h(
          'ul',
          { class: 'ui-rm-pending-list' },
          rows.map((row, idx) => {
            const nextRow = rows[idx + 1] ?? rows[idx - 1] ?? null;
            const nextKeep = nextRow ? `ag-review-undo:${nextRow.author.token}` : null;
            return h(
              'li',
              { class: 'ui-rm-pending-item' },
              h(
                'span',
                null,
                row.author.label,
                ' → ',
                row.by.label,
                row.fallback ? ' then ' + row.fallback.label : '',
                row.second ? ' · Second review by ' + row.second.label : '',
              ),
              h(
                'button',
                {
                  class: 'tx-btn ui-rm-icon-btn',
                  type: 'button',
                  'data-keep': `ag-review-undo:${row.author.token}`,
                  onclick: () => {
                    staged.delete(row.author.token);
                    agRedraw(nextKeep, 'ag-Work written by');
                  },
                },
                'Undo',
              ),
            );
          }),
        )
      : null,
    problem ? h('p', { class: 'tx-note tx-warn' }, problem) : null,
    notices.map((n) => h('p', { class: 'tx-note tx-warn' }, n.text)),
    action ? muted(payment.text) : null,
    action && rows.some((row) => row.second)
      ? muted('A new second review rule requires a different model.')
      : null,
    rows.some((row) => row.second) && !config.secondReviewTags.length
      ? h('p', { class: 'tx-note tx-warn' }, 'No risk tags require a second review yet.')
      : null,
    action
      ? agActionBar({
          ...action,
          onSaved: agSavedEntries(staged),
          onConfigChanged: agAcceptConflictFingerprint,
          upgrade: agUpgrade(data, 10),
          lead: 'Run in your project folder. Each row replaces its first review list.',
        })
      : null,
    action ? agDeliveryBox() : null,
  );
}

function agImageEditor(data, matrix) {
  if (!AG_STATE.edit || !matrix) return null;
  const imageRow = matrix.matrix.find((row) => row.agent === 'image-checker');
  if (
    imageRow &&
    ['claude-code', 'codex', 'antigravity'].some((client) => Boolean(imageRow.set[client]))
  )
    return null;
  const checker = data.workingConfig.imageChecker;
  const options = agModelOptions(data).filter((item) => item.provider === 'openai');
  const selected = AG_STATE.staged.get(agCellKey('image-checker', 'temrax'));
  const current = selected ? selected.models[0] : checker;
  const value = current
    ? options.find((item) => item.model === current.model && item.effort === current.effort)
    : null;
  return h(
    'div',
    { class: 'tx-pad ui-rm-editor' },
    agSelect(
      'Image checker',
      options,
      value,
      (model) =>
        agStageEdit(matrix, {
          agent: 'image-checker',
          starter: 'temrax',
          remove: !model,
          callerModel: false,
          models: model ? [model] : [],
        }),
      'Off',
    ),
    current && !value
      ? muted(
          'Currently set to ' +
            current.model +
            ' · ' +
            current.effort +
            '. ' +
            (agChoiceProblem(data, 'temrax', current) ?? ''),
        )
      : null,
    muted(agImagePermission(matrix.shares)),
  );
}

function agCrossModelPanel(agentsData) {
  const { report } = agentsData;
  const workingMatrix = report.workingFolder.state === 'read' ? report.workingFolder.matrix : null;
  const active = agActiveMatrix(report);
  const config = workingMatrix ? agentsData.workingConfig : agentsData.inEffectConfig;
  const rows = agReviewRows(active, config);
  const reviewAgents = [...new Set(active.pairings.map((p) => p.agent))];
  const multiple = new Set(rows.map((row) => row.role)).size > 1;
  const precise =
    multiple ||
    rows.some((row) => row.author.model || row.first?.fallback || row.second?.fallback) ||
    AG_PROVIDERS.some(
      ([provider]) =>
        new Set(
          active.agents
            .filter((entry) => entry.duty === 'review' && entry.provider === provider)
            .map((entry) => entry.id),
        ).size > 1,
    );
  const mode = AG_STATE.reviewMode ?? (precise ? 'agent' : 'vendor');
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
          'aria-pressed': String(mode === id),
          'data-keep': `ag-review-mode:${id}`,
          onclick: () => {
            AG_STATE.reviewMode = id;
            AG_STATE.review = {};
            agRedraw(`ag-review-mode:${id}`);
          },
        },
        label,
      ),
    ),
  );
  const labels = ['Work written by', 'First review', 'If unavailable', 'Second review (risk)'];
  const body = [
    rows.length
      ? h(
          'div',
          { class: 'tx-scroll ui-whole' },
          h(
            'table',
            {
              class: 'tx-table ui-rm-pairings ui-stacked ui-ag-stacked',
              'aria-labelledby': 'ag-cross-title',
            },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                labels.map((label) => h('th', { scope: 'col' }, label)),
              ),
            ),
            h(
              'tbody',
              null,
              rows.map(({ author, role, first, second }) =>
                h(
                  'tr',
                  { class: author.model ? 'ui-ag-exc' : null },
                  h(
                    'th',
                    { scope: 'row' },
                    agProviderLabel(author.provider ?? author.family),
                    author.model ? sub('Only ', code(author.model)) : null,
                    multiple ? sub(code(role)) : null,
                    mode === 'agent' ? agReviewDetails(active, [first, second]) : null,
                  ),
                  agReviewCell(first, labels[1], mode),
                  agReviewCell(first, labels[2], mode, true),
                  agReviewCell(second, labels[3], mode),
                ),
              ),
            ),
          ),
        )
      : null,
    h(
      'div',
      { class: 'tx-pad ui-end' },
      muted(
        config.firstReviews.length
          ? 'A model rule takes priority over the vendor rule. Only a model from the same vendor can replace an unavailable reviewer. '
          : config.secondReviewTags.length
            ? ''
            : 'No review is required. ',
        config.secondReviewTags.length
          ? 'A second review applies to ' + config.secondReviewTags.join(', ') + '.'
          : 'No risk tags require a second review.',
      ),
    ),
  ];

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
              const choice = active.matrix.find((row) => row.agent === agentName)?.set.temrax;
              const staged = AG_STATE.staged.get(agCellKey(agentName, 'temrax'));
              const shown = staged ? agEditToChoice(staged) : choice;
              const listed = shown?.profiles.map((item) => setup(item)) ?? [];
              const isOpen = AG_STATE.openStats.has(key);
              const boxId = `ag-review-stats-${idx + 1}`;
              const toggle = () => {
                if (AG_STATE.openStats.has(key)) AG_STATE.openStats.delete(key);
                else AG_STATE.openStats.add(key);
                agRedraw();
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
                h(
                  'div',
                  { class: 'tx-row' },
                  listed,
                  staged ? sub(staged.remove ? 'Staged removal' : 'Staged change') : null,
                  workingMatrix && AG_STATE.edit && choice && AG_AGENT_ID.test(agentName)
                    ? h(
                        'button',
                        {
                          class: 'tx-btn ui-rm-icon-btn',
                          type: 'button',
                          'aria-label': 'Edit general list for ' + agentName,
                          'data-keep': `ag-review-edit:${agentName}`,
                          onclick: () => {
                            agOpenEditor(
                              agentsData,
                              'cell',
                              agentName,
                              'temrax',
                              shown,
                              `ag-review-edit:${agentName}`,
                            );
                          },
                        },
                        'Edit general list',
                      )
                    : null,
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
        workingMatrix && report.workingFolder.agentsDiffer ? 'Showing the working folder. ' : '',
        config.familyMode === 'single-family'
          ? 'This project reviews within one family.'
          : 'The first reviewer must come from a different family than the authors.',
      ),
    ),
    body,
    agReviewEditor(agentsData, mode, workingMatrix),
    reviewActivity,
  );
}

function agInitSetup(agentsData) {
  if (AG_STATE.setup) return AG_STATE.setup;
  const active = agActiveMatrix(agentsData.report);
  const working = agentsData.workingConfig;
  const setup = active?.setup === 'qa' ? 'review-and-qa' : (active?.setup ?? 'review-and-qa');
  const writers = working?.writers?.length ? [...working.writers] : ['claude', 'codex'];
  // No scope chooser here. Let apply preserve each rule's own paths.
  AG_STATE.setup = { setup, writers, reviewers: [], qa: '' };
  return AG_STATE.setup;
}

function agNeedsSchemaUpgrade(agentsData) {
  const version = agentsData?.workingConfig?.schemaVersion;
  return typeof version === 'number' && version < 7;
}

function agSchemaUpgradeNote() {
  return note(
    'temrax.config.json needs schemaVersion 7 or newer first.',
    'Run temrax init on an untouched setup, or update schemaVersion in temrax.config.json by hand, then try again.',
  );
}

function agUpgrade(data, version) {
  return data.workingConfig?.schemaVersion < version ? version : null;
}

function agPermission(provider, operations, sides, attachments) {
  return `${agProviderLabel(provider)} may receive project data for ${operations.join(' and ')} (${sides.join(' and ')}, ${attachments ? 'with' : 'without'} attachments).`;
}

// Only apply and review supply a default budget. Editing an agent with set
// preserves the stored amount, including zero.
function agReviewPayment(data, firstSetup) {
  const config = data.workingConfig;
  if (
    config?.route !== 'api-first' ||
    (firstSetup && !config.routeInFile && !config.reviewRoleCount)
  )
    return { text: 'This setup uses subscriptions only.' };
  const { maxBudgetUsd, budgetPolicy } = data.report.workingFolder.matrix.limits;
  if (config.budgetInFile && maxBudgetUsd === 0 && (firstSetup || budgetPolicy !== 'warn'))
    return {
      problem:
        'The API budget is 0 USD. In Smart API Router, choose Subscription only or set a positive budget per job before setting up review.',
    };
  const amount = config.budgetInFile ? maxBudgetUsd : RT_DEFAULT_BUDGET;
  const policy =
    budgetPolicy === 'warn' ? 'Jobs can cost more with a warning.' : 'Jobs stop at the budget.';
  return {
    text: `API key first. This ${config.budgetInFile ? 'keeps' : 'sets'} the budget at ${amount} USD per job. ${policy}`,
  };
}

function agSetupEffects(data, choice) {
  const config = data.workingConfig;
  const qa = choice.setup === 'review-and-qa';
  const paths = (scope) => (Array.isArray(scope) ? scope.join(', ') : 'the whole repository');
  const rules = [
    `Required review for ${paths(config.scope)} by another model family, up to ${config.reviewRounds} rounds.`,
    config.secondReviewTags.length
      ? 'Second review required for changes tagged ' + config.secondReviewTags.join(', ') + '.'
      : 'No second review required.',
    qa ? `QA plan required for ${paths(config.qaScope)}.` : 'No QA plan required.',
  ];
  // The empty setup starts with no reviewers. As in reviewersFor, add the
  // suggested other family only for writers not covered by an earlier choice.
  const reviews = new Set();
  for (const writer of choice.writers) {
    const author = AG_WRITER_LIST.find((item) => item.writer === writer)?.provider;
    if (![...reviews].some((provider) => provider !== author))
      reviews.add(author === 'openai' ? 'anthropic' : 'openai');
  }
  const providers = new Set(reviews);
  if (qa) providers.add('anthropic');
  const shares = data.report.workingFolder.matrix.shares;
  const permissions = [...providers].map((provider) => {
    const current = shares.find((s) => s.provider === provider);
    const operations = reviews.has(provider) ? ['review'] : [];
    if (qa && provider === 'anthropic') operations.push('QA');
    const sides =
      reviews.has(provider) || current?.sides.includes('candidate')
        ? ['base', 'candidate']
        : ['base'];
    return agPermission(provider, operations, sides, current?.attachments);
  });
  return h(
    'ul',
    null,
    [...rules, ...permissions].map((text) => h('li', null, text)),
  );
}

function agEmptyPanel(agentsData) {
  if (agNeedsSchemaUpgrade(agentsData)) return agSchemaUpgradeNote();
  if (agentsData.workingConfig?.exceedsSetups)
    return note(
      'This setup cannot represent the required reviews or QA plans.',
      'Edit the rules in temrax.config.json by hand.',
    );
  const s = agInitSetup(agentsData);
  const working = agentsData.report.workingFolder;
  const fingerprint = working.state === 'read' ? working.fingerprint : null;
  const action = agApplyAction(s, fingerprint);
  const review = s.setup !== 'verify';
  const payment = review ? agReviewPayment(agentsData, true) : {};

  return h(
    'section',
    { class: 'tx-panel', 'aria-labelledby': 'ag-empty-title' },
    h(
      'div',
      { class: 'tx-pad ui-head' },
      h('h2', { id: 'ag-empty-title' }, 'No agents configured yet'),
      muted('Choose how Temrax should check changes in this project.'),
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
              'data-keep': `ag-setup:${value}`,
              checked: s.setup === value,
              onchange: () => {
                s.setup = value;
                s.edited = true;
                agRedraw(`ag-setup:${value}`);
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
                    'data-keep': `ag-writer:${writer}`,
                    checked: s.writers.includes(writer),
                    onchange: (event) => {
                      s.edited = true;
                      if (event.target.checked) {
                        if (!s.writers.includes(writer)) s.writers.push(writer);
                      } else if (s.writers.length > 1) {
                        s.writers = s.writers.filter((item) => item !== writer);
                      }
                      agRedraw(`ag-writer:${writer}`);
                    },
                  }),
                  client,
                ),
              ),
            ),
          )
        : null,
      payment.text ? [muted(payment.text), agSetupEffects(agentsData, s)] : null,
      payment.problem
        ? h('p', { class: 'tx-note tx-warn' }, payment.problem)
        : agActionBar({
            ...action,
            technical: review,
            upgrade: s.setup === 'review-and-qa' ? agUpgrade(agentsData, 8) : null,
            lead: 'Run this command in your project folder.',
            onConfigChanged: agAcceptConflictFingerprint,
            onSaved: () => {
              if (
                AG_STATE.setup === s &&
                agApplyAction(s, fingerprint).commandText === action.commandText
              )
                AG_STATE.setup = null;
            },
          }),
      payment.problem ? null : agDeliveryBox(),
    ),
  );
}

// A background update may replace every figure while the editor is open. Never
// attach a fresh --expect to choices drafted against a different working file.
function agBindDraft(fingerprint) {
  if (AG_STATE.fingerprint === fingerprint) return;
  const { staged, editor, review, reviewEdits, reviewMode, setup } = AG_STATE;
  if (
    AG_STATE.fingerprint !== undefined &&
    (editor || staged.size || review.author || reviewEdits.size || setup?.edited)
  ) {
    AG_STATE.stale = { staged, editor, review, reviewEdits, reviewMode, setup };
    Object.assign(AG_STATE, {
      staged: new Map(),
      editor: null,
      review: {},
      reviewEdits: new Map(),
      reviewMode: null,
      edit: false,
    });
  }
  AG_STATE.setup = null;
  AG_STATE.fingerprint = fingerprint;
}

function agReconsiderDraft() {
  if (!AG_STATE.stale || !AG_STATE.fingerprint) return;
  Object.assign(AG_STATE, AG_STATE.stale, { edit: true, stale: null });
}

// Use the project’s own client profiles. A router entry cannot establish which
// model a user can choose in a coding client.
function agExamplePrompts(data) {
  const rows = agActiveMatrix(data.report)?.matrix ?? [];
  const choices = [];
  for (const [client, label] of AG_STARTERS) {
    if (client === 'temrax') continue;
    for (const { agent, set } of rows) {
      for (const profile of set[client]?.profiles ?? []) {
        if (
          !AG_AGENT_ID.test(agent) ||
          (data.modelLists?.[client]
            ? agClientProvider(data, client, profile.model)
            : AG_CLIENT_PROVIDERS[client]) !== profile.provider
        )
          continue;
        if (
          !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/u.test(profile.model) ||
          !/^[a-z0-9_-]+$/u.test(profile.effort)
        )
          continue;
        const list = data.modelLists?.[client];
        if (
          list &&
          (!list.names.includes(profile.model) ||
            (list.efforts[profile.model] && !list.efforts[profile.model].includes(profile.effort)))
        )
          continue;
        choices.push({ agent, client, label, model: profile.model, effort: profile.effort });
      }
    }
  }
  // Prefer project choices. Fill gaps only with names confirmed by this client.
  for (const [client, label] of AG_STARTERS) {
    if (client === 'temrax') continue;
    const list = data.modelLists?.[client];
    if (!list) continue;
    const agent =
      choices.find((entry) => entry.client === client && entry.agent === 'implementer')?.agent ??
      choices.find((entry) => entry.client === client)?.agent ??
      'implementer';
    for (const model of list.names) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/u.test(model)) continue;
      const efforts = list.efforts[model] ?? [];
      for (const effort of efforts)
        choices.push({ agent, client, label, model, effort, discovered: true });
    }
  }
  // Use the first choice in the selected cell as the default. Another role
  // can point to the very same model and effort, so compare the pair itself.
  const targets = new Map();
  for (const entry of choices) {
    const id = agCellKey(entry.agent, entry.client);
    if (!targets.has(id)) targets.set(id, entry);
  }
  const cases = [...targets.values()].map((target) => {
    const alternative = choices.find(
      (candidate) =>
        candidate.client === target.client &&
        (candidate.model !== target.model || candidate.effort !== target.effort),
    );
    return {
      ...target,
      ...alternative,
      agent: target.agent,
      changed: Boolean(alternative || target.discovered),
    };
  });
  const preferred = cases.filter((choice) => choice.agent === 'implementer');
  const alternatives = [...preferred, ...cases].filter((choice) => choice.changed);
  const first = alternatives[0] ?? preferred[0] ?? cases[0];
  const next =
    alternatives.find((choice) => choice.client !== first.client) ??
    alternatives.find((choice) => choice.model !== first.model || choice.effort !== first.effort) ??
    first;
  const request = (choice) =>
    `use ${choice?.model ?? '<model>'} at ${choice?.effort ?? '<effort>'} effort for the ${choice?.agent ?? 'implementer'} in ${choice?.label ?? '<client>'}.`;
  const hint = (choice) =>
    !choice
      ? 'Replace the placeholders with your client, model and effort. '
      : choice.changed
        ? ''
        : 'This example uses the current choice. Adapt it to another available model or effort. ';
  return [
    [
      'For one task',
      'Fix the stock check. For this task only, ' + request(first),
      hint(first) + 'Counts for this task only. The matrix stays as it is.',
    ],
    [
      'From now on',
      'From now on, ' + request(next) + ' Save it with `temrax agents set` as a separate change.',
      hint(next) +
        'Your agent changes this one cell with temrax agents set, in a change of its own. It counts once that change is on your default branch. If your client may not write the file, run the command yourself.',
    ],
    [
      'What a prompt cannot do',
      'Skip the review.',
      'The default branch decides whether a review is required and who reviews. If one is required, delivery still asks for it.',
      false,
    ],
  ];
}

function agExamples(data) {
  return h(
    'details',
    {
      class: 'tx-panel ui-ag-examples',
      open: AG_STATE.examplesOpen,
      ontoggle: ({ currentTarget }) => {
        if (currentTarget.isConnected) AG_STATE.examplesOpen = currentTarget.open;
      },
    },
    h('summary', { class: 'tx-pad' }, 'Example: choose agents in your prompt'),
    agExamplePrompts(data).map(([title, prompt, result, copy = true]) =>
      h(
        'div',
        { class: 'tx-pad ui-rm-setup-cmd' },
        h('h3', null, title),
        copy
          ? command(prompt, { label: 'Copy prompt' })
          : h('div', { class: 'ui-command' }, h('pre', null, code(prompt))),
        muted(result),
      ),
    ),
  );
}

function agStandardAction(edits, fingerprint, whole) {
  const parts = ['temrax', 'agents', 'set'];
  const cells = [];
  for (const { agent, client, callerModel, models } of edits) {
    const tokens = callerModel ? ['caller', ...models] : models;
    if (!whole)
      parts.push('--agent', agent, '--client', client, '--models', agShellQuote(tokens.join(',')));
    cells.push({ agent, client, callerModel, models });
  }
  if (whole) parts.push('--standard');
  parts.push('--expect', agShellQuote(fingerprint));
  return {
    commandText: parts.join(' '),
    savePayload: { kind: 'set', expect: fingerprint, edits: cells },
  };
}

function agStandardChoices(offer, fingerprint, upgrade) {
  if (!offer.edits.length) {
    const clients = offer.missingClients.map((client) => AG_STARTER_LABEL[client]);
    return clients.length
      ? muted(
          'No standard client agents are available to add. Not found on this computer: ' +
            clients.join(', ') +
            '.',
        )
      : null;
  }
  const rows = new Map();
  for (const edit of offer.edits) {
    if (!rows.has(edit.agent)) rows.set(edit.agent, []);
    rows.get(edit.agent).push(edit);
  }
  const row = ([agent, edits]) => {
    const content = edits.map(({ client, callerModel, models }) =>
      h(
        'li',
        null,
        h('strong', null, AG_STARTER_LABEL[client]),
        ' · ',
        [...(callerModel ? ['Model of the caller'] : []), ...models].join(' → '),
      ),
    );
    return h(
      'details',
      { class: 'ui-ag-offer' },
      h(
        'summary',
        null,
        code(agent),
        ' · ',
        edits.map((edit) => AG_STARTER_LABEL[edit.client]).join(', '),
      ),
      h('ul', null, content),
      offer.hasMatrix
        ? agActionBar({
            ...agStandardAction(edits, fingerprint, false),
            upgrade,
            lead: 'Add only this agent in the listed clients.',
          })
        : null,
    );
  };
  return [
    muted(
      offer.hasMatrix
        ? 'Choose one missing agent. Your existing assignments stay as they are.'
        : 'Check each assignment before adding the list. This changes only client agents in the working file. It starts no job or review.',
    ),
    [...rows].map(row),
    !offer.hasMatrix
      ? agActionBar({
          ...agStandardAction(offer.edits, fingerprint, true),
          upgrade,
          lead: 'Run in the project folder to add the listed agents.',
        })
      : null,
  ];
}

function agHarnessAction(agent, model, shares) {
  // --share replaces the provider's operations, sides and attachment permission.
  const current = shares.find((entry) => entry.provider === 'anthropic');
  const share = {
    provider: 'anthropic',
    operations: [...new Set([...(current?.operations ?? []), 'review'])],
    sides: ['base', 'candidate'],
    attachments: current?.attachments ?? false,
  };
  const spec = [share.provider, share.operations.join(','), share.sides.join(',')];
  if (share.attachments) spec.push('attachments');
  return {
    what:
      '--agent ' +
      agent +
      ' --models ' +
      agShellQuote(model) +
      ' --share ' +
      agShellQuote(spec.join(':')),
    payload: { edits: [{ agent, models: [model] }], shares: [share] },
  };
}

function agOptionalAgents(offer, fingerprint, data) {
  if (!offer.optional.length) return null;
  const shares = data?.report?.workingFolder?.matrix?.shares ?? [];
  const providersByModel =
    data?.catalog?.models?.length || data?.workingConfig?.existingModels?.length
      ? agProvidersByModel(
          data?.catalog?.models ?? [],
          data?.workingConfig?.existingModels ?? [],
          data?.modelLists ?? null,
        )
      : null;
  const showHeading =
    !offer.hasMatrix || offer.edits.length || offer.missingClients.length || offer.skipped?.length;
  return [
    showHeading ? h('h3', { id: 'ag-optional-title' }, 'Optional router agents') : null,
    muted(
      'Check the data permissions for each agent before you choose. Adding a route alone does not require a review.',
    ),
    h(
      'div',
      { class: 'tx-scroll ui-whole' },
      h(
        'table',
        {
          class: 'tx-table ui-stacked ui-ag-stacked ui-ag-optional',
          'aria-labelledby': showHeading ? 'ag-optional-title' : 'ag-standard-title',
        },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            h('th', { scope: 'col' }, 'Agent'),
            h('th', { scope: 'col' }, 'When you run it'),
          ),
        ),
        h(
          'tbody',
          null,
          offer.optional.map(({ agent, model, description, guide }) => {
            if (guide)
              return h(
                'tr',
                null,
                h('th', { scope: 'row' }, code(agent)),
                h('td', { 'data-label': 'When you run it' }, description, muted(guide)),
              );
            const image = agent === 'image-checker';
            const provider = image ? 'openai' : 'anthropic';
            const [name, effort] = model.split(':');
            const problem = agChoiceProblem(data, 'temrax', {
              provider,
              model: name,
              effort,
            });
            const token = providersByModel
              ? agModelToken({ provider, model: name, effort }, providersByModel)
              : model;
            const { what, payload } = image
              ? { what: '--image ' + agShellQuote(token), payload: { image: token } }
              : agHarnessAction(agent, token, shares);
            return h(
              'tr',
              null,
              h('th', { scope: 'row' }, code(agent)),
              h(
                'td',
                { 'data-label': 'When you run it' },
                image
                  ? agImagePermission(shares) + ' ' + description
                  : description +
                      (shares.find((s) => s.provider === provider)?.attachments
                        ? ' Attachments remain permitted.'
                        : ' No attachments.'),
                problem
                  ? muted(problem)
                  : h(
                      'details',
                      { class: 'ui-ag-offer' },
                      h('summary', { 'aria-label': 'Turn on ' + agent }, 'Turn on'),
                      agActionBar({
                        commandText:
                          'temrax agents set ' + what + ' --expect ' + agShellQuote(fingerprint),
                        savePayload: { kind: 'set', expect: fingerprint, ...payload },
                        lead: 'Run this command in your project folder to save the route and its data permissions.',
                      }),
                    ),
              ),
            );
          }),
        ),
      ),
    ),
  ];
}

const AG_MODEL_STATUS_LINES = {
  updated: 'List refreshed.',
  fresh: 'The saved list is still current.',
  no_key: 'No key is set. Add one in Smart API Router, then look up again.',
  not_signed_in: 'Sign in to this client, then look up again.',
  timeout: 'The lookup took too long. Try again.',
  partial_page: 'Only part of the list arrived. Try again.',
  malformed: 'Temrax could not read the reply. Check for a client update.',
  unconfirmed: 'Temrax could not confirm the list. Try again later.',
  store_failed:
    'Temrax could not update the list on this computer. Check that you can write to ~/.temrax/state/models.',
};

function agModelRefreshLine(entry) {
  const label = entry?.label || entry?.source || 'Model list';
  const status = entry?.status;
  const retained =
    status !== 'updated' &&
    status !== 'fresh' &&
    status !== 'no_key' &&
    status !== 'not_signed_in' &&
    typeof entry?.fetchedAt === 'string' &&
    entry.fetchedAt.length > 0;
  const suffix = retained ? ' The previous list is still available.' : '';
  if (status === 'not_installed') return [label + suffix];
  if (status === 'refused') {
    return [
      `${label} · The vendor refused the key. Check the key in your shell or run `,
      code(`temrax keys set ${entry.source}`),
      `.${suffix}`,
    ];
  }
  const message = AG_MODEL_STATUS_LINES[status] ?? 'The list is unavailable. Try again later.';
  return [`${label} · ${message}${suffix}`];
}

async function agRunModelsRefresh() {
  const live = agLiveConnection();
  if (!live || !live.refreshModels || !live.isConnected() || AG_STATE.modelsRefreshing) return;
  AG_STATE.modelsRefreshing = true;
  AG_STATE.modelsStatus = null;
  show();
  const res = await live.refreshModels({});
  AG_STATE.modelsRefreshing = false;
  if (res.status === 200 && res.body?.ok) {
    const results = Array.isArray(res.body.results) ? res.body.results : [];
    AG_STATE.modelsStatus = {
      ok: true,
      heading: 'Model lists',
      lines: results.length
        ? results.map(agModelRefreshLine)
        : [['No model lists were reported. Try “Look up again”.']],
    };
    if (res.body.agents) live.publishAgents(res.body.agents, res.body.generation);
    else show();
    return;
  }
  AG_STATE.modelsStatus = {
    ok: false,
    text: res.body?.message || 'Could not refresh model lists.',
    lines: [],
  };
  show();
}

function agRefreshModelsControl(staticLead) {
  const live = agLiveConnection();
  if (!live || !live.refreshModels) {
    return [command('temrax agents models --refresh'), staticLead ? muted(staticLead) : null];
  }
  const connected = live.isConnected();
  const busy = AG_STATE.modelsRefreshing;
  const status = AG_STATE.modelsStatus;
  return [
    h(
      'div',
      { class: 'tx-row ui-live-action-row' },
      h(
        'button',
        {
          class: 'tx-btn tx-primary',
          type: 'button',
          'data-live-action': 'models-refresh',
          disabled: !connected || busy,
          onclick: () => void agRunModelsRefresh(),
        },
        busy ? 'Looking up models…' : 'Look up again',
      ),
      !connected ? muted('Live updates stopped. Run temrax ui again.') : null,
    ),
    status
      ? h(
          'div',
          {
            class: status.ok ? 'tx-note ui-rm-info' : 'tx-note tx-warn',
            role: 'status',
          },
          status.heading ? h('p', null, h('strong', null, status.heading)) : null,
          ...(status.lines ?? []).map((parts) => h('p', null, ...parts)),
          status.text ? h('p', null, status.text) : null,
        )
      : null,
    muted('Or run in the project folder: ', code('temrax agents models --refresh')),
  ];
}

function agModelLists(data) {
  const providers = AG_PROVIDERS.map(([provider, label]) => [provider, label + ' API']);
  const rows = [...AG_STARTERS.slice(0, 3), ...providers].map(([source, title]) => {
    const list = data.modelLists?.[source];
    const description = !list
      ? 'No list. Price list and custom names are not checked.'
      : (list.names.length ? plural(list.names.length, 'model') : 'Empty list') +
        ' · ' +
        `${utc(list.fetchedAt)} UTC`;
    return h('li', null, h('strong', null, list?.label ?? title), ' · ', description);
  });
  return h(
    'details',
    {
      class: 'tx-panel ui-ag-examples',
      open: AG_STATE.modelsOpen,
      ontoggle: ({ currentTarget }) => {
        if (currentTarget.isConnected) AG_STATE.modelsOpen = currentTarget.open;
      },
    },
    h('summary', { class: 'tx-pad' }, 'Model lists'),
    h(
      'div',
      { class: 'tx-pad ui-rm-setup-cmd' },
      muted(
        'Each client and API has its own list. Opening this page uses the last complete answer.',
      ),
      h('ul', null, rows),
      muted(
        'Where a list gives no effort levels, the adapter suggests levels not confirmed by the vendor.',
      ),
      agLiveConnection()?.refreshModels ? null : h('h3', null, 'Look up again'),
      ...agRefreshModelsControl('Run in the project folder, then reopen the page with temrax ui.'),
    ),
  );
}

function agManualHint(list) {
  if (list?.refreshProblem)
    return (
      list.refreshProblem + ' Use temrax agents set with --unchecked to save an unlisted name.'
    );
}

function agSkippedCells(offer, lists) {
  const skipped = offer.skipped ?? [];
  if (!skipped.length) return [];
  const clients = [...new Set(skipped.map(({ client }) => client))];
  const refreshable = clients.filter((client) => !lists?.[client]?.refreshProblem);
  return [
    ...skipped.map(({ agent, client, unavailable }) =>
      h(
        'div',
        { class: 'ui-ag-offer' },
        h('strong', null, 'Skipped ', code(agent), ' in ', AG_STARTER_LABEL[client]),
        muted('The list does not offer ', code(unavailable), '.'),
      ),
    ),
    ...clients.flatMap((client) => {
      const hint = agManualHint(lists?.[client]);
      return hint ? [muted(hint)] : [];
    }),
    ...(refreshable.length
      ? [
          muted(
            'Update ' +
              refreshable.map((client) => AG_STARTER_LABEL[client]).join(', ') +
              ' and look up the models again.',
          ),
          ...agRefreshModelsControl(null),
        ]
      : []),
  ];
}

function agStandardPanel(data) {
  const working = data.report.workingFolder;
  const offer = data.standard;
  if (
    !offer ||
    AG_STATE.stale ||
    working.state !== 'read' ||
    !working.fingerprint ||
    agNeedsSchemaUpgrade(data)
  )
    return null;
  if (
    offer.hasMatrix &&
    !offer.edits.length &&
    !offer.missingClients.length &&
    !offer.skipped?.length &&
    !offer.optional.length
  )
    return null;
  const title = offer.hasMatrix
    ? offer.edits.length || offer.missingClients.length || offer.skipped?.length
      ? 'Add a missing standard agent'
      : 'Optional router agents'
    : 'Start with the standard agents';
  return h(
    'details',
    {
      class: 'tx-panel ui-ag-examples',
      open: AG_STATE.standardOpen,
      ontoggle: ({ currentTarget }) => {
        if (currentTarget.isConnected) AG_STATE.standardOpen = currentTarget.open;
      },
    },
    h('summary', { class: 'tx-pad', id: 'ag-standard-title' }, title),
    h(
      'div',
      { class: 'tx-pad ui-rm-setup-cmd' },
      agStandardChoices(offer, working.fingerprint, agUpgrade(data, 10)),
      agSkippedCells(offer, data.modelLists),
      agOptionalAgents(offer, working.fingerprint, data),
    ),
  );
}

function drawAgents() {
  if (typeof agSyncSavedBanner === 'function') agSyncSavedBanner(DATA.agents);
  const head = h(
    'div',
    { class: 'tx-intro' },
    h('h1', { id: 'title', tabindex: -1 }, 'Agents in the Matrix'),
    standing(),
    muted(
      'Which model does which work, in each client and through the Smart API Router. It reads ',
      code('temrax.config.json'),
      ' on the main branch and in your working folder.',
    ),
  );
  const agentsData = DATA.agents ?? null;
  agBindDraft(agentsData?.report?.workingFolder?.fingerprint ?? null);
  if (AG_STATE.stale)
    head.append(
      note('Configuration changed', [
        'The working file changed. Your choices are on hold. Check the new settings below. ',
        code('config_changed'),
        h(
          'div',
          { class: 'tx-row' },
          AG_STATE.fingerprint
            ? h(
                'button',
                {
                  class: 'tx-btn',
                  type: 'button',
                  'data-keep': 'ag-stale-review',
                  onclick: () => {
                    agReconsiderDraft();
                    agRedraw('ag-edit-toggle');
                  },
                },
                'Review my choices',
              )
            : null,
          h(
            'button',
            {
              class: 'tx-btn',
              type: 'button',
              'data-keep': 'ag-stale-discard',
              onclick: () => {
                AG_STATE.stale = null;
                agRedraw('ag-edit-toggle');
              },
            },
            'Discard my choices',
          ),
        ),
      ]),
    );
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

  const refused = [report.inEffect, report.workingFolder].filter(
    (reading) => reading.state === 'refused',
  );
  if (refused.length)
    return [
      head,
      ...refused.map((reading) => note(reading.cause, [code(reading.code), ' ', reading.next])),
    ];
  if (report.workingFolder.state === 'missing' && !hasAny)
    return [head, note(report.workingFolder.cause, report.workingFolder.next)];
  if (!hasAny && AG_STATE.stale)
    return [head, agSavedBanner(), agLiveNoticeBanner(), muted('No agents configured yet.')];
  if (!hasAny)
    return [
      head,
      agSavedBanner(),
      agLiveNoticeBanner(),
      agStandardPanel(agentsData),
      agExamples(agentsData),
      agModelLists(agentsData),
      agEmptyPanel(agentsData),
    ];
  return [
    head,
    agNeedsSchemaUpgrade(agentsData) ? agSchemaUpgradeNote() : null,
    agSavedBanner(),
    agLiveNoticeBanner(),
    agMatrixPanel(agentsData),
    agExamples(agentsData),
    agStandardPanel(agentsData),
    agModelLists(agentsData),
    agCrossModelPanel(agentsData),
  ];
}

if (typeof addArea === 'function') {
  addArea({
    id: 'agents',
    title: 'Agents',
    draw: drawAgents,
  });
}
