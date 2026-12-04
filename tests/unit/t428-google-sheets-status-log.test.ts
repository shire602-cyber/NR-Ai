import { beforeEach, describe, expect, it, vi } from "vitest";

const warn = vi.hoisted(() => vi.fn());

vi.mock("../../server/config/logger", () => ({
  createLogger: () => ({ warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { readSheet } from "../../server/integrations/sheet-read";

const TOKEN = "ya29.SECRET-ACCESS-TOKEN";
const context = { operation: "import-invoices", spreadsheetId: "sheet-abc" };

function providerError(status: number, reason: string) {
  return Object.assign(new Error(`Request failed, Authorization: Bearer ${TOKEN}`), {
    code: status,
    errors: [{ reason, message: `echoed ${TOKEN}` }],
    config: { headers: { Authorization: `Bearer ${TOKEN}` } },
  });
}

describe("T-428: Google Sheets provider status is logged before not-found mapping", () => {
  beforeEach(() => warn.mockClear());

  it.each([
    [403, "forbidden"],
    [404, "notFound"],
  ])("logs a warn with status %i and still returns null (not-found)", async (status, reason) => {
    const result = await readSheet(() => Promise.reject(providerError(status, reason)), context);

    expect(result).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    const [fields] = warn.mock.calls[0];
    expect(fields).toMatchObject({
      providerStatus: status,
      operation: "import-invoices",
      spreadsheetId: "sheet-abc",
      reason,
    });
  });

  it("never puts the token, provider message or credentials in the log", async () => {
    await readSheet(() => Promise.reject(providerError(403, "forbidden")), context);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("Authorization");
  });

  it("reads the status from response.status too", async () => {
    const err = Object.assign(new Error("x"), { response: { status: 404 } });
    expect(await readSheet(() => Promise.reject(err), context)).toBeNull();
    expect(warn.mock.calls[0][0]).toMatchObject({ providerStatus: 404, reason: null });
  });

  it("rethrows other errors without logging", async () => {
    await expect(
      readSheet(() => Promise.reject(Object.assign(new Error("boom"), { code: 500 })), context)
    ).rejects.toThrow("boom");
    expect(warn).not.toHaveBeenCalled();
  });

  it("returns the value untouched on success", async () => {
    expect(await readSheet(async () => [1], context)).toEqual([1]);
    expect(warn).not.toHaveBeenCalled();
  });
});
