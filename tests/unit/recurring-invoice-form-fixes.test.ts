// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { editNextRunDate } from "../../client/src/lib/recurring-schedule";
import {
  COMPANY_ID,
  apiCalls,
  buttonByText,
  byTestId,
  click,
  pickOption,
  flushUntil,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  submit,
  type,
  unmountPage,
} from "./helpers/form-harness";
import RecurringInvoices from "../../client/src/pages/RecurringInvoices";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());

describe("T-574 editNextRunDate", () => {
  it("never rewinds a template that has generated invoices", () => {
    expect(
      editNextRunDate({
        totalGenerated: 10,
        previousStartDate: "2026-01-01T00:00:00.000Z",
        newStartDate: "2026-01-01",
      })
    ).toEqual({});
    expect(
      editNextRunDate({
        totalGenerated: 10,
        previousStartDate: "2026-01-01",
        newStartDate: "2026-03-01",
      })
    ).toEqual({});
  });

  it("sends nextRunDate only when a never-run template moves its start date", () => {
    expect(
      editNextRunDate({
        totalGenerated: 0,
        previousStartDate: "2026-12-01",
        newStartDate: "2026-12-15",
      })
    ).toEqual({ nextRunDate: "2026-12-15" });
    expect(
      editNextRunDate({
        totalGenerated: 0,
        previousStartDate: "2026-12-01",
        newStartDate: "2026-12-01",
      })
    ).toEqual({});
  });
});

describe("T-574 recurring invoice editor", () => {
  afterEach(async () => {
    await unmountPage();
    resetHarness();
    vi.unstubAllGlobals();
  });

  const fixture = {
    id: "schedule-1",
    customerName: "Al Noor Trading",
    currency: "AED",
    frequency: "monthly",
    startDate: "2026-01-01T00:00:00.000Z",
    nextRunDate: "2026-12-01T00:00:00.000Z",
    linesJson: JSON.stringify([
      { description: "Retainer", quantity: 1, unitPrice: 100, vatRate: 0.05 },
    ]),
    totalGenerated: 10,
    isActive: true,
    autoIssue: true,
    autoSend: false,
    sendToEmail: null,
  };

  it("shows auto-issue checked on a new template", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    setFixtures({ [`/api/companies/${COMPANY_ID}/recurring-invoices`]: [fixture] });
    await renderPage(RecurringInvoices);
    await click(buttonByText(/new|جديد/i));
    const box = byTestId("checkbox-recurring-auto-issue") as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect((byTestId("checkbox-recurring-auto-send") as HTMLInputElement).checked).toBe(false);
  });

  it("does not send nextRunDate when editing a running template", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    setFixtures({ [`/api/companies/${COMPANY_ID}/recurring-invoices`]: [fixture] });
    await renderPage(RecurringInvoices);
    const edit = document.querySelector<HTMLElement>("button[aria-label]:not([data-testid])");
    const editBtn =
      [...document.querySelectorAll("button")].find((b) =>
        /edit|تعديل/i.test(`${b.textContent} ${b.getAttribute("aria-label")}`)
      ) ?? edit;
    await click(editBtn);
    await submit(document.querySelector('[data-testid="button-submit-recurring"]'));
    await flushUntil(() => apiCalls("PATCH").length > 0);
    const call = apiCalls("PATCH")[0] as {
      body?: Record<string, unknown>;
      data?: Record<string, unknown>;
    };
    const body = (call.body ?? call.data) as Record<string, unknown>;
    expect(body.startDate).toBe("2026-01-01");
    expect("nextRunDate" in body).toBe(false);
  });

  describe("contact link payload", () => {
    const contacts = [
      { id: "contact-a", name: "Contact A LLC", trnNumber: "100000000000001", email: null },
      { id: "contact-b", name: "Contact B LLC", trnNumber: "100000000000002", email: null },
    ];
    const bodyOf = (call: unknown) =>
      ((call as { body?: Record<string, unknown>; data?: Record<string, unknown> }).body ??
        (call as { data?: Record<string, unknown> }).data) as Record<string, unknown>;

    it("creates with the picked contact, then PATCH changes it and clears it to null", async () => {
      Element.prototype.scrollIntoView ??= () => undefined;
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      setFixtures({
        [`/api/companies/${COMPANY_ID}/recurring-invoices`]: [
          { ...fixture, contactId: "contact-a", totalGenerated: 0 },
        ],
        [`/api/companies/${COMPANY_ID}/customer-contacts`]: contacts,
      });
      await renderPage(RecurringInvoices);

      // Create with a contact.
      await click(buttonByText(/new|جديد/i));
      await flushUntil(() => !!byTestId("select-recurring-contact"));
      await pickOption(byTestId("select-recurring-contact"), "Contact A LLC");
      const named = (n: string) => document.querySelector<HTMLInputElement>(`[name="${n}"]`);
      await type(named("lines.0.description"), "Monthly retainer");
      await type(named("lines.0.quantity"), "1");
      await type(named("lines.0.unitPrice"), "4500");
      await submit(byTestId("button-submit-recurring"));
      await flushUntil(() => apiCalls("POST").length > 0);
      expect(bodyOf(apiCalls("POST")[0]).contactId).toBe("contact-a");

      // Edit: change to another contact.
      const openEdit = async () => {
        await flushUntil(() => !byTestId("button-submit-recurring"));
        const editBtn = [...document.querySelectorAll("button")].find((b) =>
          /edit|تعديل/i.test(`${b.textContent} ${b.getAttribute("aria-label")}`)
        );
        await click(editBtn ?? null);
        await flushUntil(() => !!byTestId("select-recurring-contact"));
      };
      await openEdit();
      await pickOption(byTestId("select-recurring-contact"), "Contact B LLC");
      await submit(byTestId("button-submit-recurring"));
      await flushUntil(() => apiCalls("PATCH").length > 0);
      expect(bodyOf(apiCalls("PATCH")[0]).contactId).toBe("contact-b");

      // Edit again: clear the contact.
      await openEdit();
      await pickOption(byTestId("select-recurring-contact"), /no linked contact/i);
      await submit(byTestId("button-submit-recurring"));
      await flushUntil(() => apiCalls("PATCH").length > 1);
      const cleared = bodyOf(apiCalls("PATCH")[1]);
      expect("contactId" in cleared).toBe(true);
      expect(cleared.contactId).toBeNull();
    });
  });
});
