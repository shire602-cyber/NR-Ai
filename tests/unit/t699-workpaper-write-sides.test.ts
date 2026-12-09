/**
 * T-699: every write route of the firm VAT workspace router declares its maker-checker side.
 * A write that is not declared is refused (fail closed), never defaulted to the maker side.
 */
import { describe, expect, it } from "vitest";
import {
  registerFirmVatWorkspaceRoutes,
  WORKPAPER_WRITE_ROUTES,
  workpaperRequestSide,
} from "../../server/routes/firm-vat-workspace.routes";

type Layer = { route?: { path: string; methods: Record<string, boolean> } };

function registeredWriteRoutes(): Array<{ method: string; path: string }> {
  let router: { stack: Layer[] } | undefined;
  registerFirmVatWorkspaceRoutes({
    use: (_path: string, r: { stack: Layer[] }) => {
      router = r;
    },
  } as never);
  const out: Array<{ method: string; path: string }> = [];
  for (const layer of router!.stack) {
    if (!layer.route) continue;
    for (const method of Object.keys(layer.route.methods)) {
      if (method !== "get" && method !== "head" && method !== "options") {
        out.push({ method, path: layer.route.path });
      }
    }
  }
  return out;
}

describe("T-699 firm VAT workpaper write routes declare a side", () => {
  it("every registered write route is declared, and every declaration is registered", () => {
    const registered = registeredWriteRoutes();
    expect(registered.length).toBeGreaterThan(5);
    const key = (r: { method: string; path: string }) => `${r.method} ${r.path}`;
    expect(registered.map(key).sort()).toEqual(WORKPAPER_WRITE_ROUTES.map(key).sort());
  });

  it("an undeclared write route is refused, not defaulted to the maker side", () => {
    expect(workpaperRequestSide("POST", "/abc/something-new")).toBe("undeclared");
    expect(workpaperRequestSide("DELETE", "/abc")).toBe("undeclared");
    expect(workpaperRequestSide("PUT", "/abc/rows")).toBe("undeclared");
    expect(workpaperRequestSide("POST", "/abc/rows/r1/extra/deep")).toBe("undeclared");
  });

  it("declared writes resolve to their side; reads need none; matching ignores case", () => {
    expect(workpaperRequestSide("GET", "/abc/anything")).toBeNull();
    expect(workpaperRequestSide("POST", "/")).toBe("prepare");
    expect(workpaperRequestSide("POST", "/abc/rows/bulk")).toBe("prepare");
    expect(workpaperRequestSide("POST", "/abc/rows/bulk-status")).toBe("prepare");
    expect(workpaperRequestSide("DELETE", "/abc/rows/r1")).toBe("prepare");
    expect(workpaperRequestSide("POST", "/abc/Generate-Return/")).toBe("review");
    expect(workpaperRequestSide("PATCH", "/abc/STATUS")).toBe("transition");
  });
});
