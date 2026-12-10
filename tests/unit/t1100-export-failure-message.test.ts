import { afterEach, describe, expect, it, vi } from "vitest";
import { clearCsrfToken } from "../../client/src/lib/csrf";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { exportFailureToast, exportToExcel } from "../../client/src/lib/export";

const sheets = [{ columns: [{ header: "Value", key: "value" }], rows: [{ value: 1 }] }];
const plan402 = {
  message: "Your free trial has ended. Choose and activate a paid plan to make changes.",
  code: "PLAN_REQUIRED",
  messageKey: "forms.serverErrors.PLAN_REQUIRED",
};

afterEach(() => {
  clearCsrfToken();
  vi.unstubAllGlobals();
  useI18n.getState().setLocale("en");
});

async function failWith(locale: "en" | "ar", second: () => Response | Promise<Response>) {
  await loadLocale(locale);
  useI18n.getState().setLocale(locale);
  clearCsrfToken();
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ csrfToken: "t" }))
      .mockImplementationOnce(async () => second())
  );
  const created = vi.spyOn(URL, "createObjectURL");
  const error = await exportToExcel(sheets, "r").then(
    () => null,
    (e: Error) => e
  );
  expect(created).not.toHaveBeenCalled(); // nothing is downloaded on failure
  created.mockRestore();
  return error;
}

describe("T-1100: a refused Excel export says why", () => {
  it("shows the server's plan message in English", async () => {
    const error = await failWith("en", () => Response.json(plan402, { status: 402 }));
    expect(error?.message).toMatch(/paid plan|trial/i);
    expect(exportFailureToast(error).description).toBe(error?.message);
  });

  it("shows the plan message in Arabic", async () => {
    const error = await failWith("ar", () => Response.json(plan402, { status: 402 }));
    expect(error?.message).toMatch(/[؀-ۿ]/);
    expect(error?.message).not.toBe(plan402.message);
  });

  it("falls back to the plain sentence when the body has no message", async () => {
    const en = await failWith("en", () => new Response("<html>", { status: 500 }));
    expect(en?.message).toBe("Couldn't export. Try again.");
    const ar = await failWith("ar", () => new Response("", { status: 502 }));
    expect(ar?.message).toMatch(/[؀-ۿ]/);
  });

  it("falls back when the network call itself fails", async () => {
    const error = await failWith("en", () => {
      throw new TypeError("Failed to fetch");
    });
    expect(error?.message).toBe("Couldn't export. Try again.");
  });

  it("reads a JSON error that arrives as a blob-typed response", async () => {
    const error = await failWith(
      "en",
      () =>
        new Response(new Blob([JSON.stringify(plan402)], { type: "application/json" }), {
          status: 402,
        })
    );
    expect(error?.message).toMatch(/paid plan|trial/i);
  });

  it("toast uses the plain sentence for an error without a message", () => {
    expect(exportFailureToast(new Error("")).description).toBe("Couldn't export. Try again.");
    expect(exportFailureToast("x").variant).toBe("destructive");
  });
});
