/**
 * T-370: firm WIP billing must not bill zero-rate time entries as zero lines. Unrated entries stay
 * unbilled and are counted in `unratedMinutes`; if every entry is unrated the call is a 409
 * NO_BILLABLE_RATE and nothing is created. Practice-side only: no journal entries.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

process.env.FIRM_SELF_SIGNUP = "true";

const h = useHarness();
const TRN = "100000000000003";

async function setup(name: string) {
  const owner = await h.createTenant({ name, firmRole: "firm_owner" });
  const r = await owner.as.post("/api/firm/clients", { name: `${name} Client`, trnVatNumber: TRN });
  expect(r.status, r.text).toBe(201);
  return { owner, cid: r.body.id as string };
}

async function log(owner: Tenant, companyId: string, day: string, minutes: number, rate: number) {
  const t = await owner.as.post("/api/firm/time-entries", {
    companyId,
    entryDate: day,
    minutes,
    hourlyRate: rate,
    description: "Work",
  });
  expect(t.status, t.text).toBe(201);
}

const counts = async () => ({
  invoices: (await h.sql<{ n: number }>(`SELECT count(*)::int AS n FROM service_invoices`))[0].n,
  journals: (await h.sql<{ n: number }>(`SELECT count(*)::int AS n FROM journal_entries`))[0].n,
});

describe("T-370 bill-wip skips zero-rate entries", () => {
  it("bills rated entries, leaves unrated ones logged and counts them", async () => {
    const { owner, cid } = await setup("Mixed");
    await log(owner, cid, "2026-11-01", 60, 400);
    await log(owner, cid, "2026-11-02", 45, 0);
    await log(owner, cid, "2026-11-03", 15, 0);
    const journalsBefore = (await counts()).journals;

    const wip = await owner.as.get("/api/firm/wip");
    const before = wip.body.clients.find((c: { companyId: string }) => c.companyId === cid);
    expect(before).toMatchObject({ unbilledMinutes: 120, unratedMinutes: 60, wipValue: "400.00" });

    const bill = await owner.as.post(`/api/firm/clients/${cid}/bill-wip`, {});
    expect(bill.status, bill.text).toBe(201);
    expect(bill.body.entriesBilled).toBe(1);
    expect(bill.body.unratedMinutes).toBe(60);
    expect(Number(bill.body.invoice.subtotal)).toBe(400);
    expect(Number(bill.body.invoice.vatAmount)).toBe(20);
    expect(Number(bill.body.invoice.total)).toBe(420);
    const [billedRow] = await h.sql<{ billed_amount: string }>(
      `SELECT billed_amount FROM firm_time_entries WHERE company_id = $1 AND status = 'billed'`,
      [cid]
    );
    expect(Number(billedRow.billed_amount)).toBe(400);

    const lines = await h.sql(`SELECT 1 FROM service_invoice_lines WHERE service_invoice_id = $1`, [
      bill.body.invoice.id,
    ]);
    expect(lines).toHaveLength(1);
    const st = await h.sql<{ status: string; n: number }>(
      `SELECT status, count(*)::int AS n FROM firm_time_entries WHERE company_id = $1 GROUP BY status`,
      [cid]
    );
    expect(Object.fromEntries(st.map((r) => [r.status, r.n]))).toEqual({ billed: 1, logged: 2 });

    const after = (await owner.as.get("/api/firm/wip")).body.clients.find(
      (c: { companyId: string }) => c.companyId === cid
    );
    expect(after).toMatchObject({ unbilledMinutes: 60, unratedMinutes: 60, wipValue: "0.00" });
    expect((await counts()).journals).toBe(journalsBefore);
  });

  it("returns 409 NO_BILLABLE_RATE when every entry is unrated and creates nothing", async () => {
    const { owner, cid } = await setup("Unrated");
    await log(owner, cid, "2026-11-01", 30, 0);
    await log(owner, cid, "2026-11-02", 30, 0);
    const before = await counts();

    const bill = await owner.as.post(`/api/firm/clients/${cid}/bill-wip`, {});
    expect(bill.status, bill.text).toBe(409);
    expect(bill.body.code ?? bill.body.error?.code).toBe("NO_BILLABLE_RATE");
    expect(await counts()).toEqual(before);
    const logged = await h.sql(
      `SELECT 1 FROM firm_time_entries WHERE company_id = $1 AND status = 'logged'`,
      [cid]
    );
    expect(logged).toHaveLength(2);
  });
});
