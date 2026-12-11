import { useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, XCircle } from "lucide-react";
import { Link } from "wouter";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";
import { formatMessage, useTranslation, type Locale } from "@/lib/i18n";
import type { Issue, Job } from "../ImportWizard";
import { fixStepKeys, hasNoData, issueText, statusLabel } from "./issues";

const INITIAL_ERROR_LIMIT = 10;

const RESULT_LINKS: Record<Job["kind"], { href: string; key: string }> = {
  chart_of_accounts: { href: "/chart-of-accounts", key: "importWizard.resultLinkAccounts" },
  trial_balance: { href: "/chart-of-accounts", key: "importWizard.resultLinkAccounts" },
  customers: { href: "/contacts", key: "importWizard.resultLinkContacts" },
  vendors: { href: "/contacts", key: "importWizard.resultLinkContacts" },
  items: { href: "/inventory", key: "importWizard.resultLinkItems" },
  open_invoices: { href: "/invoices", key: "importWizard.resultLinkInvoices" },
  open_bills: { href: "/bill-pay", key: "importWizard.resultLinkBills" },
};

const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

function resultCounts(
  result: Record<string, unknown> | null
): { created: number; skipped: number } | null {
  if (!result) return null;
  const created =
    asNumber(result.created) ??
    asNumber(result.accountsCreated) ??
    asNumber(result.documentsCreated);
  const skipped = asNumber(result.skipped);
  if (created === undefined && skipped === undefined) return null;
  return { created: created ?? 0, skipped: skipped ?? 0 };
}

