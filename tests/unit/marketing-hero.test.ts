// @vitest-environment jsdom
/** Homepage hero package: hero + CTAs, live stage final frame, trust chips, announcement bar. */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SAMPLE } from "../../client/src/components/marketing/sample";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});
beforeEach(() => {
  window.sessionStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const SECTIONS = {
  Hero: async () => (await import("../../client/src/components/marketing/phase/home/Hero")).Hero,
  TrustChips: async () =>
    (await import("../../client/src/components/marketing/phase/home/TrustChips")).TrustChips,
  AnnouncementBar: async () =>
    (await import("../../client/src/components/marketing/phase/home/AnnouncementBar"))
      .AnnouncementBar,
};

async function renderSection(name: keyof typeof SECTIONS, locale: "en" | "ar") {
  const Section = await SECTIONS[name]();
  await act(async () => root.render(createElement(Section, { base: `/${locale}`, locale })));
  if (name === "Hero") {
    await vi.waitFor(
      async () => {
        await flush();
        expect(container.querySelector('[data-testid="hero-stage"]')).not.toBeNull();
      },
      { timeout: 3000 }
    );
  }
  await flush();
}

describe("Hero", () => {
  it.each([
    ["en", "From daily receipts to reviewed books."],
    ["ar", "من الإيصالات اليومية إلى دفاتر مُراجعة."],
  ] as const)("renders the h1 and the CTAs in %s", async (locale, title) => {
    await renderSection("Hero", locale);
    expect(container.querySelector("h1")?.textContent).toBe(title);
    const { trialSignupPath } =
      await import("../../client/src/components/marketing/phase/route-content");
    expect(container.querySelector('[data-testid="button-hero-start"]')?.getAttribute("href")).toBe(
      trialSignupPath
    );
    expect(container.querySelector('a[href="#tour"]')).not.toBeNull();
    expect(container.querySelector('a[href="/demo"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="button-hero-demo"]')?.getAttribute("href")).toBe(
      `/${locale}/book-demo`
    );
  });

  it("shows the static final frame without IntersectionObserver", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    await renderSection("Hero", "en");
    const stage = container.querySelector('[data-testid="hero-stage"]');
    expect(stage?.getAttribute("role")).toBe("img");
    expect(stage?.getAttribute("data-animated")).toBe("false");
    expect(stage?.querySelector("a, button, input, [tabindex]")).toBeNull();
    const shown = stage?.textContent ?? "";
    expect(shown).toContain("Delivered");
    expect(shown).toContain("Sample data");
    expect(shown).toContain("11,100.00");
  });

  it("shows the final frame under prefers-reduced-motion", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
    );
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        disconnect() {}
      }
    );
    await renderSection("Hero", "ar");
    const stage = container.querySelector('[data-testid="hero-stage"]');
    expect(stage?.getAttribute("dir")).toBe("rtl");
    expect(stage?.getAttribute("data-animated")).toBe("false");
    expect(stage?.textContent).toContain("تم التسليم");
    expect(stage?.textContent).toContain("11,100.00");
  });
});

