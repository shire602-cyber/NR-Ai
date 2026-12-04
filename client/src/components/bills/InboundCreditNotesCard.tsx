/**
 * Supplier credit notes received as e-invoices (W4-C residual, S2). They are stored for review;
 * the reviewer records each one as a vendor credit (debit note) through
 * POST /api/companies/:companyId/bills/inbound/:id/vendor-credit. Renders nothing when no
 * credit note is waiting.
 */
import { useState } from "react";
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { formatMessage, useTranslation } from "@/lib/i18n";

import { pendingSupplierCreditNotes, type InboundDocument } from "@/lib/bill-filters";

interface SupplierBill {
  id: string;
  bill_number: string;
  total_amount: string | number;
  currency?: string | null;
}

/** T-481: an AE note needs the reverse-charge bill it corrects; the reviewer picks it here. */
function BillPicker({
  companyId,
  supplierName,
  pending,
  onConfirm,
  onCancel,
}: {
  companyId: string | undefined;
  supplierName: string | null;
  pending: boolean;
  onConfirm: (billId: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [billId, setBillId] = useState("");
  const bills = useQuery<SupplierBill[]>({
    queryKey: ["/api/companies", companyId, "bills", "supplier", supplierName],
    queryFn: () =>
      apiRequest(
        "GET",
        `/api/companies/${companyId}/bills?vendor=${encodeURIComponent(supplierName ?? "")}`
      ),
    enabled: !!companyId && !!supplierName,
  });
  const options = bills.data ?? [];
  return (
    <div className="w-full space-y-2" data-testid="inbound-credit-bill-picker">
      <p className="text-sm font-medium">{t["purchases.linkBillTitle"]}</p>
      {!bills.isLoading && options.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t["purchases.linkBillNone"]}</p>
      ) : (
        <label className="block text-sm">
          <span className="sr-only">{t["purchases.linkBillSelect"]}</span>
          <select
            className="h-9 w-full rounded-md border bg-background px-2 text-sm"
            value={billId}
            onChange={(e) => setBillId(e.target.value)}
            data-testid="inbound-credit-bill-select"
          >
            <option value="">{t["purchases.linkBillPlaceholder"]}</option>
            {options.map((b) => (
              <option key={b.id} value={b.id}>
                {b.bill_number} · {b.total_amount} {b.currency ?? ""}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="flex gap-2">
        <Button
          size="sm"
          disabled={!billId || pending}
          onClick={() => onConfirm(billId)}
          data-testid="inbound-credit-bill-confirm"
        >
          {t["purchases.linkBillConfirm"]}
        </Button>
        <Button size="sm" variant="outline" onClick={onCancel}>
          {t["purchases.linkBillCancel"]}
        </Button>
      </div>
    </div>
  );
}

export function InboundCreditNotesCard({ companyId }: { companyId: string | undefined }) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const key = ["/api/companies", companyId, "einvoicing", "inbound"];
  const inbox = useInfiniteQuery<{ items: InboundDocument[]; nextCursor: string | null }>({
    queryKey: [...key, "vendor-credits"],
    queryFn: ({ pageParam }) =>
      apiRequest(
        "GET",
        `/api/companies/${companyId}/einvoicing/inbound?review=vendor-credits${pageParam ? `&cursor=${encodeURIComponent(String(pageParam))}` : ""}`
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    enabled: !!companyId,
    retry: false,
  });
  // The row whose note needs a bill chosen (server answered INBOUND_CREDIT_AE_NEEDS_RC_BILL).
  const [linkFor, setLinkFor] = useState<string | null>(null);
  const record = useMutation({
    mutationFn: (v: { id: string; billId?: string }) =>
      apiRequest(
        "POST",
        `/api/companies/${companyId}/bills/inbound/${v.id}/vendor-credit`,
        v.billId ? { bill_id: v.billId } : {}
      ),
    onSuccess: () => {
      setLinkFor(null);
      queryClient.invalidateQueries({ queryKey: key });
      queryClient.invalidateQueries({ queryKey: ["/api/companies", companyId, "debit-notes"] });
      toast({ title: t["purchases.vendorCreditRecorded"] });
    },
    onError: (err: Error, v) => {
      const code = (err as { body?: { code?: string } | null }).body?.code;
      if (code === "INBOUND_CREDIT_AE_NEEDS_RC_BILL") setLinkFor(v.id);
      toast({
        variant: "destructive",
        title: t["purchases.vendorCreditFailed"],
        description: err.message,
      });
    },
  });
  const pending = pendingSupplierCreditNotes(
    inbox.data?.pages.flatMap((page) => page.items ?? []) ?? []
  );
  if (pending.length === 0) return null;
  return (
    <Card data-testid="inbound-credit-notes">
      <CardHeader>
        <CardTitle>{t["purchases.inboundCreditNotes"]}</CardTitle>
        <CardDescription>{t["purchases.inboundCreditNotesHint"]}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        {pending.map((d) => (
          <div
            key={d.id}
            className="flex flex-wrap items-center justify-between gap-3 border rounded-md p-3"
          >
            <span className="text-sm">
              {formatMessage(t["purchases.inboundCreditNoteRow"], {
                supplier: d.supplierName ?? "—",
                number: d.documentNumber,
              })}
            </span>
            <Button
              size="sm"
              disabled={record.isPending}
              onClick={() => record.mutate({ id: d.id })}
              data-testid={`record-vendor-credit-${d.id}`}
            >
              {t["purchases.recordVendorCredit"]}
            </Button>
            {linkFor === d.id && (
              <BillPicker
                companyId={companyId}
                supplierName={d.supplierName}
                pending={record.isPending}
                onConfirm={(billId) => record.mutate({ id: d.id, billId })}
                onCancel={() => setLinkFor(null)}
              />
            )}
          </div>
        ))}
        {inbox.hasNextPage && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={inbox.isFetchingNextPage || record.isPending}
            onClick={() => void inbox.fetchNextPage()}
          >
            {t["purchases.loadMoreInboundCreditNotes"]}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
