/**
 * Short "what are these figures based on" caption for catalog reports whose basis is not the
 * posted ledger (documents or snapshot/proxy). The basis comes from reportCatalog.ts
 * (`reportCatalogDataBasis`); ledger-basis reports render nothing.
 */
import { T } from "@/components/layout/T";
import { reportCatalogDataBasis, type ReportDataBasis } from "@/lib/reportCatalog";

function basisCaptionKey(
  basis: ReportDataBasis
): "reportCenter.basisCaptionDocuments" | "reportCenter.basisCaptionSnapshot" | null {
  if (basis === "ledger") return null;
  return basis === "documents"
    ? "reportCenter.basisCaptionDocuments"
    : "reportCenter.basisCaptionSnapshot";
}

export function ReportBasisCaption({ reportId }: { reportId: string }) {
  const key = basisCaptionKey(reportCatalogDataBasis(reportId));
  if (!key) return null;
  return (
    <p
      className="px-6 pt-4 text-xs text-muted-foreground"
      data-testid="report-basis-caption"
      data-report-id={reportId}
    >
      <T k={key} />
    </p>
  );
}
