// @vitest-environment jsdom
/**
 * T-814: payroll payment account dropdowns append the GL code after the display name so two
 * accounts that share a name can be told apart, and choosing the second sends its id.
 */
import { act } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  COMPANY_ID,
  apiCalls,
  byTestId,
  click,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  pickOption,
  renderPage,
  resetHarness,
  setFixtures,
  submit,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale } from "../../client/src/lib/i18n";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());

beforeAll(async () => {
  await loadLocale("en");
  (globalThis as any).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (Element.prototype as any).scrollIntoView ??= () => {};
  (Element.prototype as any).hasPointerCapture ??= () => false;
  (Element.prototype as any).releasePointerCapture ??= () => {};
});

afterEach(async () => {
  await unmountPage();
  resetHarness();
});

describe("payroll payment account labels", () => {
  it("tells apart two bank accounts sharing a display name and submits the second account id", async () => {
    setFixtures({
      [`/api/companies/${COMPANY_ID}/payroll/pension-liability`]: {
        funds: [{ fund: "gpssa", accrued: "1500.00", paid: "0.00", outstanding: "1500.00" }],
        totalOutstanding: "1500.00",
      },
      [`/api/companies/${COMPANY_ID}/payroll/pension-payments`]: [],
      [`/api/companies/${COMPANY_ID}/accounts`]: [
        {
          id: "bank-1021",
          code: "1021",
          nameEn: "Bank - Emirates NBD",
          type: "asset",
          subType: "bank",
          isActive: true,
        },
        {
          id: "bank-1022",
          code: "1022",
          nameEn: "Bank - Emirates NBD",
          type: "asset",
          subType: "bank",
          isActive: true,
        },
      ],
    });

    const { PensionTab } = await import("../../client/src/pages/payroll/PensionTab");
    await renderPage(PensionTab, { companyId: COMPANY_ID });
    await click(byTestId("button-pay-pension-gpssa"));
    await flush();

    // Open the payment account dropdown and inspect both options.
    const trigger = document.getElementById("pension-account");
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
      );
    });
    await flush();

    const options = [...document.querySelectorAll('[role="option"]')];
    const labels = options.map((o) => o.textContent?.trim() ?? "");
    expect(labels).toHaveLength(2);
    expect(labels[0]).toContain("Bank - Emirates NBD");
    expect(labels[0]).toContain("1021");
    expect(labels[1]).toContain("Bank - Emirates NBD");
    expect(labels[1]).toContain("1022");
    expect(labels[0]).not.toBe(labels[1]);

    // Select the first option to close the menu cleanly, then pick the second option and submit.
    await click(options[0]);
    await pickOption(trigger, /Bank - Emirates NBD.*1022/);
    await submit(document.querySelector('[role="dialog"] button[type="submit"]'));
    await flush();

    const post = apiCalls("POST").find((c) => c.url.endsWith("/payroll/pension-payments"));
    expect(post).toBeDefined();
    expect((post!.body as { paymentAccountId: string }).paymentAccountId).toBe("bank-1022");
  });

  it("opens the accounting entry popover on click without stealing initial dialog focus", async () => {
    setFixtures({
      [`/api/companies/${COMPANY_ID}/payroll/pension-liability`]: {
        funds: [{ fund: "gpssa", accrued: "1500.00", paid: "0.00", outstanding: "1500.00" }],
        totalOutstanding: "1500.00",
      },
      [`/api/companies/${COMPANY_ID}/payroll/pension-payments`]: [],
      [`/api/companies/${COMPANY_ID}/accounts`]: [
        {
          id: "bank-1021",
          code: "1021",
          nameEn: "Bank - Emirates NBD",
          type: "asset",
          subType: "bank",
          isActive: true,
        },
      ],
    });

    const { PensionTab } = await import("../../client/src/pages/payroll/PensionTab");
    await renderPage(PensionTab, { companyId: COMPANY_ID });
    await click(byTestId("button-pay-pension-gpssa"));
    await flush();

    const infoButton = document.querySelector<HTMLButtonElement>(
      '[role="dialog"] button[aria-label="Accounting entry"]'
    );
    expect(infoButton).not.toBeNull();
    expect(document.activeElement).not.toBe(infoButton);
    expect(document.activeElement?.id).toBe("pension-amount");

    await click(infoButton);
    expect(document.body.textContent).toContain("Dr 2032 Pension payable, Cr the bank account.");
  });
});
