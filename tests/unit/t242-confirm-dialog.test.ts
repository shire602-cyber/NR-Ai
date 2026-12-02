// @vitest-environment jsdom
/**
 * T-242: switching off e-invoicing asks through the in-app AlertDialog (useConfirm), never the
 * browser's window.confirm. Cancel does not revoke, Confirm sends the revoke; en and ar.
 * (The other migrated sites share the same hook; this pins the behaviour end to end for one.)
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EInvoicingPartnerCard } from "../../client/src/components/einvoice/EInvoicingPartnerCard";
import { loadLocale, t, useI18n } from "../../client/src/lib/i18n";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PARTNER = "/api/companies/c1/einvoice/partner";
const partnerState = {
  partner: {
    provider: "acube",
    displayName: "A-Cube",
    termsUrl: null,
    termsVersion: "1",
    requiresAppointment: true,
  },
  appointment: {
    termsAcceptedAt: "2026-01-01T00:00:00.000Z",
    emarataxConfirmedAt: "2026-01-02T00:00:00.000Z",
    revokedAt: null,
  },
  state: "active",
};
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let revokes: string[];
let confirmSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  revokes = [];
  confirmSpy = vi.fn(() => true);
  vi.stubGlobal("confirm", confirmSpy);
  window.confirm = confirmSpy as unknown as typeof window.confirm;
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = String(input).split("?")[0];
    if (init?.method === "POST") {
      if (url.endsWith("/revoke")) revokes.push(url);
      return json({});
    }
    if (url.endsWith(PARTNER)) return json(partnerState);
    return json({});
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        queryFn: async ({ queryKey }) => (await fetch(queryKey.join("/"))).json(),
      },
    },
  });
});

afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
  vi.unstubAllGlobals();
  act(() => useI18n.getState().setLocale("en"));
});

const until = (assertion: () => void) =>
  vi.waitFor(async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assertion();
  });
const byTestId = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);

async function openConfirm(locale: "en" | "ar") {
  await loadLocale(locale);
  act(() => useI18n.getState().setLocale(locale));
  act(() => {
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(EInvoicingPartnerCard, { companyId: "c1" })
      )
    );
  });
  await until(() => expect(container.querySelector("button")).toBeTruthy());
  const switchOff = Array.from(container.querySelectorAll("button")).find((b) =>
    (b.textContent ?? "").includes("Switch off e-invoicing")
  );
  expect(switchOff).toBeTruthy();
  act(() => switchOff!.click());
  await until(() => expect(document.body.querySelector("[role='alertdialog']")).toBeTruthy());
}

describe.each(["en", "ar"] as const)("T-242 switch off e-invoicing confirm (%s)", (locale) => {
  it("opens the in-app dialog and Cancel does not revoke", async () => {
    await openConfirm(locale);
    const dialog = document.body.querySelector("[role='alertdialog']")!;
    expect(dialog.textContent).toContain(t[locale]["einvoicing.switchOffConfirm"]);
    act(() => byTestId("button-confirm-cancel")!.click());
    await until(() => expect(document.body.querySelector("[role='alertdialog']")).toBeNull());
    expect(revokes).toEqual([]);
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it("Confirm sends the revoke", async () => {
    await openConfirm(locale);
    act(() => byTestId("button-confirm-accept")!.click());
    await until(() => expect(revokes).toEqual([`${PARTNER}/revoke`]));
    expect(confirmSpy).not.toHaveBeenCalled();
  });
});
