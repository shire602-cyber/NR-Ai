import { Link } from "wouter";
import { AlertCircle, AlertTriangle, CheckCircle2 } from "lucide-react";
import { Disclosure } from "@/components/ui/disclosure";
import { formatMessage, useTranslation } from "@/lib/i18n";
import type { InvoiceCheck } from "@/lib/invoice-checks";

/**
 * WQ1 (7.3b, 15.12): what is missing before the invoice can be finalised. Each item links to
 * the field (focus) or to the screen where it is fixed.
 */
export function InvoiceChecksPanel({
  checks,
  onFocusField,
  checking,
}: {
  checks: InvoiceCheck[];
  onFocusField: (field: string) => void;
  /** The e-invoice validator is running. */
  checking?: boolean;
}) {
  const { t, locale } = useTranslation();
  if (checks.length === 0) {
    return (
      <div
        className="flex items-start gap-3 rounded-xl border border-success/40 bg-success-subtle p-4 text-small text-success-subtle-foreground"
        role="status"
        data-testid="invoice-checks-ok"
      >
        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden />
        <p>{checking ? t["invoices.checks.running"] : t["invoices.checks.allGood"]}</p>
      </div>
    );
  }
  return (
    <ul className="space-y-3" data-testid="invoice-checks-list">
      {checks.map((c) => {
        const text = formatMessage(t[c.messageKey] ?? c.messageKey, c.values ?? {});
        const detail = c.message
          ? (c.detailKey && t[c.detailKey]) ||
            (locale === "ar" ? t["einvoicing.validationFinding"] : c.message)
          : null;
        const detailMoreKey = c.detailKey ? `${c.detailKey}Details` : null;
        const detailMoreValue = detailMoreKey ? t[detailMoreKey] : undefined;
        const detailMore =
          detailMoreValue && detailMoreValue !== detailMoreKey ? detailMoreValue : null;
        const Icon = c.severity === "error" ? AlertCircle : AlertTriangle;
        return (
          <li
            key={c.id}
            className="flex items-start gap-3 rounded-xl border border-border bg-card p-4 text-small shadow-card-soft"
            data-testid={`invoice-check-${c.id}`}
            data-severity={c.severity}
          >
            <span
              className="mt-0.5 inline-flex shrink-0"
              title={c.ruleId ? `${t["einvoicing.validationRule"]}: ${c.ruleId}` : undefined}
              data-testid={`invoice-check-rule-${c.id}`}
            >
              <Icon
                className={c.severity === "error" ? "h-4 w-4 text-danger" : "h-4 w-4 text-warning"}
                aria-hidden
              />
            </span>
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-foreground">{text}</p>
              {detail && <p className="text-caption text-muted-foreground">{detail}</p>}
              {detailMore && (
                <Disclosure
                  title={t["invoices.details"]}
                  triggerClassName="py-1.5 text-caption"
                  contentClassName="py-2 text-caption text-muted-foreground"
                >
                  <p>{detailMore}</p>
                </Disclosure>
              )}
              {c.field ? (
                <button
                  type="button"
                  className="text-caption font-medium text-accent underline-offset-4 hover:underline"
                  onClick={() => onFocusField(c.field!)}
                  data-testid={`button-check-fix-${c.id}`}
                >
                  {t["invoices.checks.goToField"]}
                </button>
              ) : c.href ? (
                <Link
                  href={c.href}
                  className="text-caption font-medium text-accent underline-offset-4 hover:underline"
                >
                  {t["invoices.checks.fixElsewhere"]}
                </Link>
              ) : null}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
