/**
 * T-412: a bad-debt write-off against the allowance (1045) draws on a balance it read without a
 * lock, so two concurrent write-offs could both draw the full balance and drive 1045 to a debit.
 * The write-off now takes the same account row lock as setDoubtfulDebtAllowance (lock order:
 * invoice, allowance account, journal).
 *
 * The concurrent cases need real Postgres (skipped under the PGlite fallback); the sequential
 * case runs on either backend.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

const ISSUED = "2026-01-05";
const ALLOWANCE_DATE = "2026-02-01";
const WRITE_OFF_DATE = "2026-03-01";

async function tenant(name: string): Promise<Tenant> {
  const t = await h.createTenant({ name, planId: "professional" });
  const c = await t.as.post(`/api/companies/${t.company.id}/customer-contacts`, {
    name: "Acme LLC",
    email: "ap@acme.example",
  });
  expect(c.status, c.text).toBeLessThan(300);
  (t as Tenant & { contactId?: string }).contactId = c.body.id as string;
  return t;
}

async function issue(t: Tenant, unitPrice: number) {
  const c = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    contactId: (t as Tenant & { contactId?: string }).contactId,
    placeOfSupplyEmirate: "dubai",
    date: ISSUED,
    lines: [{ description: "Work", quantity: 1, unitPrice, vatRate: 0, vatSupplyType: "exempt" }],
  });
  expect(c.status, c.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${c.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  return c.body as { id: string };
}

const setAllowance = (t: Tenant, targetBalance: number) =>
  t.as.post(`/api/companies/${t.company.id}/receivables/allowance`, {
    date: ALLOWANCE_DATE,
    targetBalance,
    memo: "ECL",
  });

const writeOffAgainstAllowance = (t: Tenant, id: string) =>
  t.as.post(`/api/companies/${t.company.id}/invoices/${id}/write-off`, {
    date: WRITE_OFF_DATE,
    reason: "Insolvency",
    against: "allowance",
  });

/** Allowance (1045) balance in fils, credit positive. */
async function allowanceFils(t: Tenant): Promise<number> {
  const rows = await h.sql<{ n: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.credit*100) - ROUND(jl.debit*100)), 0)::bigint::text AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = '1045'`,
    [t.company.id]
  );
  return Number(rows[0].n);
}

describe("T-412 write-off against the allowance is serialised", () => {
  it("sequential write-offs draw only what the allowance provides (any backend)", async () => {
    const t = await tenant("T412Seq");
    const a = await issue(t, 600);
    const b = await issue(t, 600);
    expect((await setAllowance(t, 1000)).status).toBe(201);
    const first = await writeOffAgainstAllowance(t, a.id);
    const second = await writeOffAgainstAllowance(t, b.id);
    expect(first.status, first.text).toBe(201);
    expect(second.status, second.text).toBe(201);
    expect(first.body.fromAllowance).toBe(600);
    expect(second.body.fromAllowance).toBe(400);
    expect(second.body.toExpense).toBe(200);
    expect(await allowanceFils(t)).toBe(0);
  });

  it("two concurrent write-offs together draw exactly the allowance; 1045 never goes negative", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await tenant("T412Race");
    const a = await issue(t, 600);
    const b = await issue(t, 600);
    expect((await setAllowance(t, 1000)).status).toBe(201);
    const [ra, rb] = await Promise.all([
      writeOffAgainstAllowance(t, a.id),
      writeOffAgainstAllowance(t, b.id),
    ]);
    expect(ra.status, ra.text).toBe(201);
    expect(rb.status, rb.text).toBe(201);
    expect(ra.body.fromAllowance + rb.body.fromAllowance).toBe(1000);
    expect(ra.body.toExpense + rb.body.toExpense).toBe(200);
    expect(await allowanceFils(t)).toBe(0);
  });

  it("a write-off racing a set-allowance true-up never leaves 1045 in debit", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await tenant("T412TrueUp");
    const a = await issue(t, 600);
    expect((await setAllowance(t, 1000)).status).toBe(201);
    const [wo, up] = await Promise.all([writeOffAgainstAllowance(t, a.id), setAllowance(t, 400)]);
    expect(wo.status, wo.text).toBe(201);
    // Serialised either way, decided by entry date (the true-up is dated 02-01, the write-off
    // 03-01), not by commit order:
    //  - true-up first: 201, lands on 400; the write-off then draws only 400;
    //  - write-off first: the true-up still sees 1000 at 02-01 and asks to release 600, but only
    //    400 survives the later write-off, so it is refused with 409
    //    ALLOWANCE_RELEASE_EXCEEDS_AVAILABLE (deliberate, nothing posted, never retried).
    expect([201, 409]).toContain(up.status);
    if (up.status === 201) {
      expect(wo.body.fromAllowance).toBe(400);
      expect(wo.body.toExpense).toBe(200);
      expect(await allowanceFils(t)).toBe(0);
    } else {
      expect(up.body.code ?? up.body.error?.code ?? up.text).toContain(
        "ALLOWANCE_RELEASE_EXCEEDS_AVAILABLE"
      );
      expect(wo.body.fromAllowance).toBe(600);
      expect(wo.body.toExpense).toBe(0);
      expect(await allowanceFils(t)).toBe(40000);
    }
    expect(await allowanceFils(t)).toBeGreaterThanOrEqual(0);
    expect(wo.body.fromAllowance + wo.body.toExpense).toBe(600);
  });

  it("a back-dated write-off cannot overdraw 1045 from a later write-off's date (any backend)", async () => {
    const t = await tenant("T412Back");
    const a = await issue(t, 600);
    const b = await issue(t, 600);
    expect((await setAllowance(t, 1000)).status).toBe(201);
    const first = await writeOffAgainstAllowance(t, a.id);
    expect(first.status, first.text).toBe(201);
    expect(first.body.fromAllowance).toBe(600);
    // Dated before the first write-off: 1000 is provided on 02-15, but only 400 survives 03-01.
    const back = await t.as.post(`/api/companies/${t.company.id}/invoices/${b.id}/write-off`, {
      date: "2026-02-15",
      reason: "Insolvency",
      against: "allowance",
    });
    expect(back.status, back.text).toBe(201);
    expect(back.body.fromAllowance).toBe(400);
    expect(back.body.toExpense).toBe(200);
    expect(await allowanceFils(t)).toBe(0);
  });

  it("a write-off racing a reinstatement of an allowance write-off: no deadlock, 1045 never negative", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await tenant("T412Reinstate");
    const a = await issue(t, 600);
    const b = await issue(t, 600);
    expect((await setAllowance(t, 1000)).status).toBe(201);
    const first = await writeOffAgainstAllowance(t, a.id);
    expect(first.status, first.text).toBe(201);
    const [wo, re] = await Promise.all([
      writeOffAgainstAllowance(t, b.id),
      t.as.post(`/api/companies/${t.company.id}/invoices/${a.id}/write-off/reinstate`, {
        date: WRITE_OFF_DATE,
        reason: "Customer paid",
      }),
    ]);
    expect(wo.status, wo.text).toBe(201);
    expect(re.status, re.text).toBeLessThan(300);
    expect(wo.body.fromAllowance + wo.body.toExpense).toBe(600);
    expect(await allowanceFils(t)).toBeGreaterThanOrEqual(0);
  });

  it("a release within the drawable amount succeeds and reports the true balance (any backend)", async () => {
    const t = await tenant("T412RelOk");
    const a = await issue(t, 600);
    expect((await setAllowance(t, 1000)).status).toBe(201);
    expect((await writeOffAgainstAllowance(t, a.id)).status).toBe(201);
    // Dated after the write-off: 400 remains, release 400 -> 0 is fully drawable.
    const rel = await t.as.post(`/api/companies/${t.company.id}/receivables/allowance`, {
      date: "2026-03-10",
      targetBalance: 0,
      memo: "release",
    });
    expect(rel.status, rel.text).toBe(201);
    expect(rel.body.balance).toBe(0);
    expect(rel.body.change).toBe(-400);
    expect(await allowanceFils(t)).toBe(0);
  });

  it("a back-dated release larger than the drawable amount is refused with 409 and posts nothing (any backend)", async () => {
    const t = await tenant("T412RelCap");
    const a = await issue(t, 600);
    expect((await setAllowance(t, 1000)).status).toBe(201);
    expect((await writeOffAgainstAllowance(t, a.id)).status).toBe(201);
    const before = await allowanceFils(t);
    const entries = async () =>
      Number(
        (
          await h.sql<{ n: string }>(
            `SELECT COUNT(*)::text AS n FROM journal_entries WHERE company_id = $1`,
            [t.company.id]
          )
        )[0].n
      );
    const n0 = await entries();
    // Release to 0 dated 02-20: balance then is 1000 but only 400 survives the 03-01 write-off.
    const rel = await t.as.post(`/api/companies/${t.company.id}/receivables/allowance`, {
      date: "2026-02-20",
      targetBalance: 0,
      memo: "too big",
    });
    expect(rel.status, rel.text).toBe(409);
    expect(rel.body.code ?? rel.body.error?.code ?? rel.text).toContain(
      "ALLOWANCE_RELEASE_EXCEEDS_AVAILABLE"
    );
    expect(await entries()).toBe(n0);
    expect(await allowanceFils(t)).toBe(before);
  });

  it("reinstating two allowance write-off rows of one invoice reverses both (any backend)", async () => {
    const t = await tenant("T412Multi");
    const a = await issue(t, 600);
    expect((await setAllowance(t, 1000)).status).toBe(201);
    const wo = (date: string, amount: number) =>
      t.as.post(`/api/companies/${t.company.id}/invoices/${a.id}/write-off`, {
        date,
        amount,
        reason: "Insolvency",
        against: "allowance",
      });
    expect((await wo("2026-03-01", 300)).status).toBe(201);
    expect((await wo("2026-03-05", 300)).status).toBe(201);
    expect(await allowanceFils(t)).toBe(40000);
    const re = await t.as.post(
      `/api/companies/${t.company.id}/invoices/${a.id}/write-off/reinstate`,
      { date: "2026-03-20", reason: "Customer paid" }
    );
    expect(re.status, re.text).toBeLessThan(300);
    expect(re.body.reinstated).toBe(600);
    expect(await allowanceFils(t)).toBe(100000);
  });
});
