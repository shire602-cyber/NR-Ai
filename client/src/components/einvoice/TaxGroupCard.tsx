/**
 * #478: Settings › Company "VAT tax group" card. Records effective-dated evidence that this
 * company, and the contacts it sells to, belong to the same registered VAT tax group. Within the
 * Ministerial Decision 197/2026 window such a supply carries no mandatory e-invoice report;
 * voluntary e-invoicing stays available. Server: /api/companies/:id/einvoicing/tax-group.
 */
import { uaeToday } from "@shared/uae-date";
import { useState } from "react";
import { DatePicker } from "@/components/ui/date-picker";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { SectionCard } from "@/components/ui/section-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FormGrid } from "@/components/ui/form-layout";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { formatMessage, useTranslation } from "@/lib/i18n";
import { useToast } from "@/hooks/use-toast";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";

interface Membership {
  id: string;
  contactId: string | null;
  groupTrn: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  evidenceRef: string;
}
interface TaxGroupView {
  exclusionFrom: string;
  exclusionTo: string;
  memberships: Membership[];
}

const SELF = "__company__";

export function TaxGroupCard({ companyId }: { companyId: string }) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { gate } = useCompanyPermission();
  const key = ["/api/companies", companyId, "einvoicing", "tax-group"] as const;
  const view = useQuery<TaxGroupView>({
    queryKey: key,
    queryFn: () => apiRequest("GET", `/api/companies/${companyId}/einvoicing/tax-group`),
  });
  const { data: contacts = [] } = useQuery<{ id: string; name: string }[]>({
    queryKey: ["/api/companies", companyId, "customer-contacts"],
  });
  const [party, setParty] = useState(SELF);
  const [groupTrn, setGroupTrn] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [evidence, setEvidence] = useState("");

  const done = (title: string) => {
    void queryClient.invalidateQueries({ queryKey: key });
    toast({ title });
  };
  const failed = (err: Error) =>
    toast({
      variant: "destructive",
      title: t["einvoicing.taxGroup.failed"],
      description: err.message,
    });

  const add = useMutation({
    mutationFn: () =>
      apiRequest("POST", `/api/companies/${companyId}/einvoicing/tax-group`, {
        contactId: party === SELF ? null : party,
        groupTrn,
        effectiveFrom: from,
        effectiveTo: to || null,
        evidenceRef: evidence,
      }),
    onSuccess: () => {
      setGroupTrn("");
      setFrom("");
      setTo("");
      setEvidence("");
      done(t["einvoicing.taxGroup.saved"]);
    },
    onError: failed,
  });
  const end = useMutation({
    mutationFn: (m: Membership) =>
      apiRequest("POST", `/api/companies/${companyId}/einvoicing/tax-group/${m.id}/end`, {
        // Today in Asia/Dubai, not the UTC day.
        effectiveTo: uaeToday() < m.effectiveFrom ? m.effectiveFrom : uaeToday(),
      }),
    onSuccess: () => done(t["einvoicing.taxGroup.ended"]),
    onError: failed,
  });

  const nameOf = (m: Membership) =>
    m.contactId
      ? (contacts.find((c) => c.id === m.contactId)?.name ?? m.contactId)
      : t["einvoicing.taxGroup.thisCompany"];
  const canSave = !!groupTrn && !!from && !!evidence.trim() && !add.isPending;

  return (
    <SectionCard
      testId="tax-group-card"
      title={t["einvoicing.taxGroup.cardTitle"]}
      description={formatMessage(t["einvoicing.taxGroup.cardDescription"], {
        from: view.data?.exclusionFrom ?? "2027-01-01",
        to: view.data?.exclusionTo ?? "2028-12-31",
      })}
    >
      <ul className="mb-4 space-y-2" data-testid="tax-group-list">
        {view.data?.memberships?.length ? (
          view.data.memberships.map((m) => (
            <li
              key={m.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-2 text-sm"
            >
              <span dir="auto">
                {nameOf(m)} · <bdi>{m.groupTrn}</bdi> · <bdi>{m.effectiveFrom}</bdi>
                {" → "}
                <bdi>{m.effectiveTo ?? t["einvoicing.taxGroup.open"]}</bdi> ·{" "}
                <bdi>{m.evidenceRef}</bdi>
              </span>
              {!m.effectiveTo && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={end.isPending}
                  onClick={() => end.mutate(m)}
                  {...gate("settings.company")}
                >
                  {t["einvoicing.taxGroup.end"]}
                </Button>
              )}
            </li>
          ))
        ) : (
          <li className="text-sm text-muted-foreground">{t["einvoicing.taxGroup.none"]}</li>
        )}
      </ul>
      <form
        noValidate
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSave) add.mutate();
        }}
      >
        <FormGrid>
          <Field id="tax-group-party" label={t["einvoicing.taxGroup.party"]}>
            <Select value={party} onValueChange={setParty}>
              <SelectTrigger id="tax-group-party">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={SELF}>{t["einvoicing.taxGroup.thisCompany"]}</SelectItem>
                {contacts.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field
            id="tax-group-trn"
            label={t["einvoicing.taxGroup.groupTrn"]}
            help={t["einvoicing.taxGroup.groupTrnHelp"]}
          >
            <Input
              dir="ltr"
              inputMode="numeric"
              value={groupTrn}
              onChange={(e) => setGroupTrn(e.target.value)}
              data-testid="tax-group-trn"
            />
          </Field>
          <Field id="tax-group-from" label={t["einvoicing.taxGroup.from"]}>
            <DatePicker
              id="tax-group-from"
              value={from}
              onChange={setFrom}
              data-testid="tax-group-from"
            />
          </Field>
          <Field id="tax-group-to" label={t["einvoicing.taxGroup.to"]}>
            <DatePicker id="tax-group-to" value={to} onChange={setTo} data-testid="tax-group-to" />
          </Field>
          <Field
            id="tax-group-evidence"
            label={t["einvoicing.taxGroup.evidence"]}
            help={t["einvoicing.taxGroup.evidenceHelp"]}
          >
            <Input dir="auto" value={evidence} onChange={(e) => setEvidence(e.target.value)} />
          </Field>
        </FormGrid>
        <div className="flex justify-end">
          <Button
            type="submit"
            disabled={!canSave}
            data-testid="button-add-tax-group"
            {...gate("settings.company")}
          >
            <Plus className="h-4 w-4" aria-hidden />
            {t["einvoicing.taxGroup.add"]}
          </Button>
        </div>
      </form>
    </SectionCard>
  );
}
