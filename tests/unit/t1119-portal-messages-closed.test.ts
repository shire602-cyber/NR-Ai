// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { PortalAccountScope } from "../../client/src/lib/portal-scope";
import PortalMessages from "../../client/src/pages/portal/PortalMessages";

vi.mock("../../client/src/lib/queryClient", async (orig) => ({
  ...(await orig<typeof import("../../client/src/lib/queryClient")>()),
  portalQuery: (url: string) => ({
    queryKey: ["portal-messages", url],
    queryFn: async () => [
      {
        id: "m1",
        subject: "Hello",
        content: "Earlier note",
        createdAt: "2026-01-02T10:00:00Z",
        isRead: true,
      },
    ],
  }),
}));

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});
afterEach(() => {
  document.body.innerHTML = "";
});

describe("[T-1119] portal messages are read-only", () => {
  for (const [locale, text] of [
    ["en", "Please contact your supplier by email or phone"],
    ["ar", "يرجى التواصل مع مورّدك عبر البريد الإلكتروني أو الهاتف"],
  ] as const) {
    it(`shows old messages, no composer, and the contact line (${locale})`, async () => {
      useI18n.getState().setLocale(locale);
      const node = document.createElement("div");
      document.body.append(node);
      const root = createRoot(node);
      await act(async () => {
        root.render(
          createElement(QueryClientProvider, {
            client: new QueryClient(),
            children: createElement(PortalAccountScope.Provider, {
              value: "acc1",
              children: createElement(PortalMessages),
            }),
          })
        );
      });
      await vi.waitFor(() => expect(node.textContent).toContain("Earlier note"));
      expect(node.textContent).toContain(text);
      expect(node.querySelector("textarea")).toBeNull();
      expect(node.querySelector('[data-testid="button-portal-send"]')).toBeNull();
      await act(async () => root.unmount());
    });
  }
});
