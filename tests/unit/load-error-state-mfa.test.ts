// @vitest-environment jsdom
/**
 * A 403 MFA_ENROLLMENT_REQUIRED means the signed-in user must turn on two-factor authentication;
 * a firm owner cannot fix it, so the load error links to Security settings instead of saying
 * "Ask a firm owner". A plain 403 keeps the access copy.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Router } from "wouter";
import en from "../../client/src/locales/en/firm.json";
import ar from "../../client/src/locales/ar/firm.json";
import { memoryLocation } from "wouter/memory-location";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  act(() => root.unmount());
  container.remove();
  const { useI18n } = await import("../../client/src/lib/i18n");
  act(() => useI18n.getState().setLocale("en"));
});

async function renderError(error: unknown, locale: "en" | "ar", scope?: "firm" | "portal") {
  const { useI18n } = await import("../../client/src/lib/i18n");
  const { LoadErrorState } = await import("../../client/src/components/ui/load-error-state");
  act(() => useI18n.getState().setLocale(locale));
  const { hook } = memoryLocation({ path: "/firm/clients" });
  act(() =>
    root.render(createElement(Router, { hook }, createElement(LoadErrorState, { error, scope })))
  );
}

async function mfaError() {
  const { ApiError } = await import("../../client/src/lib/queryClient");
  return new ApiError("x", 403, { code: "MFA_ENROLLMENT_REQUIRED" });
}

describe("LoadErrorState with MFA_ENROLLMENT_REQUIRED", () => {
  it.each(["en", "ar"] as const)("links to /settings/security in %s", async (locale) => {
    await renderError(await mfaError(), locale);
    const link = container.querySelector("a");
    expect(link?.getAttribute("href")).toBe("/settings/security");
    const cat = locale === "en" ? en : ar;
    expect(link?.textContent).toBe(cat["firm.loadMfaRequiredBody"]);
    expect(container.textContent).not.toContain("Ask a firm owner");
    expect(container.textContent).not.toContain(cat["firm.loadForbiddenBody"]);
  });

  it("does the same in the portal scope", async () => {
    await renderError(await mfaError(), "en", "portal");
    expect(container.querySelector("a")?.getAttribute("href")).toBe("/settings/security");
    expect(container.textContent).not.toContain("Contact your supplier");
  });

  it("keeps the old copy for a plain 403", async () => {
    const { ApiError } = await import("../../client/src/lib/queryClient");
    await renderError(new ApiError("x", 403, { code: "PERMISSION_DENIED" }), "en");
    expect(container.textContent).toContain("Ask a firm owner to give you access.");
    expect(container.querySelector("a")).toBeNull();
  });

  it("loadErrorMessage returns the MFA toast, and the old copy for a plain 403", async () => {
    const { loadErrorMessage } = await import("../../client/src/lib/loadError");
    const { ApiError } = await import("../../client/src/lib/queryClient");
    expect(en["firm.mfaRequiredToast"]).toBeTruthy();
    expect(loadErrorMessage(await mfaError(), en)).toBe(en["firm.mfaRequiredToast"]);
    expect(loadErrorMessage(new ApiError("x", 403), en)).toBe(en["firm.loadForbiddenBody"]);
  });
});