describe("hero depth layer", () => {
  it.each([
    ["en", "Accounting software for the UAE"],
    ["ar", "برنامج محاسبة لدولة الإمارات"],
  ] as const)("shows the eyebrow from the locale file in %s", async (locale, eyebrow) => {
    await renderSection("Hero", locale);
    expect(container.querySelector(".mz-hero-eyebrow")?.textContent).toBe(eyebrow);
    // The eyebrow sits before the h1, which stays the only level-one heading.
    expect(container.querySelectorAll("h1")).toHaveLength(1);
  });

  it("keeps the aurora and the floating chips out of the accessibility tree", async () => {
    await renderSection("Hero", "ar");
    expect(container.querySelector(".mz-hero-aurora")?.getAttribute("aria-hidden")).toBe("true");
    const chips = container.querySelector(".mz-stage-chips");
    expect(chips?.getAttribute("aria-hidden")).toBe("true");
    expect(chips?.getAttribute("dir")).toBe("rtl");
    expect(chips?.querySelectorAll(".mz-stage-chip")).toHaveLength(3);
    expect(chips?.querySelector("a, button, [tabindex]")).toBeNull();
    expect(chips?.textContent).toContain("تم التسليم");
  });

  it("does not float or tilt without motion support", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    await renderSection("Hero", "en");
    const hero = container.querySelector<HTMLElement>(".mz-hero")!;
    expect(container.querySelector(".mz-stage-wrap")?.getAttribute("data-float")).toBe("false");
    await act(async () => {
      hero.dispatchEvent(new MouseEvent("pointermove", { clientX: 40, clientY: 40 }));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(hero.style.getPropertyValue("--mz-px")).toBe("");
  });

  it("maps the pointer to -1..1 from the centre of the stage, clamped", async () => {
    const { tiltFromPointer } =
      await import("../../client/src/components/marketing/phase/home/hero/tilt");
    const rect = { left: 100, top: 50, width: 400, height: 200 };
    expect(tiltFromPointer(rect, 300, 150)).toEqual({ x: 0, y: 0 });
    expect(tiltFromPointer(rect, 100, 50)).toEqual({ x: -1, y: -1 });
    expect(tiltFromPointer(rect, 500, 250)).toEqual({ x: 1, y: 1 });
    expect(tiltFromPointer(rect, 400, 100)).toEqual({ x: 0.5, y: -0.5 });
    expect(tiltFromPointer(rect, 9000, -9000)).toEqual({ x: 1, y: -1 });
    expect(tiltFromPointer({ left: 0, top: 0, width: 0, height: 0 }, 5, 5)).toEqual({ x: 0, y: 0 });
  });
});

describe("hero model", () => {
  it("VAT on the sample invoice is exactly 5% of the net, in integer fils", async () => {
    const { INVOICE, vatOnNet, formatFils, RECEIPT } =
      await import("../../client/src/components/marketing/phase/home/hero/model");
    expect(INVOICE.vatFils).toBe(vatOnNet(INVOICE.netFils));
    expect(INVOICE.vatFils * 20).toBe(INVOICE.netFils);
    expect(Number.isInteger(INVOICE.vatFils)).toBe(true);
    expect(
      INVOICE.lines.reduce((sum: number, line: { netFils: number }) => sum + line.netFils, 0)
    ).toBe(INVOICE.netFils);
    expect(INVOICE.totalFils).toBe(SAMPLE.invoices[0].total * 100);
    expect(formatFils(INVOICE.totalFils)).toBe("19,425.00");
    expect(RECEIPT.vatFils).toBe(6000);
  });
});

describe("TrustChips", () => {
  it("renders six chips in English", async () => {
    await renderSection("TrustChips", "en");
    const chips = [...container.querySelectorAll(".mz-chip")].map((el) => el.textContent);
    expect(chips).toEqual([
      "Prices in AED",
      "English + Arabic invoices",
      "VAT 201 ready for EmaraTax",
      "PINT AE e-invoicing",
      "WPS payroll file",
      "No card to try",
    ]);
  });

  it("renders six chips in Arabic", async () => {
    await renderSection("TrustChips", "ar");
    const chips = [...container.querySelectorAll(".mz-chip")].map((el) => el.textContent ?? "");
    expect(chips).toHaveLength(6);
    expect(chips[0]).toBe("الأسعار بالدرهم");
    for (const chip of chips) expect(chip).toMatch(/[؀-ۿ]/);
  });
});

describe("AnnouncementBar", () => {
  it("links to the e-invoicing guide and stays hidden once dismissed", async () => {
    await renderSection("AnnouncementBar", "en");
    const bar = container.querySelector('[data-testid="section-announcement"]');
    expect(bar?.getAttribute("aria-label")).toBe("Announcement");
    expect(bar?.querySelector("a")?.getAttribute("href")).toBe("/en/uae-e-invoicing");
    const button = container.querySelector("button");
    expect(button?.getAttribute("aria-label")).toBe("Dismiss announcement");
    await act(async () => button?.click());
    expect(container.querySelector('[data-testid="section-announcement"]')).toBeNull();
    expect(window.sessionStorage.getItem("mz-announcement-dismissed")).toBe("1");
  });

  it("starts hidden when it was dismissed earlier in the session", async () => {
    window.sessionStorage.setItem("mz-announcement-dismissed", "1");
    await renderSection("AnnouncementBar", "en");
    expect(container.querySelector('[data-testid="section-announcement"]')).toBeNull();
  });
});
