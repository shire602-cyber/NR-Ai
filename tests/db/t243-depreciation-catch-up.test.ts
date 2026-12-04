/**
 * T-243: the scheduled monthly depreciation job catches up months it missed (locked then
 * unlocked, job down, asset capitalised late), oldest first, through runDepreciation.
 *
 *  1. an asset active since August with no schedule rows gets Aug, Sep and Oct; a rerun posts nothing
 *  2. October locked, then unlocked after November ended: Oct then Nov, dated at month end
 *  3. a closed ("through") September is skipped and reported (period_locked); Oct and Nov post
 *  7-10. land/fully depreciated assets never block; closed months are skipped per asset and the
 *        open months after them post; a rerun never double-charges
 *  4. a declining-balance asset's catch-up equals month-by-month runs
 *  5. an old purchase date is not back-charged before the created_at month; the 12-month cap holds
 *  6. an asset disposed mid-gap is not charged after disposal
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accountByCode, freezeTime, useHarness, type Tenant } from "./harness";
import {
  assetWindowStart,
  dueMonths,
  monthIndex,
} from "../../server/services/fixed-assets/catch-up-window";

const h = useHarness();
const TRN = "100000000000003";

let restore: (() => void) | null = null;
function setNow(iso: string) {
  restore?.();
  restore = freezeTime(`${iso}T08:00:00Z`);
}
beforeEach(() => setNow("2026-11-18"));
afterEach(() => {
  restore?.();
  restore = null;
});

async function tenant(name: string): Promise<Tenant> {
  return h.createTenant({
    name,
    planId: "professional",
    companyColumns: {
      trn_vat_number: TRN,
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });
}

const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function asset(t: Tenant, body: Record<string, unknown>, createdAt: string) {
  const bank = await accountByCode(t, "1020");
  const a = await t.as.post(`${base(t)}/fixed-assets`, {
    usefulLifeYears: 5,
    depreciationMethod: "straight_line",
    paymentAccountId: bank.id,
    category: "equipment",
    assetName: "Rack",
    purchaseCost: 60_000,
    ...body,
  });
  expect(a.status, a.text).toBe(201);
  await h.sql(`UPDATE fixed_assets SET created_at = $2::timestamp WHERE id = $1`, [
    a.body.id,
    createdAt,
  ]);
  return a.body.id as string;
}

async function schedule(assetId: string) {
  const rows = await h.sql<{ ym: string; amount: string; d: string }>(
    `SELECT to_char(make_date(s.period_year, s.period_month, 1), 'YYYY-MM') AS ym,
            s.amount::text, to_char(je.date, 'YYYY-MM-DD') AS d
       FROM depreciation_schedules s JOIN journal_entries je ON je.id = s.journal_entry_id
      WHERE s.asset_id = $1 ORDER BY je.created_at, s.period_year, s.period_month`,
    [assetId]
  );
  return rows.map((r) => ({ ym: r.ym, amount: Number(r.amount), d: r.d }));
}

async function job(t: Tenant, today: string) {
  const { runMonthlyDepreciation } = await import("../../server/services/fixed-assets/monthly-job");
  setNow(today);
  const [run] = await runMonthlyDepreciation({ companyIds: [t.company.id], today });
  return run;
}

async function lockMonth(t: Tenant, periodEnd: string) {
  await h.sql(
    `INSERT INTO month_end_close (company_id, period_end, status, lock_scope)
     VALUES ($1, $2, 'locked', 'through')`,
    [t.company.id, periodEnd]
  );
}
async function unlock(t: Tenant) {
  await h.sql(`DELETE FROM month_end_close WHERE company_id = $1`, [t.company.id]);
}

describe("T-243 depreciation catch-up window (pure)", () => {
  it("floors at creation/purchase month, caps at 12 months back; gaps are re-derived from rows", () => {
    const last = monthIndex(2026, 10);
    // Months without a schedule row stay owed even when a later month has one.
    expect(
      dueMonths(monthIndex(2026, 7), last, [monthIndex(2026, 7), monthIndex(2026, 9)])
    ).toEqual([monthIndex(2026, 8), monthIndex(2026, 10)]);
    expect(
      assetWindowStart({
        createdIdx: monthIndex(2024, 1),
        purchaseIdx: monthIndex(2024, 1),
        lastEndedIdx: last,
      })
    ).toBe(monthIndex(2025, 11));
    // 12 charged months at most: Nov 2025 .. Oct 2026.
    expect(last - monthIndex(2025, 11) + 1).toBe(12);
    // The floor does not move with the run date: purchase Nov, created Dec owes Nov in Dec and in Jan.
    const nov = monthIndex(2026, 11);
    for (const lastEndedIdx of [nov, monthIndex(2026, 12)]) {
      expect(
        assetWindowStart({
          createdIdx: monthIndex(2026, 12),
          purchaseIdx: nov,
          lastEndedIdx,
        })
      ).toBe(nov);
    }
    // An opening-balance import starts at its creation month.
    expect(
      assetWindowStart({
        createdIdx: monthIndex(2026, 9),
        purchaseIdx: monthIndex(2024, 1),
        lastEndedIdx: last,
        opening: true,
      })
    ).toBe(monthIndex(2026, 9));
    // Created in December, last ended month November: the opening floor is not pulled back to Nov.
    expect(
      assetWindowStart({
        createdIdx: monthIndex(2026, 12),
        purchaseIdx: monthIndex(2026, 1),
        lastEndedIdx: nov,
        opening: true,
      })
    ).toBe(monthIndex(2026, 12));
  });
});

describe("T-243 the monthly depreciation job catches up", () => {
  it("[T-243-1] an asset with no schedule rows gets Aug, Sep, Oct; a rerun posts nothing", async () => {
    const t = await tenant("T243One");
    const id = await asset(t, { purchaseDate: "2026-08-01" }, "2026-08-05 10:00:00");
    const first = await job(t, "2026-11-18");
    expect(first).toMatchObject({
      status: "posted",
      posted: 3,
      months: ["2026-08", "2026-09", "2026-10"],
    });
    expect(await schedule(id)).toEqual([
      { ym: "2026-08", amount: 1000, d: "2026-08-31" },
      { ym: "2026-09", amount: 1000, d: "2026-09-30" },
      { ym: "2026-10", amount: 1000, d: "2026-10-31" },
    ]);
    const again = await job(t, "2026-11-18");
    expect(again).toMatchObject({ status: "nothing_due", posted: 0, months: [] });
    expect(await schedule(id)).toHaveLength(3);
  });

  it("[T-243-2] October locked then unlocked after November ended posts Oct then Nov", async () => {
    const t = await tenant("T243Two");
    const id = await asset(t, { purchaseDate: "2026-08-01" }, "2026-08-05 10:00:00");
    expect(await job(t, "2026-10-15")).toMatchObject({ months: ["2026-08", "2026-09"] });
    await lockMonth(t, "2026-10-31");
    expect(await job(t, "2026-11-18")).toMatchObject({
      status: "period_locked",
      posted: 0,
      lockedMonth: "2026-10",
    });
    await unlock(t);
    expect(await job(t, "2026-12-02")).toMatchObject({
      status: "posted",
      posted: 2,
      months: ["2026-10", "2026-11"],
    });
    expect(await schedule(id)).toEqual([
      { ym: "2026-08", amount: 1000, d: "2026-08-31" },
      { ym: "2026-09", amount: 1000, d: "2026-09-30" },
      { ym: "2026-10", amount: 1000, d: "2026-10-31" },
      { ym: "2026-11", amount: 1000, d: "2026-11-30" },
    ]);
  });

  it("[T-243-3] a closed September is skipped and reported; Oct and Nov still post; no retro charge", async () => {
    const t = await tenant("T243Three");
    const other = await tenant("T243ThreeOther");
    const id = await asset(t, { purchaseDate: "2026-09-01" }, "2026-09-03 10:00:00");
    const otherId = await asset(other, { purchaseDate: "2026-09-01" }, "2026-09-03 10:00:00");
    await lockMonth(t, "2026-09-30");
    const { runMonthlyDepreciation } =
      await import("../../server/services/fixed-assets/monthly-job");
    setNow("2026-12-02");
    const runs = await runMonthlyDepreciation({
      companyIds: [t.company.id, other.company.id],
      today: "2026-12-02",
    });
    expect(runs.find((r) => r.companyId === t.company.id)).toMatchObject({
      status: "period_locked",
      posted: 2,
      months: ["2026-10", "2026-11"],
      lockedMonth: "2026-09",
      skippedLockedMonths: [{ assetId: id, months: ["2026-09"] }],
    });
    // The other company posts all three months.
    expect(runs.find((r) => r.companyId === other.company.id)).toMatchObject({
      status: "posted",
      months: ["2026-09", "2026-10", "2026-11"],
    });
    expect((await schedule(id)).map((r) => r.ym)).toEqual(["2026-10", "2026-11"]);
    expect(await schedule(otherId)).toHaveLength(3);
    // Still locked: September is still owed and reported (nothing remembered between runs).
    expect(await job(t, "2026-12-02")).toMatchObject({
      status: "period_locked",
      posted: 0,
      skippedLockedMonths: [{ assetId: id, months: ["2026-09"] }],
    });
    // Unlocked: the next run posts September, even though October and November already exist.
    await unlock(t);
    expect(await job(t, "2026-12-02")).toMatchObject({
      status: "posted",
      posted: 1,
      months: ["2026-09"],
    });
    expect((await schedule(id)).map((r) => r.ym).sort()).toEqual(["2026-09", "2026-10", "2026-11"]);
  });

  it("[T-243-11] a locked month stays reported until unlocked, then posts once and never twice", async () => {
    const t = await tenant("T243Eleven");
    const id = await asset(t, { purchaseDate: "2026-08-01" }, "2026-08-05 10:00:00");
    expect((await job(t, "2026-09-05")).months).toEqual(["2026-08"]);
    await lockMonth(t, "2026-09-30");
    // Run 1: September skipped and reported; October posts after it.
    const run1 = await job(t, "2026-11-18");
    expect(run1).toMatchObject({
      status: "period_locked",
      months: ["2026-10"],
      skippedLockedMonths: [{ assetId: id, months: ["2026-09"] }],
    });
    // Run 2: October already has a row, September is still locked and still reported.
    const run2 = await job(t, "2026-11-18");
    expect(run2).toMatchObject({
      status: "period_locked",
      posted: 0,
      skippedLockedMonths: [{ assetId: id, months: ["2026-09"] }],
    });
    expect((await schedule(id)).map((r) => r.ym)).toEqual(["2026-08", "2026-10"]);
    // Run 3: unlocked, September is posted once (entry dated 30 Sep, in the closed month).
    await unlock(t);
    const run3 = await job(t, "2026-11-18");
    expect(run3).toMatchObject({ status: "posted", posted: 1, months: ["2026-09"] });
    expect(run3.skippedLockedMonths).toBeUndefined();
    const rows = await schedule(id);
    expect(rows.map((r) => r.ym).sort()).toEqual(["2026-08", "2026-09", "2026-10"]);
    expect(rows.find((r) => r.ym === "2026-09")).toMatchObject({ amount: 1000, d: "2026-09-30" });
    // Run 4: nothing left, no duplicate.
    expect(await job(t, "2026-11-18")).toMatchObject({ status: "nothing_due", posted: 0 });
    expect(await schedule(id)).toHaveLength(3);
  });

  it("[T-243-9] rows to August, a through lock to September: October is charged, no double on rerun", async () => {
    const t = await tenant("T243Nine");
    const id = await asset(t, { purchaseDate: "2026-08-01" }, "2026-08-05 10:00:00");
    expect((await job(t, "2026-09-05")).months).toEqual(["2026-08"]);
    await lockMonth(t, "2026-09-30");
    const run = await job(t, "2026-11-18");
    expect(run).toMatchObject({
      status: "period_locked",
      months: ["2026-10"],
      skippedLockedMonths: [{ assetId: id, months: ["2026-09"] }],
    });
    expect((await schedule(id)).map((r) => r.ym)).toEqual(["2026-08", "2026-10"]);
    // September is still locked, so it is reported again; no double charge for October.
    expect(await job(t, "2026-11-18")).toMatchObject({
      status: "period_locked",
      posted: 0,
      skippedLockedMonths: [{ assetId: id, months: ["2026-09"] }],
    });
    expect(await schedule(id)).toHaveLength(2);
  });

  it("[T-243-10] an asset first charged after Sep and Oct were closed starts at the first open month", async () => {
    const t = await tenant("T243Ten");
    const id = await asset(t, { purchaseDate: "2026-08-01" }, "2026-08-05 10:00:00");
    await lockMonth(t, "2026-10-31");
    const run = await job(t, "2026-12-02");
    expect(run).toMatchObject({
      posted: 1,
      months: ["2026-11"],
      status: "period_locked",
      skippedLockedMonths: [{ assetId: id, months: ["2026-08", "2026-09", "2026-10"] }],
    });
    expect((await schedule(id)).map((r) => r.ym)).toEqual(["2026-11"]);
    expect(await job(t, "2026-12-02")).toMatchObject({ posted: 0, status: "period_locked" });
  });

  it("[T-243-12] purchase Nov, created Dec, Nov locked: reported in Dec and in Jan; unlock posts it once", async () => {
    const t = await tenant("T243Twelve");
    const id = await asset(t, { purchaseDate: "2026-11-20" }, "2026-12-03 10:00:00");
    await lockMonth(t, "2026-11-30");
    const dec = await job(t, "2026-12-05");
    expect(dec).toMatchObject({
      status: "period_locked",
      posted: 0,
      skippedLockedMonths: [{ assetId: id, months: ["2026-11"] }],
    });
    // January: December has ended and posts; November (still locked) is still reported.
    const jan = await job(t, "2027-01-05");
    expect(jan).toMatchObject({
      status: "period_locked",
      months: ["2026-12"],
      skippedLockedMonths: [{ assetId: id, months: ["2026-11"] }],
    });
    await unlock(t);
    const run = await job(t, "2027-01-05");
    expect(run).toMatchObject({ status: "posted", posted: 1, months: ["2026-11"] });
    expect((await schedule(id)).map((r) => r.ym).sort()).toEqual(["2026-11", "2026-12"]);
    expect(await job(t, "2027-01-05")).toMatchObject({ status: "nothing_due", posted: 0 });
    expect(await schedule(id)).toHaveLength(2);
  });

  it("[T-243-13] months older than the 12-month window are reported, not dropped", async () => {
    const t = await tenant("T243Thirteen");
    const id = await asset(
      t,
      { purchaseDate: "2024-01-01", assetName: "Old" },
      "2024-01-05 10:00:00"
    );
    const first = await job(t, "2026-12-02");
    // Last ended Nov 2026: Dec 2025 .. Nov 2026 post; Jan 2024 .. Nov 2025 (23 months) are beyond.
    expect(first.beyondWindowMonths).toEqual([{ assetId: id, count: 23, oldest: "2024-01" }]);
    const again = await job(t, "2026-12-02");
    expect(again).toMatchObject({ status: "nothing_due", posted: 0 });
    expect(again.beyondWindowMonths).toEqual([{ assetId: id, count: 23, oldest: "2024-01" }]);
  });

  it("[T-243-16] a failed run still reports the months beyond the 12-month window", async () => {
    const t = await tenant("T243Sixteen");
    const id = await asset(
      t,
      { purchaseDate: "2024-01-01", assetName: "Old" },
      "2024-01-05 10:00:00"
    );
    // Make every schedule insert fail so the posting loop throws mid-run.
    await h.sql(
      `CREATE FUNCTION t243_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 't243 forced failure'; END $$`
    );
    await h.sql(
      `CREATE TRIGGER t243_fail BEFORE INSERT ON depreciation_schedules FOR EACH ROW EXECUTE FUNCTION t243_fail()`
    );
    try {
      const run = await job(t, "2026-12-02");
      expect(run.status).toBe("failed");
      expect(run.error).toBeTruthy();
      expect(run.beyondWindowMonths).toEqual([{ assetId: id, count: 23, oldest: "2024-01" }]);
    } finally {
      await h.sql(`DROP TRIGGER IF EXISTS t243_fail ON depreciation_schedules`);
      await h.sql(`DROP FUNCTION IF EXISTS t243_fail()`);
    }
  });

  it("[T-243-14] an opening-balance import is charged from its creation month, not the month before", async () => {
    const t = await tenant("T243Fourteen");
    const res = await t.as.post(`${base(t)}/fixed-assets/import`, {
      csv: "assetName,category,purchaseDate,purchaseCost,usefulLifeYears,accumulatedDepreciation\nDesk,Furniture,2026-01-05,800,5,100\n",
      openingBalance: true,
    });
    expect(res.status, res.text).toBe(201);
    const id = res.body.created[0] as string;
    // Created 3 Nov 2026: October is covered by the opening accumulated figure, so the job on
    // 2 Dec charges November only (the creation month), never October.
    await h.sql(`UPDATE fixed_assets SET created_at = '2026-11-03 10:00:00' WHERE id = $1`, [id]);
    const run = await job(t, "2026-12-02");
    expect(run).toMatchObject({ status: "posted", posted: 1, months: ["2026-11"] });
    expect((await schedule(id)).map((r) => r.ym)).toEqual(["2026-11"]);
    expect(run.beyondWindowMonths).toBeUndefined();
  });

  it("[T-243-15] an opening import is not charged for its creation month before that month ends", async () => {
    const t = await tenant("T243Fifteen");
    const res = await t.as.post(`${base(t)}/fixed-assets/import`, {
      csv: "assetName,category,purchaseDate,purchaseCost,usefulLifeYears,accumulatedDepreciation\nDesk,Furniture,2026-01-05,800,5,100\n",
      openingBalance: true,
    });
    expect(res.status, res.text).toBe(201);
    const id = res.body.created[0] as string;
    await h.sql(`UPDATE fixed_assets SET created_at = '2026-11-03 10:00:00' WHERE id = $1`, [id]);
    // 18 Nov: October ended but is covered by the opening figure; November has not ended.
    const early = await job(t, "2026-11-18");
    expect(early).toMatchObject({ status: "nothing_due", posted: 0 });
    expect(await schedule(id)).toEqual([]);
    // 2 Dec: only November posts.
    const run = await job(t, "2026-12-02");
    expect(run).toMatchObject({ status: "posted", posted: 1, months: ["2026-11"] });
    expect((await schedule(id)).map((r) => r.ym)).toEqual(["2026-11"]);
  });

  it("[T-243-4] a declining-balance catch-up equals month-by-month runs", async () => {
    const caught = await tenant("T243FourCatch");
    const stepped = await tenant("T243FourStep");
    const body = { purchaseDate: "2026-08-01", depreciationMethod: "declining_balance" };
    const a = await asset(caught, body, "2026-08-05 10:00:00");
    const b = await asset(stepped, body, "2026-08-05 10:00:00");
    for (const today of ["2026-09-05", "2026-10-05", "2026-11-05", "2026-12-02"]) {
      await job(stepped, today);
    }
    await job(caught, "2026-12-02");
    const catchUp = await schedule(a);
    const stepwise = await schedule(b);
    expect(catchUp.map((r) => r.ym)).toEqual(["2026-08", "2026-09", "2026-10", "2026-11"]);
    expect(catchUp).toEqual(stepwise);
    expect(catchUp[1].amount).toBeLessThan(catchUp[0].amount);
  });

  it("[T-243-5] an old purchase is not back-charged before created_at; the 12-month cap holds", async () => {
    const t = await tenant("T243Five");
    const late = await asset(
      t,
      { purchaseDate: "2024-01-01", assetName: "Entered late" },
      "2026-09-10 10:00:00"
    );
    const old = await asset(
      t,
      { purchaseDate: "2024-01-01", assetName: "Entered long ago" },
      "2024-01-05 10:00:00"
    );
    const run = await job(t, "2026-12-02");
    expect(run.status).toBe("posted");
    const lateRows = await schedule(late);
    // Floor is the month before creation (a purchase made late in a month is entered in the next).
    expect(lateRows.map((r) => r.ym).sort()).toEqual(["2026-08", "2026-09", "2026-10", "2026-11"]);
    const oldRows = (await schedule(old)).map((r) => r.ym).sort();
    // Last ended month is Nov 2026: at most 12 charged months, so Dec 2025 .. Nov 2026.
    expect(oldRows[0]).toBe("2025-12");
    expect(oldRows[oldRows.length - 1]).toBe("2026-11");
    expect(oldRows).toHaveLength(12);
    expect(run.beyondWindowMonths).toEqual([{ assetId: old, count: 23, oldest: "2024-01" }]);
  });

  it("[T-243-6] an asset disposed mid-gap is not charged after disposal", async () => {
    const t = await tenant("T243Six");
    const bank = await accountByCode(t, "1020");
    const id = await asset(t, { purchaseDate: "2026-08-01" }, "2026-08-05 10:00:00");
    const sold = await t.as.post(`/api/fixed-assets/${id}/dispose`, {
      disposalDate: "2026-09-15",
      disposalAmount: 0,
      proceedsAccountId: bank.id,
    });
    expect(sold.status, sold.text).toBeLessThan(300);
    const before = await schedule(id);
    const { runMonthlyDepreciation } =
      await import("../../server/services/fixed-assets/monthly-job");
    setNow("2026-12-02");
    expect(
      await runMonthlyDepreciation({ companyIds: [t.company.id], today: "2026-12-02" })
    ).toEqual([]);
    const after = await schedule(id);
    expect(after).toEqual(before);
    expect(after.every((r) => r.ym <= "2026-09")).toBe(true);
    expect(after.every((r) => r.d <= "2026-09-15")).toBe(true);
  });

  it("[T-243-7] land and a fully depreciated asset never hold back an up-to-date asset", async () => {
    const t = await tenant("T243Seven");
    const land = await asset(
      t,
      { purchaseDate: "2026-01-01", category: "land", assetName: "Plot" },
      "2026-01-05 10:00:00"
    );
    const full = await asset(
      t,
      { purchaseDate: "2026-01-01", assetName: "Written off" },
      "2026-01-05 10:00:00"
    );
    await h.sql(
      `UPDATE fixed_assets SET accumulated_depreciation = purchase_cost, net_book_value = 0 WHERE id = $1`,
      [full]
    );
    const live = await asset(
      t,
      { purchaseDate: "2026-01-01", assetName: "Live" },
      "2026-01-05 10:00:00"
    );
    expect(await job(t, "2026-11-05")).toMatchObject({ status: "posted", posted: 10 });
    await lockMonth(t, "2026-06-30");
    // Nov ended on 30 Nov; June stays locked but nothing chargeable is waiting for it.
    const run = await job(t, "2026-12-02");
    expect(run).toMatchObject({ status: "posted", posted: 1, months: ["2026-11"] });
    expect(run.lockedMonth).toBeUndefined();
    expect((await schedule(live)).map((r) => r.ym)).toContain("2026-11");
    expect(await schedule(land)).toEqual([]);
    expect(await schedule(full)).toEqual([]);
  });

  it("[T-243-8] closed months inside an asset's gap are skipped and reported; open months post", async () => {
    const t = await tenant("T243Eight");
    const gap = await asset(
      t,
      { purchaseDate: "2026-01-01", assetName: "Gap" },
      "2026-01-05 10:00:00"
    );
    expect((await job(t, "2026-05-05")).months).toEqual([
      "2026-01",
      "2026-02",
      "2026-03",
      "2026-04",
    ]);
    const fresh = await asset(
      t,
      { purchaseDate: "2026-07-01", assetName: "Fresh" },
      "2026-07-03 10:00:00"
    );
    await lockMonth(t, "2026-06-30");
    const run = await job(t, "2026-08-05");
    // May and June are closed for the gap asset: skipped and reported, July still posts for both.
    expect(run).toMatchObject({
      status: "period_locked",
      lockedMonth: "2026-05",
      posted: 2,
      months: ["2026-07"],
      skippedLockedMonths: [{ assetId: gap, months: ["2026-05", "2026-06"] }],
    });
    expect((await schedule(gap)).map((r) => r.ym)).toEqual([
      "2026-01",
      "2026-02",
      "2026-03",
      "2026-04",
      "2026-07",
    ]);
    expect((await schedule(fresh)).map((r) => r.ym)).toEqual(["2026-07"]);
  });
});
