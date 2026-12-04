import { describe, expect, it, vi } from "vitest";
import {
  applyRouteAnnouncement,
  buildRouteTitle,
  type AnnouncerDocument,
} from "../../client/src/hooks/useRouteAnnouncer";
import { MARKETING_BRAND } from "../../shared/marketing-brand";

type FakeEl = {
  textContent: string;
  setAttribute: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  querySelector: (selector: string) => FakeEl | null;
};

function makeEl(text: string, query: (selector: string) => FakeEl | null): FakeEl {
  return { textContent: text, setAttribute: vi.fn(), focus: vi.fn(), querySelector: query };
}

function fakeDoc(h1Text: string | null) {
  const heading = h1Text === null ? null : makeEl(h1Text, () => null);
  const main = makeEl("", (selector) => (selector === "h1" ? heading : null));
  const doc: AnnouncerDocument = {
    title: "static",
    getElementById: (id: string) => (id === "main-content" ? main : null),
  };
  return { doc, heading, main };
}

describe("buildRouteTitle", () => {
  it("joins heading and brand", () => {
    expect(buildRouteTitle("Invoices", "brand")).toBe("Invoices | brand");
  });
  it("uses the brand alone without heading text", () => {
    expect(buildRouteTitle("  ", "brand")).toBe("brand");
    expect(buildRouteTitle(null, "brand")).toBe("brand");
  });
});

describe("applyRouteAnnouncement", () => {
  it("titles the page from the h1 and focuses it after navigation", () => {
    const { doc, heading, main } = fakeDoc("Invoices");
    const result = applyRouteAnnouncement(doc, "brand", false);
    expect(doc.title).toBe("Invoices | brand");
    expect(result.focused).toBe(true);
    expect(heading!.setAttribute).toHaveBeenCalledWith("tabindex", "-1");
    expect(heading!.focus).toHaveBeenCalled();
    expect(main.focus).not.toHaveBeenCalled();
  });

  it("uses the Arabic heading with the Arabic brand", () => {
    const { doc } = fakeDoc("الفواتير");
    applyRouteAnnouncement(doc, MARKETING_BRAND.name.ar, false);
    expect(doc.title).toBe(`الفواتير | ${MARKETING_BRAND.name.ar}`);
  });

  it("falls back to the brand and focuses main when there is no h1", () => {
    const { doc, main } = fakeDoc(null);
    const result = applyRouteAnnouncement(doc, "brand", false);
    expect(doc.title).toBe("brand");
    expect(result.focused).toBe(true);
    expect(main.focus).toHaveBeenCalled();
  });

  it("does not move focus on first load", () => {
    const { doc, heading, main } = fakeDoc("Invoices");
    const result = applyRouteAnnouncement(doc, "brand", true);
    expect(doc.title).toBe("Invoices | brand");
    expect(result.focused).toBe(false);
    expect(heading!.focus).not.toHaveBeenCalled();
    expect(main.focus).not.toHaveBeenCalled();
  });
});
