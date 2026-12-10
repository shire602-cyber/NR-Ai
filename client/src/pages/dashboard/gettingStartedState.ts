import { useState } from "react";
import { useEInvoiceAttention } from "@/components/einvoice/einvoice-attention";
import { saveOnboardingProgress, useOnboardingProgress } from "../onboarding/first-task";
import { hasCompanyActivity } from "./emptyCompany";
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

/**
 * Shared state for Getting started and the Needs-you e-invoicing chip: collapse/expand choice,
 * per-company dismissal (localStorage + onboarding progress), VAT TRN dismiss guard, and
 * whether the duplicate Needs-you e-invoicing chip should yield to the expanded checklist.
 */
export function useGettingStartedState(m: DashboardModel) {
  const companyId = m.selectedCompanyId;
  const hasActivity = hasCompanyActivity(m);
  const progress = useOnboardingProgress(companyId);
  const readiness = useEInvoiceAttention(companyId);

  // Keep user choice as null | boolean per company (null = default) without effects.
  const [choiceState, setChoiceState] = useState<{
    companyId: string | null | undefined;
    value: boolean | null;
  }>({ companyId, value: null });
  const choice: boolean | null = choiceState.companyId === companyId ? choiceState.value : null;
  const expanded = hasActivity ? choice === true : true;

  const setExpanded = (next: boolean) => {
    setChoiceState({ companyId, value: next });
  };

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

  // VAT TRN has no other surface and is required on tax invoices; an unloaded company counts as unfinished.
  const canDismiss = Boolean(m.company?.trnVatNumber?.trim());

  const dismiss = () => {
    const heading = document.querySelector<HTMLElement>("h1");
    if (heading) {
      if (!heading.hasAttribute("tabindex")) heading.tabIndex = -1;
      heading.focus();
    }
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

  // Hide the Needs-you e-invoicing chip only while the checklist step is visible and readiness loaded.
  const einvoiceChipHidden =
    !dismissed && (!hasActivity || expanded) && readiness.attention !== null && !readiness.failed;

  return {
    hasActivity,
    choice,
    expanded,
    setExpanded,
    toggleExpanded,
    dismissed,
    canDismiss,
    dismiss,
    einvoiceChipHidden,
    firstTask: progress.data?.firstTask ?? null,
  };
}

export type GettingStartedState = ReturnType<typeof useGettingStartedState>;
