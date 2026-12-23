import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import type { ObservationReport } from '@temrax/observer';
import { formatUsd } from '@temrax/pricing';
import type { PageData } from '../../src/ui/page.ts';

export const dataOf = (html: string): PageData =>
  JSON.parse(/<script type="application\/json" id="data">(.*?)<\/script>/su.exec(html)![1]!);

interface Total {
  readonly valued: number;
  readonly min: bigint | null;
  readonly max: bigint | null;
}
const script = readFileSync(new URL('../../src/ui/page/figures.js', import.meta.url), 'utf8');

/** What the page's own script adds up over all its data is what the report says. */
export function assertSameFigures(html: string, { figures }: ObservationReport): void {
  const filters = { period: 'all', result: '', implementer: '', reviewer: '', search: '' };
  const shown: Record<'allIn' | 'direct' | 'total' | 'unbound', Total | null> = runInNewContext(
    `${script};figuresOf(select(model, filters, 0))`,
    { model: dataOf(html).cost, filters },
  );
  const usd = (nano: bigint | null) => (nano === null ? null : formatUsd(nano));
  const ends = (total: Total | null) => total && { minUsd: usd(total.min), maxUsd: usd(total.max) };
  const { fullCostPerSuccessfulDelivery: full, costPerCheckedDelivery: direct } = figures;
  assert.deepEqual(ends(shown.allIn), full.perDelivery);
  assert.deepEqual(ends(shown.direct), direct.perDelivery);
  for (const [total, reported] of [
    [shown.total, full.total],
    [shown.unbound, figures.unattributed],
  ] as const) {
    const { minUsd, maxUsd, valued } = reported;
    assert.deepEqual({ ...ends(total), valued: total?.valued }, { minUsd, maxUsd, valued });
  }
}
