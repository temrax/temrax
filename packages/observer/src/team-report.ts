import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  readTeamReport,
  type TeamFigure,
  type TeamEvent,
  type TeamReport,
  type GapPayload,
  type ObservationStream,
} from '@temrax/schema/observer-event';
import { namespaceFolder, type StreamLayout } from './layout.ts';
import { judgeTeamDelivery, type DeliveryFacts, type DeliveryPredicate } from './predicates.ts';
import { distinctFacts, teamJournal, type TeamJournal } from './team-journal.ts';
import { timingMarkdown } from './process-markdown.ts';
import { teamTime, timingReport } from './timing.ts';
import { gap, teamDigest } from './team-facts.ts';

type Charge = Extract<TeamEvent, { kind: 'usage' }>;
const usd = (value: bigint) =>
  value / 1000000000n + '.' + String(value % 1000000000n).padStart(9, '0');

function figure(charges: readonly Charge[], incomplete: boolean): TeamFigure {
  const deliveries = new Set(charges.map((item) => item.context.delivery)).size;
  if (!deliveries) return { state: 'unknown', deliveries, total: null, perDelivery: null };
  let min: bigint | null = 0n;
  let max = 0n;
  for (const { payload } of charges) {
    min = min === null || payload.minNano === null ? null : min + BigInt(payload.minNano);
    max += BigInt(payload.maxNano!);
  }
  const by = BigInt(deliveries);
  return {
    state: incomplete ? 'partial' : 'known',
    deliveries,
    total: { minUsd: min === null ? null : usd(min), maxUsd: usd(max) },
    perDelivery: { minUsd: min === null ? null : usd(min / by), maxUsd: usd((max + by - 1n) / by) },
  };
}

export interface TeamScope {
  readonly observedAt: string;
  readonly stream: ObservationStream;
  readonly deliveries: readonly DeliveryFacts[];
  readonly predicate: DeliveryPredicate;
}

function checkedCharges(journal: TeamJournal, scope: TeamScope) {
  const facts = new Map<string, TeamEvent[]>();
  for (const event of distinctFacts(journal.people.values())) {
    const id = event.context.delivery;
    if (!id) {
      if (event.kind === 'usage' && !event.payload.superseded)
        journal.people
          .get(event.context.account.toLowerCase())!
          .gaps.push(gap('attribution', 'missing_source'));
      continue;
    }
    const group = facts.get(id) ?? [];
    group.push(event);
    facts.set(id, group);
  }
  const charges: Charge[] = [];
  for (const delivery of scope.deliveries) {
    const id = teamDigest('delivery', delivery.delivery);
    const events = facts.get(id) ?? [];
    const outcome = judgeTeamDelivery(scope.predicate, delivery, events);
    if (!outcome.checked) {
      if (
        outcome.reasons.some((reason) => reason.endsWith('_missing') || reason.endsWith('_unknown'))
      )
        journal.gaps.push(gap('source', 'missing_source'));
      continue;
    }
    const before = charges.length;
    for (const event of events) {
      if (event.kind !== 'usage' || event.payload.superseded) continue;
      if (event.payload.maxNano !== null) charges.push(event);
      else {
        const person = journal.people.get(event.context.account.toLowerCase())!;
        if (!person.gaps.some((item) => item.reason === 'missing_cost'))
          person.gaps.push(gap('cost', 'missing_cost'));
      }
    }
    if (before === charges.length) journal.gaps.push(gap('cost', 'missing_cost'));
  }
  return {
    charges,
    timing: timingReport(
      scope.deliveries.map((item) => {
        const id = teamDigest('delivery', item.delivery);
        return teamTime(id, facts.get(id) ?? []);
      }),
    ),
  };
}

function combine(gaps: readonly GapPayload[]) {
  const grouped = new Map<string, GapPayload>();
  for (const item of gaps) {
    const key = item.dimension + '/' + item.reason;
    const records = (grouped.get(key)?.records ?? 0) + item.records;
    if (!Number.isSafeInteger(records)) return [...gaps];
    grouped.set(key, { ...item, records });
  }
  return [...grouped.values()];
}

