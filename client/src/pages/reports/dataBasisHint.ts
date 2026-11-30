import type { ReportDataBasis } from "@/lib/reportCatalog";

/** Hint catalogue key for a non-ledger basis; shared by DataBasisBadge and ReportBasisCaption. */
export function dataBasisHintKey(
  basis: ReportDataBasis | undefined
): "reportCenter.indicatorDocumentsHint" | "reportCenter.indicatorSnapshotHint" | null {
  if (!basis || basis === "ledger") return null;
  return basis === "documents"
    ? "reportCenter.indicatorDocumentsHint"
    : "reportCenter.indicatorSnapshotHint";
}
