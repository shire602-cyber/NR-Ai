import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusBadge } from "@/components/ui/badge";
import { formatDate } from "@/lib/format";
import { Money } from "@/components/ui/money";
import { FileText, ArrowRight } from "lucide-react";
import { Link } from "wouter";
import { CompliancePanel } from "./DashboardPlanning";
import { EmptyState } from "./EmptyState";
import { T } from "@/components/layout/T";
import type { DashboardModel } from "./useCustomerDashboardModel";

export function DashboardRecent({ m }: { m: DashboardModel }) {
  const { t, locale, recentInvoices, invoicesLoading } = m;
  return (
    <>
      {/* ── Recent activity ─────────────────────────────────────────────── */}
      {/* Filing pulse beside recent sales: one row of two. */}
      <section aria-label={t["dashboard.recentTitle"]}>
        <div className="grid grid-cols-1 gap-stack lg:grid-cols-2">
          <CompliancePanel m={m} />
          <Card className="flex flex-col">
            <CardHeader className="flex-row items-center justify-between gap-3 space-y-0 pb-3">
              <CardTitle>{t["dashboard.recentSalesTitle"]}</CardTitle>
              <Button
                asChild
                variant="ghost"
                size="sm"
                className="-me-2 text-accent hover:text-accent"
              >
                <Link href="/invoices">
                  <T k="pageLabels.viewAll2" />
                  <ArrowRight className="rtl:rotate-180" aria-hidden />
                </Link>
              </Button>
            </CardHeader>
            <CardContent className="pt-0">
              {invoicesLoading ? (
                <div className="space-y-2">
                  {[1, 2, 3].map((i) => (
                    <Skeleton key={i} className="h-14 w-full" />
                  ))}
                </div>
              ) : recentInvoices && recentInvoices.length > 0 ? (
                <ul className="divide-y divide-border">
                  {recentInvoices.slice(0, 4).map((invoice: any) => (
                    <li key={invoice.id} data-testid={`invoice-${invoice.id}`}>
                      <Link
                        href={`/invoices/${invoice.id}`}
                        className="group flex items-center justify-between gap-4 py-3.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <div className="min-w-0">
                            <div
                              dir="auto"
                              translate="no"
                              className="truncate text-sm font-medium text-foreground group-hover:underline"
                            >
                              {invoice.customerName}
                            </div>
                            <div className="truncate text-caption text-muted-foreground">
                              {/* Credit notes share this list, so every row names its type. */}
                              {invoice.invoiceType === "credit_note"
                                ? `${t["dashboard.docTypeCreditNote"]} · `
                                : `${t["dashboard.docTypeInvoice"]} · `}
                              <span dir="ltr" className="[unicode-bidi:isolate]">
                                {invoice.number}
                              </span>
                              {invoice.date ? ` · ${formatDate(invoice.date, locale)}` : null}
                            </div>
                          </div>
                        </div>
                        <div className="flex flex-shrink-0 flex-col items-end">
                          <Money
                            amount={Number(invoice.total)}
                            currency={invoice.currency}
                            className="text-sm font-semibold text-foreground"
                          />
                          <StatusBadge status={invoice.status} className="mt-0.5" />
                        </div>
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : (
                <EmptyState
                  icon={FileText}
                  title={t["dashboard.emptyInvoicesTitle"]}
                  body={t["dashboard.emptyInvoicesBody"]}
                  actionLabel={t["dashboard.emptyInvoicesAction"]}
                  actionHref="/invoices"
                />
              )}
            </CardContent>
          </Card>
        </div>
      </section>
    </>
  );
}