export function teamReport(input: TeamJournal, scope: TeamScope): TeamReport {
  const journal: TeamJournal = {
    gaps: [...input.gaps],
    people: new Map(
      [...input.people].map(([key, person]) => [key, { ...person, gaps: [...person.gaps] }]),
    ),
  };
  const { charges, timing } = checkedCharges(journal, scope);
  const people = [...journal.people.keys()].sort().map((key) => {
    const { account, gaps } = journal.people.get(key)!;
    const own = charges.filter((charge) => charge.context.account.toLowerCase() === key);
    if (!own.length && !gaps.length) gaps.push(gap('cost', 'missing_cost'));
    return { account, figure: figure(own, gaps.length > 0), gaps: combine(gaps) };
  });
  const incomplete = journal.gaps.length > 0 || people.some((row) => row.gaps.length);
  return readTeamReport(
    JSON.stringify({
      schemaVersion: 2,
      timing,
      observedAt: scope.observedAt,
      stream: scope.stream,
      team: figure(charges, incomplete),
      people,
      gaps: combine(journal.gaps),
    }),
  );
}

function render(report: TeamReport) {
  const amount = (bounds: TeamFigure['total']) =>
    !bounds
      ? 'unknown'
      : bounds.minUsd === null
        ? 'up to ' + bounds.maxUsd
        : bounds.minUsd === bounds.maxUsd
          ? bounds.minUsd
          : bounds.minUsd + ' to ' + bounds.maxUsd;
  const row = (name: string, value: TeamFigure, gaps: readonly GapPayload[]) =>
    [
      name,
      value.state,
      value.deliveries,
      amount(value.total),
      amount(value.perDelivery),
      gaps
        .map((item) => item.dimension + '/' + item.reason + ' (' + item.records + ')')
        .join(', ') || '-',
    ].join(' | ');
  return [
    '# Team cost per checked delivery',
    '',
    report.stream + ' at ' + report.observedAt,
    '',
    'Coverage includes locally visible refs and known accounts only. Amounts are API-equivalent USD.',
    '',
    'Account | Coverage | Deliveries | Total | Per delivery | Gaps',
    '--- | --- | ---: | ---: | ---: | ---',
    row('Team', report.team, report.gaps),
    ...report.people.map((person) => row('`' + person.account + '`', person.figure, person.gaps)),
    ...(report.schemaVersion === 2 ? timingMarkdown(report.timing) : []),
    '',
  ].join('\n');
}

const TEAM_REPORT_COLLISION_LIMIT = 1000;

export async function writeTeamReport(
  layout: StreamLayout,
  scope: TeamScope,
  actor: string | null,
  accounts: Iterable<string>,
  candidates: readonly string[],
  incomplete: boolean,
) {
  const journal = await teamJournal(layout, scope.observedAt, actor, accounts, candidates);
  if (incomplete) journal.gaps.push(gap('source', 'missing_source'));
  const report = teamReport(journal, scope);
  const levels = [...layout.streamLevels, 'reports'];
  const folder = namespaceFolder(layout, levels, true);
  const options = { flag: 'wx', mode: 0o600 } as const;
  let written = report;
  let name = '';
  for (let attempt = 0; ; attempt++) {
    name = written.observedAt.replace(/[-:.]/gu, '') + '.team';
    const jsonPath = join(folder, name + '.json');
    const mdPath = join(folder, name + '.md');
    let createdJson = false;
    try {
      writeFileSync(jsonPath, JSON.stringify(written, null, 2) + '\n', options);
      createdJson = true;
      writeFileSync(mdPath, render(written), options);
      break;
    } catch (error) {
      if (createdJson) {
        try {
          rmSync(jsonPath, { force: true });
        } catch {
          // Best-effort cleanup of the JSON file this call just created.
        }
      }
      if (
        (error as NodeJS.ErrnoException | null)?.code !== 'EEXIST' ||
        attempt + 1 >= TEAM_REPORT_COLLISION_LIMIT
      )
        throw error;
      written = {
        ...written,
        observedAt: new Date(Date.parse(written.observedAt) + 1).toISOString(),
      };
    }
  }
  const path = [...levels, name].join('/');
  return {
    teamReport: path + '.md',
    teamReportJson: path + '.json',
    teamCoverage: report.team.state,
  };
}
