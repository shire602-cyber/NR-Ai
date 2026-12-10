// @vitest-environment jsdom
/**
 * T-1059 (privacy): a receipt chosen in the VAT workspace for client 1 must not stay attached
 * when the dialog is closed and client 2's is opened (PracticePlanTab keeps the dialog mounted).
 * Mounts the real PracticePlanTab.
 */
import {
  apiCalls,
  flush,
  flushUntil,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import { act, createElement } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ActiveCompanyProvider } from "../../client/src/components/ActiveCompanyProvider";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { PracticePlanTab } from "../../client/src/pages/firm/PracticePlanTab";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());

const client = (id: string, name: string) => ({
  id,
  name,
  emirate: "dubai",
  trnVatNumber: null,
  assignedStaff: [],
  serviceScope: {},
  invoiceCount: 0,
  lastReceiptDate: null,
});
const wp = (id: string, companyId: string) => ({
  id,
  companyId,
  companyName: companyId,
  periodStart: "2026-01-01",
  periodEnd: "2026-03-31",
  dueDate: "2026-04-28",
  status: "draft",
  generatedVatReturnId: null,
  totalsSnapshot: {},
  updatedAt: "2026-04-01T00:00:00.000Z",
});
const detail = (id: string, companyId: string) => ({
  workpaper: wp(id, companyId),
  company: { id: companyId, name: companyId, trnVatNumber: null },
  rows: [],
  attachments: [],
  totals: {},
  accessLevel: "full",
});

function Harness() {
  return createElement(ActiveCompanyProvider, null, createElement(PracticePlanTab));
}

beforeAll(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (Element.prototype as any).scrollIntoView ??= () => {};
  (Element.prototype as any).hasPointerCapture ??= () => false;
  (Element.prototype as any).releasePointerCapture ??= () => {};
});

async function setup() {
  await loadLocale("en");
  useI18n.getState().setLocale("en");
  setFixtures({
    "/api/companies": [],
    "/api/firm/clients": [client("c-1", "Alpha Trading"), client("c-2", "Beta Trading")],
    "/api/firm/bookkeeper-dashboard": {
      generatedAt: "2026-11-01T00:00:00Z",
      summary: {},
      vatCohorts: [],
      clients: [],
    },
    "/api/firm/vat-workpapers": { workpapers: [] },
    "/api/firm/vat-workpapers?companyId=c-1": { workpapers: [wp("wp-1", "c-1")] },
    "/api/firm/vat-workpapers?companyId=c-2": { workpapers: [wp("wp-2", "c-2")] },
    "/api/firm/vat-workpapers/wp-1": detail("wp-1", "c-1"),
    "/api/firm/vat-workpapers/wp-2": detail("wp-2", "c-2"),
    "/api/firm/context": { membership: null },
  });
  await renderPage(Harness);
  await flushUntil(() => !!document.body.textContent?.includes("Beta Trading"));
}

const vatButtonFor = (name: string) => {
  const row = [...document.querySelectorAll("tr")].find((r) => r.textContent?.includes(name));
  return [...(row?.querySelectorAll("button") ?? [])].find((b) => b.textContent?.trim() === "VAT");
};
const input = () =>
  document.body.querySelector('[data-testid="input-vat-evidence-upload"]') as HTMLInputElement;
const logButton = () =>
  [...document.body.querySelectorAll("button")].find((b) =>
    /Log OCR draft/i.test(b.textContent ?? "")
  );

async function openClient(name: string) {
  await act(async () => vatButtonFor(name)!.click());
  await flushUntil(() => !!document.body.querySelector('[role="dialog"] [role="tab"]'));
  const tab = [...document.body.querySelectorAll('[role="tab"]')].find((el) =>
    /OCR/i.test(el.textContent ?? "")
  ) as HTMLElement;
  await act(async () => {
    tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    tab.focus();
  });
  await flushUntil(() => !!input());
}
async function closeDialog() {
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await flushUntil(() => !document.body.querySelector('[role="dialog"]'));
}
async function pickFile() {
  const file = new File(["client one receipt"], "client-one-receipt.pdf", {
    type: "application/pdf",
  });
  await act(async () => {
    Object.defineProperty(input(), "files", { value: [file], configurable: true });
    input().dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
}
const scanCalls = () => apiCalls("POST").filter((c) => c.url.endsWith("/scan"));

describe("T-1059 VAT evidence file does not cross clients", () => {
  afterEach(async () => {
    await unmountPage();
    resetHarness();
  });

  it("starts clean for the next client and when the same client is reopened", async () => {
    await setup();
    await openClient("Alpha Trading");
    await pickFile();
    expect(document.body.textContent).toContain("client-one-receipt.pdf");
    await closeDialog();

    await openClient("Beta Trading");
    expect(document.body.textContent).not.toContain("client-one-receipt.pdf");
    await act(async () => logButton()!.click());
    await flush(50);
    const calls = scanCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("wp-2");
    const attachment = (calls[0].body as any).attachment;
    expect(attachment.fileDataBase64).toBeUndefined();
    expect(attachment.fileName).not.toContain("client-one-receipt");
    await closeDialog();

    await openClient("Alpha Trading");
    expect(document.body.textContent).not.toContain("client-one-receipt.pdf");
  }, 60_000);

  it("sends an upload still running at close to the first client's workpaper only", async () => {
    await setup();
    await openClient("Alpha Trading");
    await pickFile();
    await act(async () => logButton()!.click());
    await closeDialog();
    await openClient("Beta Trading");
    await flush(100);
    const calls = scanCalls();
    expect(calls.length).toBe(1);
    expect(calls[0].url).toContain("wp-1");
    expect(document.body.textContent).not.toContain("client-one-receipt.pdf");
  }, 60_000);
});
