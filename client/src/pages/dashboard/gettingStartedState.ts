import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useEInvoiceAttention } from "@/components/einvoice/einvoice-attention";
import { saveOnboardingProgress, useOnboardingProgress } from "../onboarding/first-task";
import { companyActivity, isEmptyCompany } from "./emptyCompany";
import type { DashboardModel } from "./useCustomerDashboardModel";

export const gettingStartedDismissKey = (companyId: string) =>
  `muhasib.gettingStarted.dismissed.${companyId}`;

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Move focus to the page heading when the control that had it is about to disappear. */
export function focusPageHeading() {
  const heading = document.querySelector<HTMLElement>("h1");
  if (!heading) return;
  if (!heading.hasAttribute("tabindex")) heading.tabIndex = -1;
  heading.focus();
}

/**
 * Shared state for Getting started and the Needs-you e-invoicing chip: collapse/expand choice,
 * per-company dismissal (localStorage + onboarding progress), and
 * whether the duplicate Needs-you e-invoicing chip should yield to the expanded checklist.
 */
export function useGettingStartedState(m: DashboardModel) {
  const companyId = m.selectedCompanyId;
  const qc = useQueryClient();
  const js = qc.getQueryState(["/api/companies", companyId, "journal", "has-entries"]);
  const journalPending =
    Boolean(companyId) && js?.status === "pending" && js.fetchStatus !== "idle";
  const activity = companyActivity(m, journalPending);
  const hasActivity = activity === "active";
  const progress = useOnboardingProgress(companyId);
  const readiness = useEInvoiceAttention(companyId);

  // Keep user choice as null | boolean per company (null = default) without effects.
  const [choiceState, setChoiceState] = useState<{
    companyId: string | null | undefined;
    value: boolean | null;
  }>({ companyId, value: null });
  const choice: boolean | null = choiceState.companyId === companyId ? choiceState.value : null;
  // While activity is unknown (loading) the card is not shown, so nothing is expanded or fetched.
  const expanded = activity === "unknown" ? false : hasActivity ? choice === true : true;

  const toggleExpanded = () => {
    setChoiceState({ companyId, value: !expanded });
  };

  const [dismissedCompanies, setDismissedCompanies] = useState<Record<string, true>>({});
  const dismissedLocal = companyId
    ? Boolean(
        dismissedCompanies[companyId] || readStorage(gettingStartedDismissKey(companyId)) === "1"
      )
    : Boolean(dismissedCompanies["__none__"]);
  // Dismissal is saved on the server too, so it holds on every device.
  const dismissed = dismissedLocal || progress.data?.dismissedGettingStarted === true;

  const dismiss = () => {
    focusPageHeading();
    try {
      if (companyId) window.localStorage.setItem(gettingStartedDismissKey(companyId), "1");
    } catch {
      // Storage blocked: the card simply hides for this visit.
    }
    setDismissedCompanies((prev) => ({ ...prev, [companyId ?? "__none__"]: true }));
    if (companyId) {
      void saveOnboardingProgress(companyId, { dismissedGettingStarted: true }).catch(
        () => undefined
      );
    }
  };

  // Hide the Needs-you e-invoicing chip only while the card visibly shows that step: an empty
  // company always shows it (even if dismissed); otherwise the card needs a company, a known
  // activity state, no dismissal and the expanded checklist. Readiness must have loaded without
  // failing (attention != null means the mandate applies and the step is todo, so the card's
  // auto-hide, which needs the e-invoicing step not todo, cannot apply either).
  const cardShowsStep = isEmptyCompany(m)
    ? true
    : Boolean(companyId) && !dismissed && activity !== "unknown" && expanded;
  const einvoiceChipHidden = cardShowsStep && readiness.attention !== null && !readiness.failed;

  return {
    activity,
    hasActivity,
    choice,
    expanded,
    toggleExpanded,
    dismissed,
    dismiss,
    einvoiceChipHidden,
    firstTask: progress.data?.firstTask ?? null,
  };
}

export type GettingStartedState = ReturnType<typeof useGettingStartedState>;
