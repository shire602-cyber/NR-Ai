import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";

// Radix portals render nothing on the server, so the sheet is replaced by plain wrappers.
vi.mock("@/components/ui/sheet", () => {
  const Pass = ({ children }: { children?: unknown }) =>
    createElement("div", null, children as never);
  return {
    Sheet: Pass,
    SheetContent: Pass,
    SheetDescription: Pass,
    SheetFooter: Pass,
    SheetHeader: Pass,
    SheetTitle: Pass,
  };
});

import { AccountDrawer } from "../../client/src/components/accounts/AccountDrawer";

const acct = (over: Record<string, unknown>) =>
  ({
    id: "x",
    companyId: "c1",
    code: "1000",
    nameEn: "Cash",
    nameAr: null,
    type: "asset",
    subType: null,
    parentId: null,
    description: null,
    isActive: true,
    isSystem: false,
    ...over,
  }) as never;

describe("account drawer parent field", () => {
  it("shows the parent of a sub-account without opening More details", async () => {
    await loadLocale("en");
    useI18n.getState().setLocale("en");
    const parent = acct({ id: "p1", code: "1100", nameEn: "Bank accounts" });
    const child = acct({ id: "c2", code: "1110", nameEn: "Main bank", parentId: "p1" });
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        createElement(AccountDrawer, {
          open: true,
          onOpenChange: () => {},
          companyId: "c1",
          accounts: [parent, child],
          account: child,
        })
      )
    );
    expect(html).toContain('data-testid="select-account-parent"');
    // The code suggestion is derived from the parent, so it proves the parent is wired up.
    expect(html).toContain("Use 1101");
    expect(html).toContain('id="account-parent-help"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('data-testid="input-account-name-ar"');
  });
});
