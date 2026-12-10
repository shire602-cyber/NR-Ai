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
import { SERVER_ERROR_NAMESPACES } from "@/lib/validation-messages";

import { pendingSupplierCreditNotes, type InboundDocument } from "@/lib/bill-filters";

interface SupplierBill {
  id: string;
  bill_number: string;
  bill_date?: string | null;
  vendor_name?: string | null;
  vendor_trn?: string | null;
  status?: string | null;
  total_amount: string | number;
  currency?: string | null;
}

/** Bills already posted (a debit note can only correct a posted bill). */
const POSTED_BILL_STATUSES = ["approved", "overdue", "partial", "paid"];
const NO_BILL = "__none__";
/** The server refusals after which the reviewer picks the bill (or records the note without one). */
const PICKER_CODES = [
  "INBOUND_CREDIT_AE_NEEDS_RC_BILL",
  "INBOUND_CREDIT_NON_RC_AGAINST_RC_BILL",
  "INBOUND_CREDIT_STANDARD_AGAINST_IMPORT_BILL",
];

/**
 * Posted bills only. With a supplier TRN the server already matched the resolved TRN (the bill's
 * own, else its vendor's); without one the exact name is the fallback.
 */
function supplierBills(
  bills: readonly SupplierBill[],
  supplier: { name: string | null; trn: string | null }
): SupplierBill[] {
  const name = (supplier.name ?? "").trim().toLowerCase();
  return bills.filter(
    (b) =>
      POSTED_BILL_STATUSES.includes(String(b.status)) &&
      (supplier.trn || (b.vendor_name ?? "").trim().toLowerCase() === name)
  );
}

/**
 * T-481: a note that needs a different bill (or none) is finished here. The reviewer picks the
 * bill the note corrects, or, where a stand-alone note is valid, records it without one.
 */
function BillPicker({
  companyId,
  supplierName,
  supplierTrn,
  allowNone,
  pending,
  onConfirm,
  onCancel,
}: {
  companyId: string | undefined;
  supplierName: string | null;
  supplierTrn: string | null | undefined;
  allowNone: boolean;
  pending: boolean;
  onConfirm: (billId: string | null) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [choice, setChoice] = useState("");
  const trn = supplierTrn?.trim() || null;
  const bills = useQuery<SupplierBill[]>({
    queryKey: ["/api/companies", companyId, "bills", "supplier", trn ?? supplierName],
    queryFn: () =>
      apiRequest(
        "GET",
        trn
          ? `/api/companies/${companyId}/bills?vendor_trn=${encodeURIComponent(trn)}`
          : `/api/companies/${companyId}/bills?vendor=${encodeURIComponent(supplierName ?? "")}`
      ),
    enabled: !!companyId && !!(trn || supplierName),
  });
  const options = supplierBills(bills.data ?? [], { name: supplierName, trn });
  return (
    <div className="w-full space-y-2" data-testid="inbound-credit-bill-picker">
      <p className="text-sm font-medium">{t["purchases.linkBillTitle"]}</p>
      {!bills.isLoading && options.length === 0 && (
        <p className="text-sm text-muted-foreground">{t["purchases.linkBillNone"]}</p>
      )}
      <label className="block text-sm">
        <span className="sr-only">{t["purchases.linkBillSelect"]}</span>
        <select
          className="h-9 w-full rounded-md border bg-background px-2 text-sm"
          value={choice}
          onChange={(e) => setChoice(e.target.value)}
          data-testid="inbound-credit-bill-select"
        >
          <option value="">{t["purchases.linkBillPlaceholder"]}</option>
          {options.map((b) => (
            <option key={b.id} value={b.id}>
              {[
                b.vendor_name,
                b.bill_date ? String(b.bill_date).slice(0, 10) : null,
                b.bill_number,
                `${b.total_amount} ${b.currency ?? ""}`.trim(),
              ]
                .filter(Boolean)
                .join(" · ")}
            </option>
          ))}
          {allowNone && <option value={NO_BILL}>{t["purchases.linkBillStandalone"]}</option>}
        </select>
      </label>
      {choice === NO_BILL && (
        <p className="text-sm text-muted-foreground" data-testid="inbound-credit-standalone-hint">
          {t["purchases.linkBillStandaloneHint"]}
        </p>
      )}
      <div className="flex gap-2">
        <Button
          size="sm"
          disabled={!choice || pending}
          onClick={() => onConfirm(choice === NO_BILL ? null : choice)}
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
  const { t } = useTranslation(SERVER_ERROR_NAMESPACES);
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
  const [linkFor, setLinkFor] = useState<{ id: string; code: string } | null>(null);
  const record = useMutation({
    mutationFn: (v: { id: string; billId?: string | null }) =>
      apiRequest(
        "POST",
        `/api/companies/${companyId}/bills/inbound/${v.id}/vendor-credit`,
        v.billId === undefined ? {} : { bill_id: v.billId }
      ),
    onSuccess: (out: { billNumber?: string | null }) => {
      setLinkFor(null);
      queryClient.invalidateQueries({ queryKey: key });
      queryClient.invalidateQueries({ queryKey: ["/api/companies", companyId, "debit-notes"] });
      toast({
        title: out?.billNumber
          ? formatMessage(t["purchases.vendorCreditRecordedAgainst"], { number: out.billNumber })
          : t["purchases.vendorCreditRecorded"],
      });
    },
    onError: (err: Error, v) => {
      const code = (err as { body?: { code?: string } | null }).body?.code;
      if (code && PICKER_CODES.includes(code)) setLinkFor({ id: v.id, code });
      toast({
        variant: "destructive",
        title: t["purchases.vendorCreditFailed"],
        description:
          code === "CREDIT_PARTY_MISMATCH" ? t["serverErrors.CREDIT_PARTY_MISMATCH"] : err.message,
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
            {linkFor?.id === d.id && (
              <BillPicker
                companyId={companyId}
                supplierName={d.supplierName}
                supplierTrn={d.supplierTrn}
                allowNone={linkFor.code !== "INBOUND_CREDIT_AE_NEEDS_RC_BILL"}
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
