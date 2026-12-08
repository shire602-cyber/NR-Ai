import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, refreshAfterWrite } from "@/lib/queryClient";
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
export function PaymentsNeedingReviewList({
  data,
  onResolve,
  resolvingId,
}: {
  data: PaymentsNeedingReviewData;
  onResolve?: (eventId: string) => void;
  resolvingId?: string | null;
}) {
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
            <span>
              <span className="text-muted-foreground">
                {t["invoices.paymentsNeedingReview.amount"]}{" "}
              </span>
              <Money amount={p.amount} currency={p.currency} />
            </span>
            <span className="text-muted-foreground">
              {t["invoices.paymentsNeedingReview.provider"]} {p.provider}
            </span>
            <span className="text-muted-foreground">
              {t["invoices.paymentsNeedingReview.reference"]} <bdi dir="ltr">{p.reference}</bdi>
            </span>
            <span className="text-muted-foreground">{formatDate(p.receivedAt, locale)}</span>
            {onResolve && (
              <Button
                size="sm"
                variant="outline"
                disabled={resolvingId === p.eventId}
                onClick={() => onResolve(p.eventId)}
                data-testid={`button-resolve-payment-${p.eventId}`}
              >
                <T k="invoices.paymentsNeedingReview.markReviewed" />
              </Button>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function PaymentsNeedingReviewCard({ companyId }: { companyId: string }) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { data } = useQuery<PaymentsNeedingReviewData>({
    queryKey: ["/api/companies", companyId, "payment-links", "needs-review"],
    enabled: !!companyId,
    retry: false,
  });
  const resolve = useMutation({
    mutationFn: (eventId: string) =>
      apiRequest(
        "POST",
        `/api/companies/${companyId}/payment-links/needs-review/${encodeURIComponent(eventId)}/resolve`,
        {}
      ),
    onSuccess: () => {
      refreshAfterWrite(["/api/companies", companyId, "payment-links", "needs-review"]);
      toast({ title: t["invoices.paymentsNeedingReview.reviewed"] });
    },
    onError: () =>
      toast({
        title: t["invoices.paymentsNeedingReview.reviewFailed"],
        variant: "destructive",
      }),
  });
  return data ? (
    <PaymentsNeedingReviewList
      data={data}
      onResolve={(id) => resolve.mutate(id)}
      resolvingId={resolve.isPending ? resolve.variables : null}
    />
  ) : null;
}
