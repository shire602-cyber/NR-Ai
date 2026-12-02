/**
 * T-254c: the API key revoke that follows a team membership change runs after the transaction
 * commits. If it throws, the committed change must still answer success and the failure is logged.
 */
import { describe, expect, it, vi } from "vitest";
import { useHarness } from "./harness";

const captured = vi.hoisted(() => [] as Array<{ level: string; text: string }>);

vi.mock("../../server/config/logger", () => {
  const stub: Record<string, unknown> = {};
  for (const level of ["trace", "debug", "info", "warn", "error", "fatal"]) {
    stub[level] = (...args: unknown[]) => {
      captured.push({
        level,
        text: args.map((a) => (a instanceof Error ? a.message : JSON.stringify(a))).join(" "),
      });
    };
  }
  stub.child = () => stub;
  stub.level = "trace";
  return { logger: stub, createLogger: () => stub };
});

vi.mock("../../server/services/api-key-revocation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/services/api-key-revocation")>();
  return {
    ...actual,
    revokeApiKeysOfCreator: vi.fn(async () => {
      throw new Error("revoke boom");
    }),
  };
});

const h = useHarness();

describe("T-254c revoke failure after a committed membership change", () => {
  it("removing a key holder still returns 204 and logs the failed revoke", async () => {
    const owner = await h.createTenant();
    const member = await h.createTenant({ name: "KeyMember" });
    const [row] = await h.sql<{ id: string }>(
      "INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'admin') RETURNING id",
      [owner.company.id, member.user.id]
    );
    captured.length = 0;

    const del = await owner.as.delete(`/api/companies/${owner.company.id}/team/${row.id}`);
    expect(del.status, del.text).toBe(204);

    const left = await h.sql("SELECT 1 FROM company_users WHERE id = $1", [row.id]);
    expect(left).toHaveLength(0);
    expect(
      captured.some((c) => c.level === "warn" && c.text.includes("api key revoke after membership"))
    ).toBe(true);
  });
});
