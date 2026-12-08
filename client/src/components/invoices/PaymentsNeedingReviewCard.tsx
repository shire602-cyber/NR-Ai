import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { Card } from "@/components/ui/card";
import { Money } from "@/components/ui/money";
import { T } from "@/components/layout/T";
import { useTranslation } from "@/lib/i18n";
import { formatDate } from "@/lib/format";

/** T-782: one gateway payment event held for review (GET .../payment-links/needs-review). */
export interface PaymentNeedingReview {
  eventId: string;
  provider: string;
  reference: string;
  invoiceId: string;
  invoiceNumber: string;
  amount: number;
  currency: string;
  receivedAt: string;
}

export interface PaymentsNeedingReviewData {
  total: number;
  items: PaymentNeedingReview[];
}

/** Presentational list: nothing renders when there is nothing to review. */
export function PaymentsNeedingReviewList({ data }: { data: PaymentsNeedingReviewData }) {
  const { t, locale } = useTranslation();
  if (data.total <= 0) return null;
  return (
    <Card className="border-warning/40 p-4" data-testid="card-payments-needing-review">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold">
          <T k="invoices.paymentsNeedingReview.title" />
        </h2>
        <span className="text-sm font-medium" data-testid="count-payments-needing-review">
          {data.total}
        </span>
      </div>
      <p className="mt-1 text-sm text-muted-foreground">
        <T k="invoices.paymentsNeedingReview.hint" />
      </p>
      <ul className="mt-3 divide-y text-sm">
        {data.items.map((p) => (
          <li
            key={p.eventId}
            className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2"
            data-testid={`row-payment-needing-review-${p.eventId}`}
          >
            <Link
              href={`/invoices/${p.invoiceId}`}
              className="font-medium text-accent hover:underline"
            >
              <bdi dir="ltr">{p.invoiceNumber}</bdi>
            </Link>
            <Money amount={p.amount} currency={p.currency} />
            <span className="text-muted-foreground">
              {t["invoices.paymentsNeedingReview.provider"]} {p.provider}
            </span>
            <bdi dir="ltr" className="text-muted-foreground">
              {p.reference}
            </bdi>
            <span className="text-muted-foreground">{formatDate(p.receivedAt, locale)}</span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function PaymentsNeedingReviewCard({ companyId }: { companyId: string }) {
  const { data } = useQuery<PaymentsNeedingReviewData>({
    queryKey: ["/api/companies", companyId, "payment-links", "needs-review"],
    enabled: !!companyId,
    retry: false,
  });
  return data ? <PaymentsNeedingReviewList data={data} /> : null;
}
