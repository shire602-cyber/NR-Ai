// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadNamespaces, useI18n } from "@/lib/i18n";

const toast = vi.fn();
const UUID = "3f2a9c1e-7b44-4d5e-9a10-0c1d2e3f4a5b";
const applyResponse = {
  message: "Reconciled 2 transaction(s)",
  applied: 2,
  skipped: 0,
  errors: [`Failed to reconcile ${UUID}: Bank line already matched`],
  results: [
    { bankTransactionId: "a", status: "matched" },
    {
      bankTransactionId: UUID,
      status: "error",
      code: "ALREADY_RECONCILED",
      message: "Bank line already matched",
    },
  ],
};
const scanResult = {
  matches: [
    {
      bankTransactionId: "t1",
      matchedType: "invoice",
      matchedId: "i1",
      confidence: 90,
      matchReason: "amount",
    },
  ],
  autoMatchedCount: 1,
  manualReviewCount: 0,
  totalUnreconciled: 1,
};

// No active-company provider here; an empty id leaves the access query disabled, so the
// permission hook answers "unknown" (allowed) and the apply button stays enabled.
vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "", company: null }),
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/lib/queryClient", async () => {
  const { QueryClient } = await import("@tanstack/react-query");
  return {
    queryClient: new QueryClient(),
    apiRequest: vi.fn(async (_m: string, url: string) =>
      url.endsWith("/apply") ? applyResponse : scanResult
    ),
  };
});

import { MatchSuggestions } from "@/pages/AutoReconcile";

async function applyAll(locale: "en" | "ar") {
  await loadNamespaces(locale, ["reconciliationRules", "toasts", "banking", "common"]);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => useI18n.getState().setLocale(locale));
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        createElement(MatchSuggestions, { companyId: "c1", scanRequest: 1 })
      )
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  const buttons = Array.from(container.querySelectorAll("button"));
  // The suggestion row's accept button is the last button rendered.
  await act(async () => {
    buttons[buttons.length - 1].click();
    await new Promise((r) => setTimeout(r, 20));
  });
  await act(async () => root.unmount());
}

afterEach(() => {
  toast.mockClear();
  useI18n.setState({ locale: "en" });
  vi.unstubAllGlobals();
});

describe("T-274 AutoReconcile apply toast", () => {
  it("is Arabic only, with no ids, in ar", async () => {
    await applyAll("ar");
    const applied = toast.mock.calls.map((c) => c[0]).find((c) => c.description);
    expect(applied).toBeTruthy();
    expect(applied.description).not.toMatch(/[A-Za-z]/);
    expect(applied.description).not.toContain(UUID);
    expect(applied.description).toContain("تمت تسوية 2");
  });
  it("shows the counts in en", async () => {
    await applyAll("en");
    const applied = toast.mock.calls.map((c) => c[0]).find((c) => c.description);
    expect(applied.description).toContain("2 reconciled, 0 skipped, 1 failed.");
    expect(applied.description).toContain("This line was already reconciled.");
    expect(applied.description).not.toContain("3f2a");
  });
});
