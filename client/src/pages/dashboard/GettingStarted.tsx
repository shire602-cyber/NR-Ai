import { useEffect, useId, useMemo, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, ChevronRight } from "lucide-react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { formatMessage } from "@/lib/i18n";
import { classifyLoadError } from "@/lib/loadError";
import { cn } from "@/lib/utils";
import { useReadOnlyPlanCta } from "@/hooks/useReadOnlyPlanCta";
import { useEInvoiceReadiness } from "@/components/einvoice/use-einvoice";
import type { DashboardModel } from "./useCustomerDashboardModel";
import {
  focusPageHeading,
  useGettingStartedState,
  type GettingStartedState,
} from "./gettingStartedState";

/** The card stays until this many steps are done (spec 3.4). */
const DONE_THRESHOLD = 3;

type StepId = "invoice" | "customer" | "bank" | "bill" | "vat" | "einvoice";

/**
 * What the card can honestly say about a step. `unknown` = its records could not be read (a
 * failed load), which is neither done nor not done; `hidden` = the role may not read them (403).
 */
type StepStatus = "done" | "todo" | "unknown" | "loading" | "hidden";

interface Source {
  isError: boolean;
  isLoading: boolean;
  error: unknown;
}

function resolveStatus(sources: Source[], hasRecords: boolean): StepStatus {
  if (hasRecords) return "done";
  if (sources.some((q) => q.isLoading)) return "loading";
  const failed = sources.filter((q) => q.isError);
  if (failed.some((q) => classifyLoadError(q.error) !== "forbidden")) return "unknown";
  if (failed.length > 0 && failed.length === sources.length) return "hidden";
  return "todo";
}

interface Step {
  id: StepId;
  status: StepStatus;
  href: string;
  title: string;
  hint: string;
  testId?: string;
}

const FIRST_TASK_STEP: Record<string, StepId> = {
  invoice: "invoice",
  bank: "bank",
  bill: "bill",
};

/**
 * Getting started (spec 3.4 / 3.6): five first steps with ticks derived from the company's
 * real records, so a tick can never be claimed before the work exists. It replaces the old
 * first-invoice banner, keeps that banner's test id and deep link, collapses to one line once
 * the company has activity, and hides itself once three steps are done (with e-invoicing
 * not outstanding; counted from known data while collapsed) or the owner dismisses it.
 */
