import { Link } from "wouter";
import { ArrowRight, FileCheck2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatMessage, useTranslation } from "@/lib/i18n";
import { useEInvoiceReadiness } from "@/components/einvoice/use-einvoice";

export function EInvoiceAttentionChip({ companyId }: { companyId: string | null | undefined }) {
  const { t } = useTranslation();
  const query = useEInvoiceReadiness(companyId);
  if (!companyId) return null;
  if (query.isError) {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center gap-3"
        data-testid="needs-you-einvoice-readiness-error"
      >
        <span className="text-small text-muted-foreground">
          {t["launchProof.readinessChipError"]}
        </span>
        <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>
          {t["launchProof.readinessChipRetry"]}
        </Button>
      </div>
    );
  }
  const data = query.data && query.data.mandate ? query.data : undefined;
  if (!data) return null;
  // Show only when the e-invoicing mandate applies and setup is incomplete.
  if (data.mandate.scope === "none" || data.total <= 0 || data.done >= data.total) {
    return null;
  }
  const toneDot = data.mandate.mandatory ? "bg-destructive" : "bg-warning";
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Link
        href="/settings/einvoicing"
        className="card-interactive group inline-flex min-h-11 max-w-full items-center gap-2.5 rounded-full border border-border bg-card py-2 pe-4 ps-3.5 text-small font-medium text-foreground shadow-card-soft transition-[border-color,box-shadow,transform] duration-base ease-out hover:border-border-strong hover:shadow-card-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-10 sm:min-h-10 sm:py-0"
        data-testid="needs-you-einvoice-readiness"
      >
        <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${toneDot}`} />
        <FileCheck2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0">
          {formatMessage(t["launchProof.readinessNeedsAttentionChip"], {
            done: String(data.done),
            total: String(data.total),
          })}
        </span>
        <ArrowRight
          className="nudge-on-hover h-3.5 w-3.5 shrink-0 text-muted-foreground opacity-60 group-hover:opacity-100 rtl:[scale:-1_1]"
          aria-hidden
        />
      </Link>
    </div>
  );
}
