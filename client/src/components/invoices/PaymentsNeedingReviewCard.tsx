import { useInfiniteQuery, useMutation } from "@tanstack/react-query";
import { Link } from "wouter";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, refreshAfterWrite } from "@/lib/queryClient";
import { Money } from "@/components/ui/money";
import { T } from "@/components/layout/T";
import { formatMessage, useTranslation } from "@/lib/i18n";
import { formatDate } from "@/lib/format";

/** T-782: one gateway payment event held for review (GET .../payment-links/needs-review). */
export interface PaymentNeedingReview {
  eventId: string;
  provider: string;
  reference: string;
  invoiceId: string;
  invoiceNumber: string;
  amount: number;
  /** "gateway": captured amount reported by the gateway; "link": the payment link amount (older rows). */
  amountSource?: "gateway" | "link";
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
  onLoadMore,
  loadingMore,
}: {
  data: PaymentsNeedingReviewData;
  onResolve?: (item: PaymentNeedingReview) => void;
  resolvingId?: string | null;
  onLoadMore?: () => void;
  loadingMore?: boolean;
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
            key={`${p.provider}:${p.eventId}`}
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
                {p.amountSource === "link"
                  ? t["invoices.paymentsNeedingReview.amountLink"]
                  : t["invoices.paymentsNeedingReview.amount"]}{" "}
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
                disabled={resolvingId === `${p.provider}:${p.eventId}`}
                onClick={() => onResolve(p)}
                data-testid={`button-resolve-payment-${p.eventId}`}
              >
                <T k="invoices.paymentsNeedingReview.markReviewed" />
              </Button>
            )}
          </li>
        ))}
      </ul>
      {data.items.length < data.total && (
        <div className="mt-3 flex items-center justify-between gap-2 text-sm">
          <span
            className="text-muted-foreground"
            data-testid="text-payments-needing-review-showing"
          >
            {formatMessage(t["invoices.paymentsNeedingReview.showing"], {
              shown: data.items.length,
              total: data.total,
            })}
          </span>
          {onLoadMore && (
            <Button
              size="sm"
              variant="outline"
              disabled={loadingMore}
              onClick={onLoadMore}
              data-testid="button-payments-needing-review-load-more"
            >
              <T k="invoices.paymentsNeedingReview.loadMore" />
            </Button>
          )}
        </div>
      )}
    </Card>
  );
}

export function PaymentsNeedingReviewCard({ companyId }: { companyId: string }) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const key = ["/api/companies", companyId, "payment-links", "needs-review"];
  const PAGE = 50;
  const query = useInfiniteQuery<PaymentsNeedingReviewData>({
    queryKey: key,
    queryFn: ({ pageParam }) =>
      apiRequest(
        "GET",
        `/api/companies/${companyId}/payment-links/needs-review?limit=${PAGE}&offset=${pageParam}`
      ),
    initialPageParam: 0,
    getNextPageParam: (last, all) => {
      const loaded = all.reduce((n, pg) => n + (pg?.items?.length ?? 0), 0);
      return loaded < (last?.total ?? 0) && (last?.items?.length ?? 0) > 0 ? loaded : undefined;
    },
    enabled: !!companyId,
    retry: false,
  });
  // Other screens' test harnesses and older servers may answer with something
  // that is not a page; show nothing rather than throw.
  const pages = (query.data?.pages ?? []).filter((pg) => Array.isArray(pg?.items));
  const data: PaymentsNeedingReviewData | null =
    pages.length > 0
      ? {
          total: pages[pages.length - 1].total ?? 0,
          items: pages.flatMap((pg) => pg.items),
        }
      : null;
  const resolve = useMutation({
    mutationFn: (p: PaymentNeedingReview) =>
      apiRequest(
        "POST",
        `/api/companies/${companyId}/payment-links/needs-review/${encodeURIComponent(p.eventId)}/resolve`,
        { provider: p.provider }
      ),
    onSuccess: () => {
      refreshAfterWrite(key);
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
      onResolve={(p) => resolve.mutate(p)}
      resolvingId={
        resolve.isPending && resolve.variables
          ? `${resolve.variables.provider}:${resolve.variables.eventId}`
          : null
      }
      onLoadMore={() => void query.fetchNextPage()}
      loadingMore={query.isFetchingNextPage}
    />
  ) : null;
}
