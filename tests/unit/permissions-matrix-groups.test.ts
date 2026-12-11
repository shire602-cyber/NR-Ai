// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, describe, expect, it } from "vitest";
import PermissionsMatrixDialog from "@/components/team/PermissionsMatrixDialog";
import { loadLocale, useI18n } from "@/lib/i18n";
import { PERMISSIONS } from "@shared/permissions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

describe("PermissionsMatrixDialog grouping (T-974)", () => {
  for (const locale of ["en", "ar"] as const) {
    it(`shows every listed permission once under four headings (${locale})`, () => {
      useI18n.getState().setLocale(locale);
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      act(() =>
        root.render(createElement(PermissionsMatrixDialog, { open: true, onOpenChange: () => {} }))
      );
      const rows = Array.from(document.body.querySelectorAll("tbody tr"));
      const headings = rows.filter((r) => r.children.length === 1);
      const permissionRows = rows.filter((r) => r.children.length > 1);
      expect(headings).toHaveLength(4);
      // company.delete has no route (T-1119), so the matrix hides it.
      expect(permissionRows).toHaveLength(PERMISSIONS.length - 1);
      act(() => root.unmount());
      container.remove();
      document.body.innerHTML = "";
    });
  }
});