export function GettingStarted({
  m,
  alwaysShow = false,
  state,
}: {
  m: DashboardModel;
  alwaysShow?: boolean;
  state?: GettingStartedState;
}) {
  const { t, selectedCompanyId: companyId, recentInvoices, company } = m;
  const tt = t as Record<string, string>;
  const fallbackState = useGettingStartedState(m);
  const gs = state ?? fallbackState;
  const listId = useId();
  const expanded = alwaysShow ? true : gs.expanded;
  const canCollapse = !alwaysShow && gs.hasActivity;
  const canDismiss = !alwaysShow;

  const enabled = Boolean(companyId);
  const queryEnabled = enabled && expanded;
  const contactsQ = useQuery<unknown[]>({
    queryKey: ["/api/companies", companyId, "customer-contacts"],
    enabled: queryEnabled,
  });
  // 3.3: the bank step is done when a statement line exists, not just an account.
  const bankQ = useQuery<unknown[] | { transactions?: unknown[] }>({
    queryKey: ["/api/companies", companyId, "bank-transactions"],
    enabled: queryEnabled,
  });
  const contacts = contactsQ.data;
  const bankLines = bankQ.data;
  const bankLineCount = Array.isArray(bankLines)
    ? bankLines.length
    : (bankLines?.transactions?.length ?? 0);
  const einvoice = useEInvoiceReadiness(companyId);
  const mandate = einvoice.data?.mandate;
  // Only when the e-invoicing mandate applies to this company.
  const einvoiceApplies = !!mandate && mandate.scope !== "none";
  const einvoiceReady =
    !!einvoice.data && einvoice.data.total > 0 && einvoice.data.done === einvoice.data.total;
  const billsQ = useQuery<unknown[]>({
    queryKey: ["/api/companies", companyId, "bills"],
    enabled: queryEnabled,
  });
  const receiptsQ = useQuery<unknown[]>({
    queryKey: ["/api/companies", companyId, "receipts"],
    enabled: queryEnabled,
  });
  const bills = billsQ.data;
  const receipts = receiptsQ.data;
  const progressKnown =
    contactsQ.data !== undefined &&
    bankQ.data !== undefined &&
    billsQ.data !== undefined &&
    receiptsQ.data !== undefined;
  // A failed or still-loading read must not look like "not done" (that nudges users to redo
  // setup they finished), so each source-backed step carries its own status.
  const customerStatus = resolveStatus([contactsQ], (contacts?.length ?? 0) > 0);
  const bankStatus = resolveStatus([bankQ], bankLineCount > 0);
  const billStatus = resolveStatus(
    [billsQ, receiptsQ],
    (bills?.length ?? 0) + (receipts?.length ?? 0) > 0
  );

  const planCta = useReadOnlyPlanCta();
  const allSteps = useMemo<Step[]>(() => {
    const list: Step[] = [
      {
        id: "invoice",
        status: (recentInvoices?.length ?? 0) > 0 ? "done" : "todo",
        href: planCta?.href ?? "/invoices?new=1",
        title: planCta?.label ?? tt["dashboard.gsInvoice"],
        hint: tt["dashboard.gsInvoiceHint"],
        testId: "button-first-invoice",
      },
      {
        id: "customer",
        status: customerStatus,
        href: "/contacts",
        title: tt["dashboard.gsCustomer"],
        hint: tt["dashboard.gsCustomerHint"],
      },
      {
        id: "bank",
        status: bankStatus,
        href: "/bank-accounts",
        title: tt["dashboard.gsBankLines"],
        hint: tt["dashboard.gsBankLinesHint"],
      },
      {
        id: "bill",
        status: billStatus,
        href: "/receipts",
        title: tt["dashboard.gsBill"],
        hint: tt["dashboard.gsBillHint"],
      },
      {
        id: "vat",
        status: company?.trnVatNumber?.trim() ? "done" : "todo",
        href: "/settings/company",
        title: tt["dashboard.gsVat"],
        hint: tt["dashboard.gsVatHint"],
      },
    ];
    if (einvoiceApplies) {
      list.push({
        id: "einvoice",
        status: einvoiceReady ? "done" : "todo",
        href: "/settings/einvoicing",
        title: tt["dashboard.gsEinvoice"],
        hint: tt["dashboard.gsEinvoiceHint"],
      });
    }
    // The first task chosen in onboarding (saved on the server) is listed first.
    const first = FIRST_TASK_STEP[gs.firstTask ?? ""];
    if (!first) return list;
    return [...list.filter((s) => s.id === first), ...list.filter((s) => s.id !== first)];
  }, [
    tt,
    planCta?.href,
    planCta?.label,
    gs.firstTask,
    einvoiceApplies,
    einvoiceReady,
    recentInvoices,
    customerStatus,
    bankStatus,
    billStatus,
    company?.trnVatNumber,
  ]);

  // A step the role cannot read is not applicable, so it is left out entirely.
  const steps = allSteps.filter((s) => s.status !== "hidden");
  const doneCount = steps.filter((s) => s.status === "done").length;
  const unknownCount = steps.filter((s) => s.status === "unknown").length;
  // Progress is "done of the steps we could check": unknown and still-loading steps are
  // excluded from the total rather than counted as not done.
  const checkableTotal = steps.filter((s) => s.status === "done" || s.status === "todo").length;
  const einvoiceTodo = steps.some((s) => s.id === "einvoice" && s.status === "todo");
  const failedSources = [contactsQ, bankQ, billsQ, receiptsQ].filter(
    (q) => q.isError && classifyLoadError(q.error) !== "forbidden"
  );
  const retrying = failedSources.some((q) => q.isFetching);
  const retryFailed = () => {
    for (const q of failedSources) void q.refetch();
  };
  // Collapsed, the four reads do not run, so count what the dashboard model already knows: an
  // invoice means the invoice and customer steps are done, plus VAT when a TRN is set.
  const hasInvoice = (recentInvoices?.length ?? 0) > 0;
  const knownDone = (hasInvoice ? 2 : 0) + (company?.trnVatNumber?.trim() ? 1 : 0);
  const einvoiceSettled = !einvoice.isLoading;
  const meetsThreshold =
    (progressKnown ? doneCount : knownDone) >= DONE_THRESHOLD && !einvoiceTodo && einvoiceSettled;
  // A user who chose Expand in this visit keeps the card open until they collapse or dismiss.
  const autoHidden = gs.choice !== true && meetsThreshold;
  const unknownActivity = gs.activity === "unknown";
  const hidden = !alwaysShow && (gs.dismissed || unknownActivity || autoHidden);

  // If the card disappears right after the user collapsed it, focus moves to the page heading.
  const wasShown = useRef(false);
  useEffect(() => {
    if (!hidden) {
      wasShown.current = true;
      return;
    }
    if (wasShown.current && (!document.activeElement || document.activeElement === document.body)) {
      focusPageHeading();
    }
    wasShown.current = false;
  }, [hidden]);
  if (hidden) return null;

  return (
    <Card className="overflow-hidden" data-testid="card-first-invoice-guide">
      <div
        className={cn(
          "flex justify-between gap-4 px-card",
          expanded ? "items-start pb-4 pt-card" : "flex-wrap items-center py-3"
        )}
      >
        <div
          className={cn("min-w-0", !expanded && "flex flex-wrap items-baseline gap-x-3 gap-y-1")}
        >
          <h2 className="text-h3 text-foreground">{tt["dashboard.gettingStartedTitle"]}</h2>
          {expanded || progressKnown ? (
            <p className={cn("text-small text-muted-foreground", expanded && "mt-1")}>
              {formatMessage(tt["dashboard.gettingStartedProgress"], {
                done: doneCount,
                total: checkableTotal,
              })}
            </p>
          ) : null}
          {expanded && unknownCount > 0 ? (
            <p
              className="mt-1 flex flex-wrap items-center gap-2 text-small text-muted-foreground"
              data-testid="getting-started-unknown-note"
            >
              <span role="status">
                {formatMessage(tt["dashboard.gsUnknownNote"], { count: unknownCount })}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={retryFailed}
                disabled={retrying}
                data-testid="button-getting-started-retry"
              >
                {tt["dashboard.gsRetry"]}
              </Button>
            </p>
          ) : null}
        </div>
        {canCollapse || canDismiss ? (
          <div className="flex shrink-0 items-center gap-1">
            {canCollapse ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-muted-foreground hover:text-foreground"
                onClick={gs.toggleExpanded}
                aria-expanded={expanded}
                aria-controls={listId}
                data-testid="button-toggle-getting-started"
              >
                {expanded ? tt["dashboard.gsCollapse"] : tt["dashboard.gsExpand"]}
              </Button>
            ) : null}
            {canDismiss ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-muted-foreground hover:text-foreground"
                onClick={gs.dismiss}
                data-testid="button-hide-getting-started"
              >
                {tt["dashboard.gsDismiss"]}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {expanded ? (
        <>
          {/* One 2px progress line, no step dots. */}
          <div className="mx-card h-1 overflow-hidden rounded-full bg-muted" aria-hidden>
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-base ease-out"
              style={{ width: `${checkableTotal > 0 ? (doneCount / checkableTotal) * 100 : 0}%` }}
            />
          </div>
          <div id={listId}>
            <ol className="mt-3 divide-hairline">
              {steps.map((step) => {
                const done = step.status === "done";
                return (
                  <li key={step.id}>
                    <Link
                      href={step.href}
                      className="group flex min-h-14 items-center gap-4 px-card py-3.5 transition-colors duration-fast hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      data-testid={step.testId ?? `getting-started-${step.id}`}
                    >
                      <span
                        className={cn(
                          "flex h-5 w-5 shrink-0 items-center justify-center rounded-full border",
                          done
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border-strong bg-card",
                          step.status === "loading" && "animate-pulse",
                          step.status === "unknown" && "border-dashed text-muted-foreground"
                        )}
                        aria-hidden
                      >
                        {done ? <Check className="h-3 w-3" strokeWidth={2.5} /> : null}
                        {step.status === "unknown" ? <span className="text-caption">?</span> : null}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span
                          className={cn(
                            "block text-small font-medium",
                            done ? "text-muted-foreground line-through" : "text-foreground"
                          )}
                        >
                          {step.title}
                          {done ? (
                            <span className="sr-only"> · {tt["dashboard.gsDone"]}</span>
                          ) : null}
                          {step.status === "loading" ? (
                            <span className="sr-only"> · {tt["dashboard.gsChecking"]}</span>
                          ) : null}
                        </span>
                        <span className="hidden truncate text-caption text-muted-foreground sm:block">
                          {step.hint}
                        </span>
                      </span>
                      {step.status === "unknown" ? (
                        <span
                          className="shrink-0 rounded-full border border-dashed border-border px-2 py-0.5 text-caption text-muted-foreground"
                          data-testid={`getting-started-unknown-${step.id}`}
                        >
                          {tt["dashboard.gsUnknown"]}
                        </span>
                      ) : null}
                      <ChevronRight
                        className="h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-fast group-hover:translate-x-0.5 rtl:rotate-180 rtl:group-hover:-translate-x-0.5"
                        aria-hidden
                      />
                    </Link>
                  </li>
                );
              })}
            </ol>
          </div>
        </>
      ) : null}
    </Card>
  );
}
