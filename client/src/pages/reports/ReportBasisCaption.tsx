/**
 * Short "what are these figures based on" caption for catalog reports whose basis is not the
 * posted ledger (documents or snapshot/proxy). The basis comes from reportCatalog.ts
 * (`reportCatalogDataBasis`); ledger-basis reports and ids not in the catalog render nothing.
 * The wording is the shared plain-language basis hint (also the DataBasisBadge tooltip), behind a prefix.
 */
import { T } from "@/components/layout/T";
import { reportCatalog } from "@/lib/reportCatalog";
import { dataBasisHintKey } from "./dataBasisHint";

export function ReportBasisCaption({ reportId }: { reportId: string }) {
  const report = reportCatalog.find((r) => r.id === reportId);
  const key = dataBasisHintKey(report?.dataBasis);
  if (!key) return null;
  return (
    <p
      className="px-6 pt-4 text-xs text-muted-foreground"
      data-testid="report-basis-caption"
      data-report-id={reportId}
    >
      <T k="reportCenter.basisCaptionPrefix" /> <T k={key} />
    </p>
  );
}
