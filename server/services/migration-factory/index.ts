/**
 * B3 migration factory (slice 1). Public surface: the lifecycle (service.ts), posting, tie-out,
 * reversal and sign-off (posting.ts), and `migrationCapacityActuals(range)` for the operations
 * dashboard. See docs/migration-factory.md.
 */
export * from "./service";
export {
  completeBatch,
  computeTieOut,
  migrationCapacityActuals,
  postBatch,
  recoverBatch,
  recoverStaleBatches,
  reverseBatch,
  type TieOutCheck,
  type TieOutResult,
} from "./posting";
export { compareControls, computeTotals } from "./controls";
export {
  importKeyOf,
  normaliseRows,
  parseCsvTable,
  parseIsoDate,
  parseMoneyFils,
  resolveMapping,
} from "./csv";
