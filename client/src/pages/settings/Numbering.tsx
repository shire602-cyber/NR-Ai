import { Fragment, type FormEvent, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { SettingsLayout } from "@/components/layout/SettingsLayout";
import { PageHeader } from "@/components/ui/page-header";
import { Card } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { useDefaultCompany } from "@/hooks/useDefaultCompany";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";
import { formatMessage, translateNow, useTranslation } from "@/lib/i18n";
import { isolateLtrText } from "@/lib/format-bidi";
import { ApiError, apiRequest, queryClient } from "@/lib/queryClient";
import { cn } from "@/lib/utils";

/*
 * Settings › Numbering (WQ7, 12.8): prefix, zero padding, yearly reset and the next number for
 * each numbered document. The server allocator stays the only writer of the sequence, so numbers
 * stay gap-free and unique (FTA): a prefix change only changes how the next number is written,
 * and the next number can only move forward, never below the highest number already issued.
 */

interface NumberingRow {
  docType: "invoice" | "cash_sale" | "credit_note" | "debit_note" | "quote";
  prefix: string;
  padding: number;
  yearlyReset: boolean;
  nextNumber: number;
  nextFormatted: string;
  lastIssued: number;
}

type DocType = NumberingRow["docType"];

/** Only the fields the user edited; every other field follows the server row. */
interface Draft {
  prefix?: string;
  padding?: number;
  yearlyReset?: boolean;
  next?: string;
}

/** Captured at click time: a save paused offline is sent as it was submitted. */
interface RowSubmission {
  docType: DocType;
  payload: { prefix: string; padding: number; yearlyReset: boolean; nextNumber?: number };
  draft: Draft;
}

interface SaveNumberingVariables {
  companyId: string;
  rows: RowSubmission[];
}

interface RowSaveOutcome {
  docType: DocType;
  draft: Draft;
  saved?: NumberingRow;
  error?: string;
}

/** Drop the edits the server now holds; anything changed since the save was submitted stays. */
function withoutSaved(draft: Draft, saved: Draft): Draft {
  return Object.fromEntries(
    Object.entries(draft).filter(([field, value]) => saved[field as keyof Draft] !== value)
  );
}

/** Same rule as the server: the year is part of the number only with yearly reset. */
function preview(prefix: string, padding: number, yearlyReset: boolean, n: number): string {
  const digits = String(Math.max(1, n)).padStart(padding, "0");
  const year = new Date().getUTCFullYear();
  return yearlyReset ? `${prefix || "—"}-${year}-${digits}` : `${prefix || "—"}-${digits}`;
}

function resolveRowValues(row: NumberingRow, draft: Draft | undefined) {
  const prefix = draft?.prefix ?? row.prefix;
  const padding = draft?.padding ?? row.padding;
  const yearlyReset = draft?.yearlyReset ?? row.yearlyReset;
  const next = draft?.next ?? String(row.nextNumber);
  const nextNum = Number(next);
  const nextTooLow = Number.isFinite(nextNum) && nextNum <= row.lastIssued;
  const changed =
    prefix.trim() !== row.prefix ||
    padding !== row.padding ||
    yearlyReset !== row.yearlyReset ||
    next !== String(row.nextNumber);
  return { prefix, padding, yearlyReset, next, nextNum, nextTooLow, changed };
}

function NumberingTable({
  rows,
  companyId,
  disabled,
}: {
  rows: NumberingRow[];
  companyId: string;
  disabled: boolean;
}) {
  const { locale, t } = useTranslation();
  const { toast } = useToast();
  const [drafts, setDrafts] = useState<Partial<Record<DocType, Draft>>>({});
  const [rowErrors, setRowErrors] = useState<Partial<Record<DocType, string>>>({});

  const edit = (docType: DocType, change: Draft) => {
    setDrafts((current) => ({
      ...current,
      [docType]: { ...current[docType], ...change },
    }));
    setRowErrors((current) => {
      if (!(docType in current)) return current;
      const next = { ...current };
      delete next[docType];
      return next;
    });
  };

  const resolvedRows = rows.map((row) => ({
    row,
    ...resolveRowValues(row, drafts[row.docType]),
  }));
  const changedRows = resolvedRows.filter((item) => item.changed);
  const hasEmptyPrefix = changedRows.some((item) => !item.prefix.trim());

  const save = useMutation({
    mutationFn: async ({
      companyId: targetCompanyId,
      rows: submissions,
    }: SaveNumberingVariables): Promise<RowSaveOutcome[]> => {
      const outcomes: RowSaveOutcome[] = [];
      for (const item of submissions) {
        try {
          const saved = (await apiRequest(
            "PUT",
            `/api/companies/${targetCompanyId}/numbering/${item.docType}`,
            item.payload
          )) as NumberingRow;
          outcomes.push({ docType: item.docType, draft: item.draft, saved });
        } catch (e: unknown) {
          // Only a server-sent 4xx (validation / conflict) message is shown; raw network, CSRF,
          // offline and 5xx failures get the generic localized text.
          outcomes.push({
            docType: item.docType,
            draft: item.draft,
            error:
              e instanceof ApiError && e.status >= 400 && e.status < 500 && e.message
                ? e.message
                : translateNow("settingsNumbering.numberingSaveFailed"),
          });
        }
      }
      return outcomes;
    },
    onMutate: (submitted) => {
      setRowErrors((current) => {
        const next = { ...current };
        for (const item of submitted.rows) {
          delete next[item.docType];
        }
        return next;
      });
    },
    onSuccess: async (outcomes, submitted) => {
      const savedOutcomes = outcomes.filter((o) => !o.error);
      const failedOutcomes = outcomes.filter((o) => Boolean(o.error));

      setRowErrors((current) => {
        const next = { ...current };
        for (const outcome of outcomes) {
          if (outcome.error) {
            next[outcome.docType] = outcome.error;
          } else {
            delete next[outcome.docType];
          }
        }
        return next;
      });

      if (savedOutcomes.length > 0) {
        const savedByType = new Map<DocType, NumberingRow>();
        for (const outcome of savedOutcomes) {
          if (outcome.saved && outcome.saved.docType === outcome.docType) {
            savedByType.set(outcome.docType, outcome.saved);
          }
        }
        const queryKey = ["/api/companies", submitted.companyId, "numbering"];
        // Each PUT returns the full saved row. Put it in the cache now, so a refresh that is
        // paused or fails can never leave the old row behind to be compared against the next save.
        await queryClient.cancelQueries({ queryKey, exact: true });
        if (savedByType.size > 0) {
          queryClient.setQueryData<{ numbering: NumberingRow[] }>(queryKey, (current) =>
            current
              ? {
                  ...current,
                  numbering: current.numbering.map((r) => savedByType.get(r.docType) ?? r),
                }
              : current
          );
        }
        setDrafts((current) => {
          const next = { ...current };
          for (const outcome of savedOutcomes) {
            const remaining = withoutSaved(next[outcome.docType] ?? {}, outcome.draft);
            if (Object.keys(remaining).length === 0) {
              delete next[outcome.docType];
            } else {
              next[outcome.docType] = remaining;
            }
          }
          return next;
        });
        void queryClient.invalidateQueries({ queryKey, exact: true });
      }

      if (savedOutcomes.length > 0 && failedOutcomes.length === 0) {
        toast({ title: translateNow("settingsNumbering.numberingSaved") });
      } else if (savedOutcomes.length > 0 && failedOutcomes.length > 0) {
        toast({
          title: translateNow("settingsNumbering.numberingPartialSaved"),
          variant: "destructive",
        });
      }
    },
  });

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (disabled || save.isPending || changedRows.length === 0 || hasEmptyPrefix) return;

    const localErrors: Partial<Record<DocType, string>> = {};
    for (const item of changedRows) {
      if (item.nextTooLow) {
        localErrors[item.row.docType] = formatMessage(t["settingsNumbering.numberingBelowIssued"], {
          last: item.row.lastIssued,
        });
      }
    }
    if (Object.keys(localErrors).length > 0) {
      setRowErrors(localErrors);
      return;
    }

    const submissions: RowSubmission[] = changedRows.map((item) => ({
      docType: item.row.docType,
      payload: {
        prefix: item.prefix.trim(),
        padding: item.padding,
        yearlyReset: item.yearlyReset,
        ...(item.nextNum !== item.row.nextNumber ? { nextNumber: item.nextNum } : {}),
      },
      draft: drafts[item.row.docType] ?? {},
    }));

    save.mutate({ companyId, rows: submissions });
  };

  return (
    <Card className="overflow-hidden">
      <form onSubmit={handleSubmit}>
        <Table aria-label={t["settingsNumbering.numberingTitle"]} data-testid="numbering-table">
          <TableHeader>
            <TableRow>
              <TableHead id="numbering-col-document" className="px-3">
                {t["settingsNumbering.numberingColDocument"]}
              </TableHead>
              <TableHead id="numbering-col-preview" className="px-3">
                {t["settingsNumbering.numberingColPreview"]}
              </TableHead>
              <TableHead id="numbering-col-prefix" className="px-3">
                {t["settingsNumbering.numberingPrefix"]}
              </TableHead>
              <TableHead id="numbering-col-padding" className="px-3">
                {t["settingsNumbering.numberingPadding"]}
              </TableHead>
              <TableHead id="numbering-col-next" className="px-3">
                {t["settingsNumbering.numberingNext"]}
              </TableHead>
              <TableHead id="numbering-col-reset" className="px-3">
                {t["settingsNumbering.numberingColYearlyReset"]}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {resolvedRows.map(
              ({ row, prefix, padding, yearlyReset, next, nextNum, nextTooLow, changed }) => {
                const id = (f: string) => `numbering-${row.docType}-${f}`;
                const docLabelId = `numbering-doc-${row.docType}`;
                const nextFormatted = preview(
                  prefix.trim().toUpperCase(),
                  padding,
                  yearlyReset,
                  nextNum || 1
                );
                const rowError = rowErrors[row.docType];
                const cellClass = cn("px-3 py-3 align-top", rowError && "border-b-0");

                return (
                  <Fragment key={row.docType}>
                    <TableRow data-testid={`numbering-${row.docType}`}>
                      <TableCell className={cellClass}>
                        <span
                          id={docLabelId}
                          className="inline-flex h-9 items-center whitespace-nowrap font-medium text-foreground"
                        >
                          {t[`settingsNumbering.numberingDoc_${row.docType}`]}
                        </span>
                      </TableCell>
                      <TableCell className={cellClass}>
                        <span
                          dir="ltr"
                          className="inline-flex h-9 items-center whitespace-nowrap font-mono text-small tabular-nums text-muted-foreground"
                        >
                          {locale === "ar" ? isolateLtrText(nextFormatted) : nextFormatted}
                        </span>
                      </TableCell>
                      <TableCell className={cellClass}>
                        <Input
                          id={id("prefix")}
                          dir="ltr"
                          maxLength={12}
                          className="w-20 sm:w-24"
                          value={prefix}
                          onChange={(e) =>
                            edit(row.docType, {
                              prefix: e.target.value.replace(/[^A-Za-z0-9\-/]/g, ""),
                            })
                          }
                          aria-labelledby={`${docLabelId} numbering-col-prefix`}
                          aria-invalid={Boolean(rowError) || (changed && !prefix.trim())}
                          aria-describedby={rowError ? id("error") : undefined}
                          disabled={disabled}
                          data-testid={`numbering-prefix-${row.docType}`}
                        />
                      </TableCell>
                      <TableCell className={cellClass}>
                        <Select
                          value={String(padding)}
                          onValueChange={(v) => edit(row.docType, { padding: Number(v) })}
                          disabled={disabled}
                        >
                          <SelectTrigger
                            id={id("padding")}
                            className="w-28"
                            aria-labelledby={`${docLabelId} numbering-col-padding`}
                            aria-describedby={rowError ? id("error") : undefined}
                            data-testid={`numbering-padding-${row.docType}`}
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {[3, 4, 5, 6, 7, 8].map((p) => (
                              <SelectItem key={p} value={String(p)}>
                                {formatMessage(t["settingsNumbering.numberingDigits"], {
                                  count: p,
                                })}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </TableCell>
                      <TableCell className={cellClass}>
                        <div className="space-y-1">
                          <Input
                            id={id("next")}
                            inputMode="numeric"
                            dir="ltr"
                            className="w-24 text-end tabular-nums"
                            value={next}
                            onChange={(e) =>
                              edit(row.docType, {
                                next: e.target.value.replace(/[^0-9]/g, ""),
                              })
                            }
                            aria-labelledby={`${docLabelId} numbering-col-next`}
                            aria-invalid={nextTooLow || Boolean(rowError)}
                            aria-describedby={
                              rowError ? `${id("next-help")} ${id("error")}` : id("next-help")
                            }
                            disabled={disabled}
                            data-testid={`numbering-next-${row.docType}`}
                          />
                          <p
                            id={id("next-help")}
                            className="whitespace-nowrap text-caption text-muted-foreground"
                          >
                            {row.lastIssued > 0
                              ? formatMessage(t["settingsNumbering.numberingLastIssuedShort"], {
                                  last: row.lastIssued,
                                })
                              : t["settingsNumbering.numberingNoneIssued"]}
                          </p>
                        </div>
                      </TableCell>
                      <TableCell className={cellClass}>
                        <div className="flex h-9 items-center">
                          <Switch
                            id={id("reset")}
                            checked={yearlyReset}
                            onCheckedChange={(v) => edit(row.docType, { yearlyReset: v })}
                            aria-labelledby={`${docLabelId} numbering-col-reset`}
                            aria-describedby={rowError ? id("error") : undefined}
                            disabled={disabled}
                            data-testid={`numbering-reset-${row.docType}`}
                          />
                        </div>
                      </TableCell>
                    </TableRow>
                    {rowError ? (
                      <TableRow
                        className="bg-danger-subtle hover:bg-danger-subtle focus-within:bg-danger-subtle"
                        data-testid={`numbering-error-row-${row.docType}`}
                      >
                        <TableCell colSpan={6} className="px-3 py-2">
                          <p
                            id={id("error")}
                            role="alert"
                            className="text-small text-danger-subtle-foreground"
                            data-testid={`numbering-error-${row.docType}`}
                          >
                            {rowError}
                          </p>
                        </TableCell>
                      </TableRow>
                    ) : null}
                  </Fragment>
                );
              }
            )}
          </TableBody>
        </Table>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-surface-sunken/60 px-4 py-3">
          <div className="min-w-0 text-small text-muted-foreground">
            {save.isPaused ? (
              <p role="status" data-testid="numbering-save-waiting">
                {t["settingsNumbering.numberingSaveWaiting"]}
              </p>
            ) : changedRows.length > 0 ? (
              <p role="status">
                {formatMessage(t["settingsNumbering.numberingUnsavedCount"], {
                  count: changedRows.length,
                })}
              </p>
            ) : null}
          </div>
          <Button
            type="submit"
            disabled={disabled || save.isPending || changedRows.length === 0 || hasEmptyPrefix}
            data-testid="numbering-save"
          >
            {save.isPending && <Loader2 className="me-2 h-4 w-4 animate-spin" aria-hidden />}
            {t["settingsNumbering.numberingSave"]}
          </Button>
        </div>
      </form>
    </Card>
  );
}

export default function NumberingSettings() {
  const { t } = useTranslation();
  const { companyId } = useDefaultCompany();
  const { can } = useCompanyPermission();
  const canManage = can("settings.company");
  const numberingQueryKey = ["/api/companies", companyId, "numbering"];
  const data = useQuery<{ numbering: NumberingRow[] }>({
    queryKey: numberingQueryKey,
    enabled: !!companyId,
  });
  const rows = data.data?.numbering ?? [];

  return (
    <SettingsLayout>
      <div className="space-y-6">
        <PageHeader
          eyebrow={t["pages.companyProfileEyebrow"]}
          title={t["settingsNumbering.numberingTitle"]}
          description={t["settingsNumbering.numberingDescription"]}
        />
        {!canManage ? (
          <p className="text-small text-muted-foreground">
            {t["settingsNumbering.numberingReadOnly"]}
          </p>
        ) : null}
        {data.isLoading ? (
          <div
            className="flex justify-center py-12"
            role="status"
            aria-label={t["common.loading"]}
            data-testid="numbering-loading"
          >
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" aria-hidden />
          </div>
        ) : null}
        {data.fetchStatus === "paused" ? (
          <p
            role="status"
            className="text-small text-muted-foreground"
            data-testid="numbering-waiting"
          >
            {t["settingsNumbering.numberingWaiting"]}
          </p>
        ) : null}
        {(data.isLoadingError || data.isRefetchError) && data.fetchStatus === "idle" ? (
          <div
            role="alert"
            className="space-y-2"
            data-testid={data.isLoadingError ? "numbering-load-error" : "numbering-refresh-error"}
          >
            <p className="text-small text-danger">
              {data.isLoadingError
                ? t["settingsNumbering.numberingLoadFailed"]
                : t["settingsNumbering.numberingRefreshFailed"]}
            </p>
            <Button variant="outline" size="sm" onClick={() => void data.refetch()}>
              {t["settingsNumbering.numberingRetry"]}
            </Button>
          </div>
        ) : null}
        {data.isSuccess && data.fetchStatus === "idle" && rows.length === 0 ? (
          <p className="text-small text-muted-foreground" data-testid="numbering-empty">
            {t["settingsNumbering.numberingEmpty"]}
          </p>
        ) : null}
        {companyId && rows.length > 0 ? (
          <NumberingTable
            // Stable per company, so a refresh never remounts away a draft.
            key={companyId}
            rows={rows}
            companyId={companyId}
            disabled={!canManage}
          />
        ) : null}
        <p className="text-caption text-muted-foreground">
          {t["settingsNumbering.numberingFtaNote"]}
        </p>
      </div>
    </SettingsLayout>
  );
}
