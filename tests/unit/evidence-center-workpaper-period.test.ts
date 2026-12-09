// @vitest-environment jsdom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY_ID,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import en from "../../client/src/locales/en/documentsEvidence.json";
import ar from "../../client/src/locales/ar/documentsEvidence.json";
import EvidenceCenter from "../../client/src/pages/EvidenceCenter";

// T-097: the proof row for a workpaper of another period carries a captioned, formatted range.
const mocks = vi.hoisted(() => ({ locale: "en" as "en" | "ar" }));
vi.mock("../../client/src/lib/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../client/src/lib/i18n")>();
  const enDict = (await import("../../client/src/locales/en/documentsEvidence.json")).default;
  const arDict = (await import("../../client/src/locales/ar/documentsEvidence.json")).default;
  return {
    ...actual,
    useTranslation: () => ({
      t: new Proxy({} as Record<string, string>, {
        get: (_target, key: string) =>
          (mocks.locale === "ar" ? arDict : enDict)[key as never] ?? key,
      }),
      locale: mocks.locale,
    }),
  };
});
vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());

const center = {
  company: {
    id: COMPANY_ID,
    name: "Synthetic Trading LLC",
    trnVatNumber: null,
    contactEmail: null,
  },
  generatedAt: "2027-01-02T08:00:00Z",
  period: {
    vatStart: "2027-01-01",
    vatEnd: "2027-03-31",
    monthStart: "2027-01-01",
    monthEnd: "2027-01-31",
  },
  readinessScore: 80,
  totals: {
    vatOutputAmount: 0,
    vatOutputVat: 0,
    vatInputAmount: 0,
    vatInputVat: 0,
    vatNetPayable: 0,
    refundExposure: null,
    vatIssueCode: null,
    salesEvidenceAmount: 0,
    purchaseEvidenceAmount: 0,
    corporateTaxPayable: 0,
  },
  workflows: [],
  missingEvidence: [],
  filingRiskScan: [],
  filingTimeline: [],
  ownerActions: [],
  actionTrail: [],
  clientRequestDraft: { subject: "", body: "", itemCount: 0, defaultRecipient: null },
  refundPack: {
    sheetCount: 0,
    proofLineCount: 1,
    readyAttachmentCount: 0,
    gapCount: 0,
    contents: [],
  },
  proofDrilldowns: [
    {
      id: "vat-output:r1",
      label: "VAT output",
      sourceType: "vat_workpaper_row",
      sourceId: "r1",
      documentNumber: "INV-PREV",
      date: "2026-11-10",
      amount: 1000,
      vatAmount: 50,
      status: "approved",
      proofStatus: "ready",
      documentStatus: "attached",
      documentLabel: "",
      documentPreview: "",
      attachmentCount: 0,
      workpaperPeriod: { start: "2026-10-01", end: "2026-12-31" },
    },
  ],
};

async function pageText(locale: "en" | "ar") {
  mocks.locale = locale;
  setFixtures({
    [`/api/companies/${COMPANY_ID}/evidence-center`]: center,
    [`/api/companies/${COMPANY_ID}/evidence-center/ct-pack`]: null,
  });
  await renderPage(EvidenceCenter);
  // The proof drilldown lives in the "Proof & packs" tab (Radix mounts only the active tab).
  // Open it the way a user does: wait for the trigger, then press it.
  const proofTab = await vi.waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-testid="tab-evidence-proof"]');
    if (!el) throw new Error("proof tab not rendered yet");
    return el;
  });
  await act(async () => {
    proofTab.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })
    );
  });
  await vi.waitFor(() => expect(document.body.textContent).toContain("INV-PREV"));
  return document.body.textContent ?? "";
}

describe("T-097 Evidence Center workpaper period label", () => {
  afterEach(async () => {
    await unmountPage();
  });

  it("shows the English caption and formatted dates, not raw ISO", async () => {
    const text = await pageText("en");
    expect(text).toContain(en["evidenceCenter.table.workpaperPeriod"]);
    expect(text).not.toContain("2026-10-01");
    expect(text).toMatch(/Oct(ober)? 1, 2026|1 Oct(ober)? 2026/);
    expect(text).toMatch(/Dec(ember)? 31, 2026|31 Dec(ember)? 2026/);
  });

  it("shows the Arabic caption and no raw ISO dates", async () => {
    const text = await pageText("ar");
    expect(text).toContain(ar["evidenceCenter.table.workpaperPeriod"]);
    expect(text).not.toContain("2026-10-01");
    expect(text).not.toContain("Workpaper period");
  });
});
