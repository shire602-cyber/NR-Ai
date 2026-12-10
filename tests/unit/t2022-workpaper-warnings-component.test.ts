// @vitest-environment jsdom
/**
 * T-2022: the shared WorkpaperWarnings banner used by the company panel and the firm VAT
 * workspace dialog. English shows the server sentence, Arabic the serverErrors catalog copy.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { WorkpaperWarnings } from "../../client/src/components/vat/WorkpaperWarnings";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENGLISH = "Explicit import recovery rows turn off the automatic Box 13 mirror.";
const warnings = [{ code: "IMPORT_RECOVERY_MIRROR_OFF", message: ENGLISH }];
let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
}, 60_000);

beforeEach(() => {
  useI18n.getState().setLocale("en");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const mount = async (w?: typeof warnings) => {
  await act(async () => {
    root.render(createElement(WorkpaperWarnings, { warnings: w }));
  });
  for (let i = 0; i < 20; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
};
const banner = () =>
  container.querySelector('[data-testid="vat-workpaper-warning-IMPORT_RECOVERY_MIRROR_OFF"]');

describe("WorkpaperWarnings", () => {
  it("shows the server message in English, alert on the inner element", async () => {
    await mount(warnings);
    expect(banner()?.textContent).toBe(ENGLISH);
    expect(banner()?.getAttribute("role")).toBeNull();
    expect(banner()?.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("shows the catalog Arabic copy in Arabic mode", async () => {
    useI18n.getState().setLocale("ar");
    await mount(warnings);
    const text = banner()?.textContent ?? "";
    expect(text).toContain("الخانة 13");
    expect(text).not.toContain("Explicit");
  });

  it("renders nothing without warnings", async () => {
    await mount([]);
    expect(container.innerHTML).toBe("");
    await mount(undefined);
    expect(container.innerHTML).toBe("");
  });
});
