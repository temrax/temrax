import document from '../price-catalog.json' with { type: 'json' };
import schema from '../price-catalog-v1.schema.json' with { type: 'json' };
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

// The catalog shipped with this package, checked when the module loads.
export const bundledCatalog: PriceCatalog = checkCatalog(document);

// The JSON Schema of catalog version 1, for readers outside this package.
export const catalogSchema: unknown = schema;
