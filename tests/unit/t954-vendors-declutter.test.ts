// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import {
  COMPANY_ID,
  buttonByText,
  byTestId,
  click,
  flush,
  flushUntil,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  type,
  unmountPage,
} from "./helpers/form-harness";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());
vi.mock("../../client/src/hooks/useSubscription", () => ({
  useSubscription: () => ({
    subscription: null,
    usage: null,
    limits: null,
    tierName: "enterprise",
    isFreeTier: false,
    canAccess: () => true,
    getRequiredTier: () => "starter",
    isLoading: false,
  }),
}));

const loadVendors = async () => (await import("../../client/src/pages/Vendors")).default;
const loadDialog = async () =>
  (await import("../../client/src/components/vendors/NewVendorDialog")).default;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const C = `/api/companies/${COMPANY_ID}`;

beforeAll(async () => {
  await loadLocale("en");
  await loadLocale("ar");
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (Element.prototype as { scrollIntoView?: () => void }).scrollIntoView ??= () => {};
  (Element.prototype as { hasPointerCapture?: () => boolean }).hasPointerCapture ??= () => false;
  (Element.prototype as { releasePointerCapture?: () => void }).releasePointerCapture ??= () => {};
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  await loadVendors();
  await loadDialog();
}, 120_000);

beforeEach(() => {
  resetHarness();
  useI18n.setState({ locale: "en" });
});

afterEach(async () => {
  await unmountPage();
  useI18n.setState({ locale: "en" });
});

function getMoreDetailsTrigger(label = /more details/i): HTMLButtonElement {
  const dialog = byTestId("dialog-vendor-form");
  expect(dialog).not.toBeNull();
  const trigger = buttonByText(label, dialog!) as HTMLButtonElement | null;
  expect(trigger).not.toBeNull();
  return trigger!;
}

function getControlledRegion(trigger: HTMLButtonElement): HTMLElement {
  const regionId = trigger.getAttribute("aria-controls");
  expect(regionId).toBeTruthy();
  const region = document.getElementById(regionId!);
  expect(region).not.toBeNull();
  return region!;
}

async function openAgingTab() {
  const tab = [...document.querySelectorAll('[role="tab"]')].find(
    (el) => el.textContent === "Payables aging"
  );
  expect(tab).toBeTruthy();
  await act(async () => {
    tab!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  });
  await flush();
}

