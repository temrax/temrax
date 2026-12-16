import document from '../price-catalog.json' with { type: 'json' };
import originalSchema from '../price-catalog-v1.schema.json' with { type: 'json' };
import schema from '../price-catalog-v2.schema.json' with { type: 'json' };
import { checkCatalog, type PriceCatalog } from './catalog.ts';

export {
  CatalogRefusal,
  checkCatalog,
  modelProvider,
  parseCatalog,
  priceEntry,
} from './catalog.ts';
export type * from './catalog.ts';
export { attemptCost, costEstimate, estimateRates, turnCost } from './cost.ts';
export type * from './cost.ts';
export { readGoogleUsage } from './google-usage.ts';
export type * from './google-usage.ts';
export { formatUsd, sumValuations, toNano, valueAttempt, valueResponse } from './valuation.ts';
export type * from './valuation.ts';

// The catalog shipped with this package, checked when the module loads.
export const bundledCatalog: PriceCatalog = checkCatalog(document);

// The JSON Schema of catalog version 2, for readers outside this package.
export const catalogSchema: unknown = schema;
// Keep both published JSON entry points in the compiler's package output.
export const catalogSchemaV1: unknown = originalSchema;
