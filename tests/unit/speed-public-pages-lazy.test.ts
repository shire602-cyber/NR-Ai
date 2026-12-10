// @vitest-environment jsdom
/**
 * Secondary marketing pages (Forms, LaunchPages, PricingPage) load lazily in PhaseSite so visits
 * to the homepage do not download them, and hash links still scroll once the lazy body mounts.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const loads = vi.hoisted(() => ({ forms: 0, launch: 0, pricing: 0 }));

vi.mock("../../client/src/components/marketing/phase/Forms", () => {
  loads.forms += 1;
  return vi.importActual<typeof import("../../client/src/components/marketing/phase/Forms")>(
    "../../client/src/components/marketing/phase/Forms"
  );
});

vi.mock("../../client/src/components/marketing/phase/LaunchPages", () => {
  loads.launch += 1;
  return vi.importActual<typeof import("../../client/src/components/marketing/phase/LaunchPages")>(
    "../../client/src/components/marketing/phase/LaunchPages"
  );
});

vi.mock("../../client/src/components/marketing/phase/pages/PricingPage", () => {
  loads.pricing += 1;
  return vi.importActual<
    typeof import("../../client/src/components/marketing/phase/pages/PricingPage")
  >("../../client/src/components/marketing/phase/pages/PricingPage");
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.history.replaceState(null, "", "/");
});

/** Render the marketing site at `path` and wait for the ready selector. */
async function renderAt(path: string, readySelector: string) {
  window.history.replaceState(null, "", path);
  const { default: PhaseSite } =
    await import("../../client/src/components/marketing/phase/PhaseSite");
  await act(async () => root.render(createElement(PhaseSite)));
  await vi.waitFor(
    () => {
      if (!container.querySelector(readySelector)) throw new Error(`waiting for ${readySelector}`);
    },
    { timeout: 20000 }
  );
}

/**
 * Like renderAt, but with a fresh module graph so the lazy page is NOT already resolved (React.lazy
 * caches a resolved import for the life of the module). React and react-dom are re-imported with
 * the graph so PhaseSite and the renderer share one React instance.
 */
async function renderFresh(path: string, readySelector: string) {
  vi.resetModules();
  window.history.replaceState(null, "", path);
  const React = await import("react");
  const { createRoot: freshCreateRoot } = await import("react-dom/client");
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
  const { default: PhaseSite } =
    await import("../../client/src/components/marketing/phase/PhaseSite");
  const freshContainer = document.createElement("div");
  document.body.appendChild(freshContainer);
  const freshRoot = freshCreateRoot(freshContainer);
  let busyAtFirstRender = 0;
  const unmount = () => {
    React.act(() => freshRoot.unmount());
    freshContainer.remove();
  };
  try {
    // Not loaded yet when the render starts: look before any lazy import can resolve.
    React.act(() => freshRoot.render(React.createElement(PhaseSite)));
    busyAtFirstRender = freshContainer.querySelectorAll('[aria-busy="true"]').length;
    await vi.waitFor(
      () => {
        if (!freshContainer.querySelector(readySelector)) {
          throw new Error(`waiting for ${readySelector}`);
        }
      },
      { timeout: 20000 }
    );
  } catch (error) {
    unmount();
    throw error;
  }
  return Object.assign(unmount, { busyAtFirstRender });
}

describe("PhaseSite lazy secondary pages", () => {
  it("renders the homepage without loading forms, launch pages, or pricing", async () => {
    await renderAt("/en", '[data-testid="hero-stage"]');
    expect(loads).toEqual({ forms: 0, launch: 0, pricing: 0 });
  });

  it("shows a placeholder and starts loading pricing before the lazy body mounts", async () => {
    window.history.replaceState(null, "", "/en/pricing");
    const { default: PhaseSite } =
      await import("../../client/src/components/marketing/phase/PhaseSite");
    act(() => root.render(createElement(PhaseSite)));
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    // The module factory runs asynchronously, so wait for the import the render started.
    await vi.waitFor(() => expect(loads.pricing).toBeGreaterThan(0), { timeout: 5000 });
    await vi.waitFor(
      () => {
        if (!container.querySelector('[data-testid="pricing-main-plans"]')) {
          throw new Error('waiting for [data-testid="pricing-main-plans"]');
        }
      },
      { timeout: 20000 }
    );
  });

  it("stops the hash observer after user input", async () => {
    const scrolled: Element[] = [];
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this);
    };
    const lateTarget = document.createElement("div");
    lateTarget.id = "no-such-target";
    let unmount = () => {};
    try {
      unmount = await renderFresh("/en/pricing#no-such-target", '[data-testid="section-pricing"]');
      window.dispatchEvent(new Event("wheel"));
      document.body.appendChild(lateTarget);
      await new Promise((r) => setTimeout(r, 50));
      expect(scrolled).not.toContain(lateTarget);
    } finally {
      unmount();
      lateTarget.remove();
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  it("stops the hash observer after 3000 ms", async () => {
    const scrolled: Element[] = [];
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this);
    };
    const lateTarget = document.createElement("div");
    lateTarget.id = "no-such-target";
    let unmount = () => {};
    try {
      unmount = await renderFresh("/en/pricing#no-such-target", '[data-testid="section-pricing"]');
      await new Promise((r) => setTimeout(r, 3500));
      document.body.appendChild(lateTarget);
      await new Promise((r) => setTimeout(r, 50));
      expect(scrolled).not.toContain(lateTarget);
    } finally {
      unmount();
      lateTarget.remove();
      HTMLElement.prototype.scrollIntoView = original;
    }
  }, 15000);

  it("loads the pricing module when visiting the pricing page", async () => {
    await renderAt("/en/pricing", '[data-testid="pricing-main-plans"]');
    expect(loads.pricing).toBeGreaterThan(0);
  });

  it("loads the forms module when visiting the demo booking page", async () => {
    await renderAt("/en/book-demo", "#phase-main form");
    expect(loads.forms).toBeGreaterThan(0);
  });

  it("loads the launch pages module when visiting the trust page", async () => {
    await renderAt("/en/trust", '[data-testid="trust-facts"]');
    expect(loads.launch).toBeGreaterThan(0);
  });

  it("scrolls to the hash target after the lazy pricing body mounts", async () => {
    const scrolled: Element[] = [];
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this);
    };
    let unmount = () => {};
    try {
      unmount = await renderFresh("/en/pricing#plan-matrix", '[data-testid="plan-matrix"]');
      await vi.waitFor(() => {
        expect(scrolled).toContain(document.getElementById("plan-matrix"));
      });
    } finally {
      unmount();
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  it("reserves no launch-page placeholder on /tools, in both languages", async () => {
    for (const path of ["/en/tools", "/ar/tools", "/en/free-tools"]) {
      const unmount = await renderFresh(path, "#phase-main");
      expect(unmount.busyAtFirstRender, path).toBe(0);
      unmount();
    }
  });
});
