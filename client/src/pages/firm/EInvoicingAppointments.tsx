import { useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { Download, Search, Settings2 } from "lucide-react";
import {
  APPOINTMENT_STAGES,
  appointmentsCsv,
  daysToAppointmentDeadline,
  filterAppointmentRows,
  stageCounts,
  type AppointmentStage,
  type EInvoiceAppointmentRow,
  type EInvoiceAppointmentsResponse,
} from "@shared/firm-einvoice-appointments";
import { PracticeNav } from "@/components/firm/PracticeNav";
import { useActiveCompany } from "@/components/ActiveCompanyProvider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { LoadErrorState } from "@/components/ui/load-error-state";
import { PageHeader } from "@/components/ui/page-header";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { formatDate } from "@/lib/format-date";
import { formatMessage, useTranslation } from "@/lib/i18n";
import { apiRequest, queryClient } from "@/lib/queryClient";

const STAGE_KEYS: Record<AppointmentStage, string> = {
  not_started: "firmOps.einvStageNotStarted",
  identity_missing: "firmOps.einvStageIdentityMissing",
  link_sent: "firmOps.einvStageLinkSent",
  client_confirmed: "firmOps.einvStageClientConfirmed",
  verified: "firmOps.einvStageVerified",
};

const STAGE_TONE: Record<AppointmentStage, string> = {
  not_started: "bg-danger-subtle text-danger-subtle-foreground border-destructive/30",
  identity_missing: "bg-danger-subtle text-danger-subtle-foreground border-destructive/30",
  link_sent: "bg-warning-subtle text-warning-subtle-foreground border-warning/30",
  client_confirmed: "bg-warning-subtle text-warning-subtle-foreground border-warning/30",
  verified: "bg-success-subtle text-success-subtle-foreground border-success/30",
};

const FIELD_KEYS: Record<string, string> = {
  legalName: "firmOps.einvField.legalName",
  tin: "firmOps.einvField.tin",
  sellerId: "firmOps.einvField.sellerId",
  addressStreet: "firmOps.einvField.addressStreet",
  addressCity: "firmOps.einvField.addressCity",
  emirate: "firmOps.einvField.emirate",
};

export default function EInvoicingAppointments() {
  const { t, locale } = useTranslation();
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const { setActiveClientCompany } = useActiveCompany();
  const [stage, setStage] = useState<AppointmentStage | "all">("all");
  const [search, setSearch] = useState("");
  const [direction, setDirection] = useState<"asc" | "desc">("asc");

  const query = useQuery<EInvoiceAppointmentsResponse>({
    queryKey: ["/api/firm/einvoicing/appointments"],
  });
  const allRows = useMemo(() => query.data?.rows ?? [], [query.data]);
  const counts = useMemo(() => stageCounts(allRows), [allRows]);
  const visible = useMemo(
    () => filterAppointmentRows(allRows, { stage, search }, direction),
    [allRows, stage, search, direction]
  );
  const daysLeft = daysToAppointmentDeadline();

  const openSettings = useMutation({
    mutationFn: (companyId: string) => apiRequest("POST", `/api/firm/clients/${companyId}/switch`),
    onSuccess: async (_, companyId) => {
      // Commit the switch (cache reset) before navigating: the shell must see the client first.
      await setActiveClientCompany(companyId);
      queryClient.invalidateQueries({ queryKey: ["/api/companies"] });
      navigate("/settings/einvoicing");
    },
    onError: () => {
      toast({ variant: "destructive", title: t["firmOps.einvSwitchFailed"] });
    },
  });

  const exportCsv = () => {
    const csv = appointmentsCsv(visible, {
      headers: [
        t["firmOps.einvCsvClient"],
        t["firmOps.einvCsvHasTrn"],
        t["firmOps.einvCsvIdentityComplete"],
        t["firmOps.einvCsvIdentityMissing"],
        t["firmOps.einvCsvPartner"],
        t["firmOps.einvCsvStage"],
        t["firmOps.einvCsvLinkState"],
        t["firmOps.einvCsvLinkExpires"],
        t["firmOps.einvCsvConfirmedAt"],
        t["firmOps.einvCsvVerifiedAt"],
        t["firmOps.einvCsvInvoices"],
        t["firmOps.einvCsvBills"],
        t["firmOps.einvCsvDocs"],
      ],
      stage: Object.fromEntries(APPOINTMENT_STAGES.map((s) => [s, t[STAGE_KEYS[s]]])) as Record<
        AppointmentStage,
        string
      >,
      yes: t["firmOps.einvYes"],
      no: t["firmOps.einvNo"],
    });
    // The byte order mark lets Excel read Arabic names as UTF-8.
    const blob = new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `einvoicing-appointments-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
  };

  const deadlineText =
    daysLeft > 0
      ? formatMessage(t["firmOps.einvDaysLeft"], { n: daysLeft })
      : daysLeft === 0
        ? t["firmOps.einvDeadlineToday"]
        : t["firmOps.einvDeadlinePassed"];

  const linkText = (r: EInvoiceAppointmentRow) => {
    const date = r.linkExpiresAt ? formatDate(r.linkExpiresAt, locale) : "";
    if (r.linkState === "active") return formatMessage(t["firmOps.einvLinkActive"], { date });
    if (r.linkState === "expired") return formatMessage(t["firmOps.einvLinkExpired"], { date });
    if (r.linkState === "done") return t["firmOps.einvLinkDone"];
    return t["firmOps.einvLinkNone"];
  };

  return (
    <div className="space-y-6" data-testid="einvoicing-appointments">
      <PageHeader
        eyebrow={t["firm.firmLabel"]}
        title={t["firmOps.einvTitle"]}
        description={t["firmOps.einvDescription"]}
        actions={
          <Button
            variant="outline"
            onClick={exportCsv}
            disabled={visible.length === 0}
            title={t["firmOps.einvExportCsvHint"]}
            data-testid="einv-export-csv"
          >
            <Download className="me-2 h-4 w-4" aria-hidden />
            {t["firmOps.einvExportCsv"]}
          </Button>
        }
      />
      <PracticeNav />

      {query.isError ? (
        <LoadErrorState
          error={query.error}
          onRetry={() => query.refetch()}
          retrying={query.isFetching}
        />
      ) : (
        <>
          <p className="text-body font-medium" data-testid="einv-days-left">
            {deadlineText}
          </p>

          <div className="grid grid-cols-2 gap-4 md:grid-cols-5" data-testid="einv-stage-summary">
            {APPOINTMENT_STAGES.map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setStage(stage === s ? "all" : s)}
                aria-pressed={stage === s}
                className="text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-lg"
                data-testid={`einv-summary-${s}`}
              >
                <Card className={stage === s ? "border-primary" : undefined}>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-small font-medium text-muted-foreground">
                      {t[STAGE_KEYS[s]]}
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <p className="text-h1 font-semibold tabular-nums">
                      {query.isLoading ? "…" : counts[s]}
                    </p>
                  </CardContent>
                </Card>
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="relative min-w-56 flex-1 max-w-sm">
              <Search
                className="absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden
              />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t["firmOps.einvSearchPlaceholder"]}
                aria-label={t["firmOps.einvSearchLabel"]}
                className="ps-9"
                data-testid="einv-search"
              />
            </div>
            <Select value={stage} onValueChange={(v) => setStage(v as AppointmentStage | "all")}>
              <SelectTrigger
                className="w-52"
                aria-label={t["firmOps.einvStageFilterLabel"]}
                data-testid="einv-stage-filter"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t["firmOps.einvStageAll"]}</SelectItem>
                {APPOINTMENT_STAGES.map((s) => (
                  <SelectItem key={s} value={s}>
                    {t[STAGE_KEYS[s]]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {!query.isLoading && visible.length === 0 ? (
            <p className="py-8 text-center text-muted-foreground" data-testid="einv-empty">
              {allRows.length === 0 ? t["firmOps.einvNoClients"] : t["firmOps.einvEmpty"]}
            </p>
          ) : (
            <Card>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t["firmOps.einvColClient"]}</TableHead>
                    <TableHead aria-sort={direction === "asc" ? "ascending" : "descending"}>
                      <button
                        type="button"
                        className="font-medium"
                        onClick={() => setDirection((d) => (d === "asc" ? "desc" : "asc"))}
                        aria-label={t["firmOps.einvSortStage"]}
                        data-testid="einv-sort-stage"
                      >
                        {t["firmOps.einvColStage"]} {direction === "asc" ? "↑" : "↓"}
                      </button>
                    </TableHead>
                    <TableHead>{t["firmOps.einvColPartner"]}</TableHead>
                    <TableHead>{t["firmOps.einvColLink"]}</TableHead>
                    <TableHead>{t["firmOps.einvColConfirmed"]}</TableHead>
                    <TableHead>{t["firmOps.einvColVerified"]}</TableHead>
                    <TableHead>{t["firmOps.einvColActivity"]}</TableHead>
                    <TableHead>
                      <span className="sr-only">{t["firmOps.einvColAction"]}</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visible.map((r) => (
                    <TableRow key={r.companyId} data-testid={`einv-row-${r.companyId}`}>
                      <TableCell className="align-top">
                        <div className="font-medium">{r.name}</div>
                        <div className="text-small text-muted-foreground">
                          {r.hasVatTrn ? t["firmOps.einvTrnOnFile"] : t["firmOps.einvTrnMissing"]}
                          {r.identityComplete
                            ? ` · ${t["firmOps.einvIdentityComplete"]}`
                            : ` · ${formatMessage(t["firmOps.einvIdentityMissingFields"], {
                                fields: r.identityMissing
                                  .map((k) => (FIELD_KEYS[k] ? t[FIELD_KEYS[k]] : k))
                                  .join(", "),
                              })}`}
                        </div>
                      </TableCell>
                      <TableCell className="align-top">
                        <Badge className={STAGE_TONE[r.stage]}>{t[STAGE_KEYS[r.stage]]}</Badge>
                      </TableCell>
                      <TableCell className="align-top">
                        {r.partnerName ?? (
                          <span className="text-muted-foreground">
                            {t["firmOps.einvNoPartner"]}
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="align-top">{linkText(r)}</TableCell>
                      <TableCell className="align-top">
                        {r.clientConfirmedAt ? formatDate(r.clientConfirmedAt, locale) : "—"}
                      </TableCell>
                      <TableCell className="align-top">
                        {r.partnerVerifiedAt ? formatDate(r.partnerVerifiedAt, locale) : "—"}
                      </TableCell>
                      <TableCell className="align-top text-small tabular-nums">
                        <div>{formatMessage(t["firmOps.einvInvoices"], { n: r.invoices12m })}</div>
                        <div>{formatMessage(t["firmOps.einvBills"], { n: r.bills12m })}</div>
                        {r.einvoiceDocsThisYear !== null ? (
                          <div>
                            {formatMessage(t["firmOps.einvDocs"], { n: r.einvoiceDocsThisYear })}
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell className="align-top">
                        <Button
                          variant="ghost"
                          size="icon"
                          disabled={openSettings.isPending}
                          onClick={() => openSettings.mutate(r.companyId)}
                          aria-label={formatMessage(t["firmOps.einvOpenSettingsFor"], {
                            name: r.name,
                          })}
                          title={t["firmOps.einvOpenSettings"]}
                          data-testid={`einv-open-${r.companyId}`}
                        >
                          <Settings2 className="h-4 w-4" aria-hidden />
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