export default function ImportReview({
  job,
  locale,
  onValidate,
  onCommit,
  isValidating,
  isCommitting,
}: {
  job: Job;
  locale: Locale;
  onValidate: () => void;
  onCommit: () => void;
  isValidating: boolean;
  isCommitting: boolean;
}) {
  const { t } = useTranslation();
  // Server: every /imports route requires ledger.post (server/routes/import.routes.ts guard).
  const { gate } = useCompanyPermission();
  const committed = job.status === "committed";
  const counts = committed ? resultCounts(job.result) : null;
  const resultLink = committed ? RESULT_LINKS[job.kind] : null;
  const fixSteps = committed ? [] : fixStepKeys(job);
  const errors = useMemo(() => job.issues.filter((i) => i.level === "error"), [job]);
  const warnings = useMemo(() => job.issues.filter((i) => i.level === "warning"), [job]);
  const columns = job.rows[0] ? Object.keys(job.rows[0]) : [];
  const mappingEntries = job.summary.mapping ? Object.entries(job.summary.mapping) : [];
  const unmappedColumns = job.summary.unmappedColumns ?? [];
  const hasDetails = mappingEntries.length > 0 || unmappedColumns.length > 0 || columns.length > 0;
  const detectedRows = Number(job.summary.detectedRows) || 0;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          {t["importWizard.step2"]}
          <Badge variant="outline">{statusLabel(job.status, t)}</Badge>
        </CardTitle>
        <CardDescription>
          {job.rowCount} {t["importWizard.rows"]}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {counts && (
          <p className="text-sm font-medium" data-testid="text-import-result-summary">
            {formatMessage(t["importWizard.resultSummary"], {
              created: counts.created,
              skipped: counts.skipped,
            })}
          </p>
        )}
        {resultLink && (
          <p className="text-sm">
            <Link
              href={resultLink.href}
              className="font-medium text-primary underline underline-offset-4 hover:opacity-80"
            >
              {t[resultLink.key]}
            </Link>
          </p>
        )}
        {hasDetails && (
          <details className="rounded border p-3">
            <summary className="cursor-pointer text-sm font-medium text-muted-foreground">
              {t["importWizard.showDetails"]}
            </summary>
            <div className="mt-3 space-y-3">
              {(mappingEntries.length > 0 || unmappedColumns.length > 0) && (
                <div className="space-y-1 text-xs text-muted-foreground">
                  {mappingEntries.length > 0 && (
                    <p>
                      {t["importWizard.mapped"]}:{" "}
                      {mappingEntries.map(([k, v]) => `⁨${v} → ${k}⁩`).join(", ")}
                    </p>
                  )}
                  {unmappedColumns.length > 0 && (
                    <p>
                      {t["importWizard.unmapped"]}: {unmappedColumns.join(", ")}
                    </p>
                  )}
                </div>
              )}
              {columns.length > 0 && (
                <div className="max-h-80 overflow-auto rounded border">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        {columns.map((col) => (
                          <TableHead key={col}>{col}</TableHead>
                        ))}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {job.rows.slice(0, 50).map((row, i) => (
                        <TableRow key={i}>
                          {columns.map((col) => (
                            <TableCell key={col} className="whitespace-nowrap text-xs">
                              {row[col] == null ? "" : String(row[col])}
                            </TableCell>
                          ))}
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>
          </details>
        )}
        <IssueList
          key={job.id}
          title={t["importWizard.errors"]}
          issues={errors}
          tone="error"
          locale={locale}
          detectedRows={detectedRows}
        />
        <IssueList
          title={t["importWizard.warnings"]}
          issues={warnings}
          tone="warning"
          locale={locale}
          detectedRows={detectedRows}
        />
        {hasNoData(job) && (
          <p
            className="flex items-start gap-2 text-sm text-destructive"
            data-testid="text-import-no-rows"
            role="alert"
          >
            <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
            {t["importWizard.noRows"]}
          </p>
        )}
        {job.rowCount > 0 && !errors.length && !warnings.length && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <CheckCircle2 className="h-4 w-4 text-success" />
            {t["importWizard.noIssues"]}
          </p>
        )}
        {fixSteps.length > 0 && (
          <div className="space-y-1 text-sm font-medium" data-testid="text-import-next-fix">
            {fixSteps.map((key) => (
              <p key={key}>{t[key]}</p>
            ))}
          </div>
        )}
        {job.status === "previewed" && job.rowCount > 0 && !errors.length && (
          <p className="text-sm font-medium" data-testid="text-import-next-validate">
            {t["importWizard.readyToValidate"]}
          </p>
        )}
        {job.status === "validated" && !errors.length && (
          <p className="text-sm font-medium" data-testid="text-import-next-commit">
            {t["importWizard.readyToCommit"]}
            {job.kind === "trial_balance" && (
              <>
                {" "}
                <span data-testid="text-import-opening-final">
                  {t["importWizard.openingCommitNote"]}
                </span>
              </>
            )}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            onClick={onValidate}
            disabled={job.status === "committed" || isValidating}
            {...gate("ledger.post")}
            data-testid="button-import-validate"
          >
            {t[isValidating ? "importWizard.validating" : "importWizard.validate"]}
          </Button>
          <Button
            onClick={onCommit}
            disabled={job.status !== "validated" || isCommitting}
            {...gate("ledger.post")}
            data-testid="button-import-commit"
          >
            {t[isCommitting ? "importWizard.committing" : "importWizard.commit"]}
          </Button>
        </div>
        {job.result && (
          <details className="rounded border p-3">
            <summary className="cursor-pointer text-sm font-medium text-muted-foreground">
              {t["importWizard.technicalDetails"]}
            </summary>
            <pre className="mt-2 overflow-auto rounded bg-muted p-3 text-xs" dir="ltr">
              {JSON.stringify(job.result, null, 2)}
            </pre>
          </details>
        )}
      </CardContent>
    </Card>
  );
}

function IssueList({
  title,
  issues,
  tone,
  locale,
  detectedRows,
}: {
  title: string;
  issues: Issue[];
  tone: "error" | "warning";
  locale: Locale;
  detectedRows: number;
}) {
  const { t } = useTranslation();
  const [showAll, setShowAll] = useState(false);
  if (!issues.length) return null;
  const Icon = tone === "error" ? XCircle : AlertTriangle;
  const isCapped = tone === "error" && !showAll && issues.length > INITIAL_ERROR_LIMIT;
  const visible =
    tone === "error"
      ? showAll
        ? issues
        : issues.slice(0, INITIAL_ERROR_LIMIT)
      : issues.slice(0, 100);
  return (
    <div className="space-y-1">
      <p className="text-sm font-medium">
        {title} ({issues.length})
      </p>
      <ul className="space-y-1 text-sm">
        {visible.map((i, idx) => (
          <li key={idx} className="flex gap-2">
            <Icon
              className={
                tone === "error" ? "mt-0.5 h-4 w-4 text-destructive" : "mt-0.5 h-4 w-4 text-warning"
              }
            />
            <span>
              {i.row ? `#${i.row} · ` : ""}
              {issueText(i, locale, t, detectedRows)}
            </span>
          </li>
        ))}
      </ul>
      {isCapped && (
        <Button type="button" variant="outline" size="sm" onClick={() => setShowAll(true)}>
          {formatMessage(t["importWizard.showAllErrors"], { count: issues.length })}
        </Button>
      )}
    </div>
  );
}
