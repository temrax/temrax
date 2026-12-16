import { readGoogleUsage } from '@temrax/pricing';
import type { GoogleCharge, GoogleEntry, GoogleTokens } from '@temrax/pricing';
import { googleSpendUsd, responseBoundUsd, responseUsd } from '../spend.ts';
import { count, report } from '../types.ts';
import type { AttemptReport, Outcome, RequestReceipt, SpendLimit } from '../types.ts';
import { field } from './process.ts';

const zero: GoogleTokens = {
  input_tokens: 0,
  output_tokens: 0,
  input_tokens_details: { cached_tokens: 0 },
};

function add(total: GoogleTokens, next: GoogleTokens): GoogleTokens | null {
  const input = total.input_tokens + next.input_tokens;
  const output = total.output_tokens + next.output_tokens;
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output)) return null;
  return {
    input_tokens: input,
    output_tokens: output,
    input_tokens_details: {
      cached_tokens:
        total.input_tokens_details.cached_tokens + next.input_tokens_details.cached_tokens,
    },
  };
}

// Standard response prices are rounded up to microdollars. Sum those exactly
// at the ceiling, without rounding away any finer reservation or tier rate.
function addUsd(before: number, amount: number): number {
  const left = Math.round(before * 1e6);
  const right = Math.round(amount * 1e6);
  if (left / 1e6 === before && right / 1e6 === amount && Number.isSafeInteger(left + right))
    return (left + right) / 1e6;
  return before + amount;
}

export interface Reservation {
  readonly countedInput: number;
  readonly reservationUsd: number;
}

// One ledger per attempt. The account controls admission. Only measured and charged
// tokens enter the result. A reservation is never an estimate of an actual charge.
export class GoogleAccount {
  readonly entry: GoogleEntry;
  readonly limit: SpendLimit;
  readonly requests: RequestReceipt[] = [];
  spentUsd = 0;
  measured: GoogleTokens | null = null;
  billable = zero;
  standard = zero;
  partial = false;

  constructor(entry: GoogleEntry, limit: SpendLimit) {
    this.entry = entry;
    this.limit = limit;
  }

  reserve(countedInput: number): Reservation | null {
    const reservationUsd = responseBoundUsd(this.limit, countedInput, this.entry.maxOutputTokens);
    if (!(addUsd(this.spentUsd, reservationUsd) <= this.limit.remainingUsd)) return null;
    return { countedInput, reservationUsd };
  }

  settle(reservation: Reservation, native: unknown, charge: GoogleCharge): string | null {
    const { countedInput, reservationUsd } = reservation;
    const { measured, billable, tier, invalid } = readGoogleUsage(native, charge);
    // A counter can contradict the bound even when the rest of the usage is missing.
    const tokens = (name: string) => count(field(native, name)) ?? 0;
    const input =
      billable?.input_tokens ?? tokens('promptTokenCount') + tokens('toolUsePromptTokenCount');
    const output =
      charge === 'input'
        ? 0
        : (billable?.output_tokens ??
          tokens('candidatesTokenCount') + tokens('thoughtsTokenCount'));
    const outputExceeded = output > this.entry.maxOutputTokens;
    const exceeded = input > countedInput || outputExceeded;
    const bound = exceeded
      ? responseBoundUsd(
          this.limit,
          Math.max(countedInput, input),
          Math.max(this.entry.maxOutputTokens, output),
        )
      : reservationUsd;
    this.requests.push({
      ...reservation,
      billableInput: billable?.input_tokens ?? null,
      accountBeforeUsd: this.spentUsd,
      cachedInput: count(field(native, 'cachedContentTokenCount')) ?? null,
      exceeded,
    });
    const price = billable ? responseUsd(this.limit, billable) : null;
    // A larger prompt is evidence of a low estimate. Use the reported charge
    // when known. Unpriced responses still consume the enlarged reservation.
    const debit = googleSpendUsd(
      this.entry,
      tier,
      outputExceeded ? Math.max(price ?? 0, bound) : price,
      bound,
    );
    this.spentUsd = addUsd(this.spentUsd, debit);
    if (price === null || tier !== 'standard') this.partial = true;
    const observed = measured ? add(this.measured ?? zero, measured) : this.measured;
    const billed = billable ? add(this.billable, billable) : this.billable;
    if ((measured && !observed) || !billed) {
      this.partial = true;
      return 'token_sum_overflow';
    }
    this.measured = observed;
    this.billable = billed;
    if (tier !== 'standard') return 'unexpected_service_tier';
    this.standard = billed;
    if (outputExceeded) return 'reservation_exceeded';
    if (invalid) return 'invalid_usage';
    if (billable === null || price === null) return 'unknown_cost';
    return this.spentUsd > this.limit.remainingUsd ? 'budget' : null;
  }

  finish(
    outcome: Outcome,
    detail: string | null,
    fields: Partial<AttemptReport> = {},
  ): AttemptReport {
    return report(outcome, {
      ...fields,
      detail,
      usage: this.measured,
      spentUsd: this.spentUsd,
      accounting: {
        billableUsage: this.billable,
        costCoverage: this.partial ? 'partial' : 'whole',
        standardUsage: this.standard,
        requests: this.requests,
      },
    });
  }
}
