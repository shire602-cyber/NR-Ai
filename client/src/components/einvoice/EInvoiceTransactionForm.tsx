/**
 * T-202d: the free-trade-zone and disclosed-agent flags of one e-invoice, saved through
 * PUT /api/invoices/:id/einvoice/transaction. A switch turns each flag on and its identifier
 * (beneficiary ID, principal TRN) is only sent with its flag. The customer's free-zone setting
 * is a hint, never a default: the flag stays off until the user turns it on.
 */
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";
import { ApiError, apiRequest } from "@/lib/queryClient";
import { useTranslation } from "@/lib/i18n";
import { issueTextKey, type EInvoiceStatusView } from "./einvoice-meta";

const TRANSACTION_ISSUE_CODES = [
  "EINVOICE_BENEFICIARY_REQUIRED",
  "EINVOICE_PRINCIPAL_REQUIRED",
  "EINVOICE_PRINCIPAL_INVALID",
  "EINVOICE_PRINCIPAL_SAME_AS_SELLER",
];

interface TransactionBody {
  freeTradeZone?: true;
  beneficiaryId?: string;
  disclosedAgent?: true;
  principalId?: string;
}

export function EInvoiceTransactionForm({
  invoiceId,
  companyId,
  view,
  onSaved,
}: {
  invoiceId: string;
  companyId: string;
  view: EInvoiceStatusView;
  onSaved: () => void;
}) {
  const { t } = useTranslation(["einvoicing"]);
  const permission = useCompanyPermission();
  const saved = view.transaction ?? null;
  const [freeTradeZone, setFreeTradeZone] = useState(saved?.freeTradeZone === true);
  const [beneficiaryId, setBeneficiaryId] = useState(saved?.beneficiaryId ?? "");
  const [disclosedAgent, setDisclosedAgent] = useState(saved?.disclosedAgent === true);
  const [principalId, setPrincipalId] = useState(saved?.principalId ?? "");

  const editable = view.transactionEditable === true;
  const writeGate = permission.gate("documents.write");
  const locked = !editable || "disabled" in writeGate;

  const { data: contacts = [] } = useQuery<{ id: string; freeZone?: boolean | null }[]>({
    queryKey: ["/api/companies", companyId, "customer-contacts"],
    enabled: !!view.contactId,
  });
  const contactIsFreeZone =
    !!view.contactId && contacts.some((c) => c.id === view.contactId && c.freeZone === true);

  const save = useMutation({
    mutationFn: (body: TransactionBody) =>
      apiRequest("PUT", `/api/invoices/${invoiceId}/einvoice/transaction`, body, undefined, {
        queueWhenOffline: false,
      }),
    onSuccess: onSaved,
  });

  const issues = view.issues.filter((i) => i.code && TRANSACTION_ISSUE_CODES.includes(i.code));

  // Nothing to show once the document is past generated and no flag was ever set.
  if (!editable && !saved) return null;

  const submit = () => {
    if (locked || save.isPending) return;
    const body: TransactionBody = {};
    if (freeTradeZone) {
      body.freeTradeZone = true;
      if (beneficiaryId.trim()) body.beneficiaryId = beneficiaryId.trim();
    }
    if (disclosedAgent) {
      body.disclosedAgent = true;
      if (principalId.trim()) body.principalId = principalId.trim();
    }
    save.mutate(body);
  };

  const status = save.error instanceof ApiError ? save.error.status : null;

  return (
    <form
      className="space-y-3 rounded-lg border border-border p-4"
      data-testid="einvoice-transaction-form"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <p className="text-small font-medium">{t["einvoicing.transactionTitle"]}</p>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <label className="flex items-center gap-2 text-small">
            <Switch
              data-testid="einvoice-ftz-switch"
              touchTarget
              checked={freeTradeZone}
              disabled={locked}
              onCheckedChange={setFreeTradeZone}
            />
            {t["einvoicing.transactionFreeTradeZone"]}
          </label>
          {contactIsFreeZone && !freeTradeZone && (
            <p className="text-small text-muted-foreground" data-testid="einvoice-ftz-hint">
              {t["einvoicing.transactionFreeZoneHint"]}
            </p>
          )}
          {freeTradeZone && (
            <label className="grid gap-1 text-small">
              {t["einvoicing.transactionBeneficiaryId"]}
              <Input
                data-testid="einvoice-beneficiary-input"
                dir="ltr"
                value={beneficiaryId}
                maxLength={64}
                disabled={locked}
                onChange={(event) => setBeneficiaryId(event.target.value)}
              />
            </label>
          )}
        </div>
        <div className="space-y-2">
          <label className="flex items-center gap-2 text-small">
            <Switch
              data-testid="einvoice-agent-switch"
              touchTarget
              checked={disclosedAgent}
              disabled={locked}
              onCheckedChange={setDisclosedAgent}
            />
            {t["einvoicing.transactionDisclosedAgent"]}
          </label>
          {disclosedAgent && (
            <label className="grid gap-1 text-small">
              {t["einvoicing.transactionPrincipalId"]}
              <Input
                data-testid="einvoice-principal-input"
                dir="ltr"
                inputMode="numeric"
                value={principalId}
                maxLength={32}
                disabled={locked}
                onChange={(event) => setPrincipalId(event.target.value)}
              />
              <span className="text-muted-foreground">
                {t["einvoicing.transactionPrincipalHint"]}
              </span>
            </label>
          )}
        </div>
      </div>
      {issues.map((issue) => {
        const key = issueTextKey(issue.code);
        return (
          <p
            key={issue.code}
            role="alert"
            className="text-small text-danger"
            data-testid="einvoice-transaction-issue"
          >
            {key ? t[key] : issue.message}
          </p>
        );
      })}
      {!editable && (
        <p className="text-small text-muted-foreground">{t["einvoicing.transactionLocked"]}</p>
      )}
      {editable && (
        <Button type="submit" size="sm" disabled={locked || save.isPending} {...writeGate}>
          {t["einvoicing.transactionSave"]}
        </Button>
      )}
      {save.isError && (
        <p role="alert" className="text-small text-danger" data-testid="einvoice-transaction-error">
          {status === 409
            ? t["einvoicing.transactionChangeUnavailable"]
            : t["einvoicing.transactionSaveFailed"]}
        </p>
      )}
    </form>
  );
}
