/**
 * T-391: re-locking a period may strengthen the lock but never weaken it. An accountant can POST
 * lock-period, and unlock is owner/admin only, so a downgrade through lock-period would bypass it.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
let owner: Tenant;
let accountant: Tenant;
let base: string;

async function entry(date: string) {
  const ids = async (code: string) =>
    (
      await h.sql(`SELECT id FROM accounts WHERE company_id=$1 AND code=$2`, [
        owner.company.id,
        code,
      ])
    )[0].id;
  return {
    date,
    description: "t391 probe",
    status: "posted",
    lines: [
      { accountId: await ids("1060"), debit: 50, credit: 0 },
      { accountId: await ids("1020"), debit: 0, credit: 50 },
    ],
  };
}

async function lock(who: Tenant, body: Record<string, unknown>) {
  return who.as.post(`${base}/month-end/lock-period`, {
    overrideChecklist: true,
    reason: "t391",
    ...body,
  });
}

async function lockRow(end: string) {
  const rows = await h.sql(
    `SELECT status, lock_type, lock_scope, fiscal_year_lock FROM month_end_close
      WHERE company_id = $1 AND period_end = $2::date`,
    [owner.company.id, end]
  );
  return rows[0];
}

beforeAll(async () => {
  owner = await h.createTenant({ name: "T391" });
  base = `/api/companies/${owner.company.id}`;
  accountant = await h.createSecondTenant({ name: "T391 accountant" });
  await h.sql(
    `INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'accountant')`,
    [owner.company.id, accountant.user.id]
  );
});

describe("T-391 period lock cannot be weakened by re-lock", () => {
  it("hard lock re-posted as soft is 409 and the period stays hard locked", async () => {
    const hard = await lock(accountant, { periodEnd: "2025-08-31", lockType: "hard" });
    expect(hard.status, hard.text).toBe(200);
    const weaker = await lock(accountant, { periodEnd: "2025-08-31", lockType: "soft" });
    expect(weaker.status, weaker.text).toBe(409);
    expect(weaker.body.code).toBe("PERIOD_LOCK_WEAKENING");
    expect(await lockRow("2025-08-31")).toMatchObject({ status: "locked", lock_type: "hard" });
    const blocked = await owner.as.post(`${base}/journal`, await entry("2025-08-15"), {
      headers: { "X-Period-Lock-Reason": "please" },
    });
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe("PERIOD_LOCKED");
  });

  it("a through lock re-posted as month is 409 and earlier dates stay locked", async () => {
    const through = await lock(accountant, {
      periodEnd: "2025-09-30",
      lockType: "hard",
      lockScope: "through",
    });
    expect(through.status, through.text).toBe(200);
    const narrower = await lock(accountant, {
      periodEnd: "2025-09-30",
      lockType: "hard",
      lockScope: "month",
    });
    expect(narrower.status, narrower.text).toBe(409);
    expect(narrower.body.code).toBe("PERIOD_LOCK_WEAKENING");
    expect(await lockRow("2025-09-30")).toMatchObject({ lock_scope: "through" });
    const earlier = await owner.as.post(`${base}/journal`, await entry("2025-03-10"));
    expect(earlier.status).toBe(403);
    expect(earlier.body.code).toBe("PERIOD_LOCKED");
  });

  it("mixed trade: soft/through re-posted as hard/month and hard/month re-posted as soft/through are both 409 and leave the row unchanged", async () => {
    const softThrough = await lock(accountant, {
      periodEnd: "2025-07-31",
      lockType: "soft",
      lockScope: "through",
    });
    expect(softThrough.status, softThrough.text).toBe(200);
    const before1 = await lockRow("2025-07-31");
    const trade1 = await lock(accountant, {
      periodEnd: "2025-07-31",
      lockType: "hard",
      lockScope: "month",
    });
    expect(trade1.status, trade1.text).toBe(409);
    expect(trade1.body.code).toBe("PERIOD_LOCK_WEAKENING");
    expect(await lockRow("2025-07-31")).toEqual(before1);
    expect(before1).toMatchObject({ lock_type: "soft", lock_scope: "through" });

    const hardMonth = await lock(accountant, {
      periodEnd: "2025-06-30",
      lockType: "hard",
      lockScope: "month",
    });
    expect(hardMonth.status, hardMonth.text).toBe(200);
    const before2 = await lockRow("2025-06-30");
    const trade2 = await lock(accountant, {
      periodEnd: "2025-06-30",
      lockType: "soft",
      lockScope: "through",
    });
    expect(trade2.status, trade2.text).toBe(409);
    expect(trade2.body.code).toBe("PERIOD_LOCK_WEAKENING");
    expect(await lockRow("2025-06-30")).toEqual(before2);
    expect(before2).toMatchObject({ lock_type: "hard", lock_scope: "month" });
  });

  it("strengthening soft to hard and an identical re-lock succeed", async () => {
    const soft = await lock(accountant, { periodEnd: "2025-10-31", lockType: "soft" });
    expect(soft.status, soft.text).toBe(200);
    const hard = await lock(accountant, { periodEnd: "2025-10-31", lockType: "hard" });
    expect(hard.status, hard.text).toBe(200);
    expect(await lockRow("2025-10-31")).toMatchObject({ lock_type: "hard" });
    const same = await lock(accountant, { periodEnd: "2025-10-31", lockType: "hard" });
    expect(same.status, same.text).toBe(200);
  });

  it("re-locking a closed year-end keeps fiscal_year_lock and reopen still unlocks it", async () => {
    const close = await owner.as.post(`${base}/month-end/year-end-close`, {
      fiscalYearEnd: "2025-12-31",
      overrideChecklist: true,
      reason: "FY2025 signed off",
    });
    expect(close.status, close.text).toBe(201);
    expect(await lockRow("2025-12-31")).toMatchObject({ status: "locked", fiscal_year_lock: true });
    const relock = await lock(accountant, { periodEnd: "2025-12-31", lockType: "hard" });
    expect(relock.status, relock.text).toBe(200);
    expect(await lockRow("2025-12-31")).toMatchObject({ status: "locked", fiscal_year_lock: true });
    const reopen = await owner.as.post(`${base}/month-end/year-end-close/reopen`, {
      fiscalYearEnd: "2025-12-31",
      reason: "Restatement authorized",
    });
    expect(reopen.status, reopen.text).toBe(200);
    expect(await lockRow("2025-12-31")).toMatchObject({ status: "open", fiscal_year_lock: false });
  });
});