describe("T-954 Vendors declutter", () => {
  it("shows the concise supplier subtitle in English and Arabic", async () => {
    setFixtures({ [`${C}/vendors`]: [], [`${C}/vendors/aging`]: null });
    await renderPage(await loadVendors());
    expect(document.body.textContent).toContain(
      "Your suppliers, their payment details and what you owe them."
    );

    await act(async () => useI18n.setState({ locale: "ar" }));
    await flush();
    expect(document.body.textContent).toContain(
      "مورّدوك وبيانات الدفع الخاصة بهم وما تدين به لهم."
    );
  });

  it("renders the payables-aging footer as one sentence in a single span", async () => {
    setFixtures({
      [`${C}/vendors`]: [],
      [`${C}/vendors/aging`]: {
        vendors: [{ vendorId: "v-1", name: "Gulf Supplies LLC", total: 100 }],
        unappliedCredits: 25,
        reconciliation: { glBalance: 100, agingTotal: 100, difference: 0, isReconciled: true },
      },
    });
    await renderPage(await loadVendors());
    await openAgingTab();

    const okSpan = document.querySelector("span.text-success");
    expect(okSpan).not.toBeNull();
    expect(
      [...(okSpan!.parentElement?.children ?? [])].filter((el) => el.tagName === "SPAN")
    ).toHaveLength(1);
    expect(okSpan!.textContent).toContain("Unapplied supplier credits:");
    expect(okSpan!.textContent).toContain(". Reconciled to GL 2010.");

    await unmountPage();
    resetHarness();
    setFixtures({
      [`${C}/vendors`]: [],
      [`${C}/vendors/aging`]: {
        vendors: [{ vendorId: "v-1", name: "Gulf Supplies LLC", total: 100 }],
        unappliedCredits: 25,
        reconciliation: { glBalance: 115, agingTotal: 100, difference: 15, isReconciled: false },
      },
    });
    await renderPage(await loadVendors());
    await openAgingTab();

    const warnSpan = document.querySelector("span.text-warning");
    expect(warnSpan).not.toBeNull();
    expect(
      [...(warnSpan!.parentElement?.children ?? [])].filter((el) => el.tagName === "SPAN")
    ).toHaveLength(1);
    expect(warnSpan!.textContent).toContain("Unapplied supplier credits:");
    expect(warnSpan!.textContent).toContain(". Difference to GL 2010:");
  });

  it("opens NewVendorDialog lazily with More details collapsed and IBAN, Bank and Arabic name inside it", async () => {
    setFixtures({ [`${C}/vendors`]: [], [`${C}/vendors/aging`]: null });
    await renderPage(await loadVendors());

    await click(buttonByText(/^\s*new supplier\s*$/i));
    await flushUntil(() => byTestId("dialog-vendor-form") !== null);

    const trigger = getMoreDetailsTrigger();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    const region = getControlledRegion(trigger);
    expect(region.hidden).toBe(true);

    const iban = document.getElementById("vendor-iban");
    const bank = document.getElementById("vendor-bank_name");
    const nameAr = document.getElementById("vendor-name_ar");
    expect(iban).not.toBeNull();
    expect(bank).not.toBeNull();
    expect(nameAr).not.toBeNull();
    expect(region.contains(iban)).toBe(true);
    expect(region.contains(bank)).toBe(true);
    expect(region.contains(nameAr)).toBe(true);

    // Primary fields stay outside the collapsed disclosure.
    expect(region.contains(document.getElementById("vendor-name"))).toBe(false);
    expect(region.contains(document.getElementById("vendor-trn"))).toBe(false);
    expect(region.contains(document.getElementById("vendor-email"))).toBe(false);
    expect(region.contains(document.getElementById("vendor-phone"))).toBe(false);
  });

  it("expands More details on click to show IBAN, Bank and Arabic name", async () => {
    setFixtures({ [`${C}/vendors`]: [], [`${C}/vendors/aging`]: null });
    await renderPage(await loadVendors());

    await click(buttonByText(/^\s*new supplier\s*$/i));
    await flushUntil(() => byTestId("dialog-vendor-form") !== null);

    const trigger = getMoreDetailsTrigger();
    const region = getControlledRegion(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(region.hidden).toBe(true);

    await click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(region.hidden).toBe(false);
    expect(region.contains(document.getElementById("vendor-iban"))).toBe(true);
    expect(region.contains(document.getElementById("vendor-bank_name"))).toBe(true);
    expect(region.contains(document.getElementById("vendor-name_ar"))).toBe(true);
  });

  it("latches More details open when a value is typed into vendor-bank_name", async () => {
    await renderPage(await loadDialog(), {
      open: true,
      onOpenChange: () => {},
      companyId: COMPANY_ID,
      onSaved: () => {},
      labels: { title: "New supplier", name: "Name", email: "Email", currency: "Currency" },
    });
    await flushUntil(() => byTestId("dialog-vendor-form") !== null);

    const trigger = getMoreDetailsTrigger();
    const region = getControlledRegion(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(region.hidden).toBe(true);

    await type(document.getElementById("vendor-bank_name"), "Emirates NBD");
    await flush();

    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(region.hidden).toBe(false);

    await act(async () => useI18n.setState({ locale: "ar" }));
    await flush();
    const arTrigger = getMoreDetailsTrigger(/تفاصيل إضافية/);
    expect(arTrigger.getAttribute("aria-expanded")).toBe("true");
  });
});
