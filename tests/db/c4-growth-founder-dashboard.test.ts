/**
 * C4 founder growth dashboard (API only): plan versions, channel attribution, plan-vs-actual rows,
 * drilldown, CSV, month snapshots with drift, admin gate, and the bank-reconciliation short-circuit.
 * Each test uses its own calendar months, because the harness database is shared inside this file.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { postJournalEntry, useHarness, type Tenant } from "./harness";

const h = useHarness();
const G = "/api/internal/growth";
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function svc() {
  return import("../../server/services/growth/activation-ledger");
}
const at = (iso: string) => new Date(iso);

async function admin(name = "C4Admin") {
  return h.createTenant({ name, isAdmin: true });
}
async function seed(a: Tenant) {
  const res = await a.as.post(`${G}/plan-versions/seed-original-budget`, {});
  expect([200, 201], res.text).toContain(res.status);
  return res;
}
/** A production company that paid and acted, activated at `when`. */
async function activate(name: string, when: string, channel?: string, a?: Tenant) {
  const { recordGrowthEvent } = await svc();
  const t = await h.createTenant({ name });
  const id = t.company.id;
  if (channel && a) {
    const set = await a.as.post(`${G}/companies/${id}/channel`, {
      channel,
      sourceRef: `ref-${name}`,
    });
    expect(set.status, set.text).toBe(200);
  }
  return {
    t,
    id,
    pay: () =>
      recordGrowthEvent({
        idempotencyKey: `payment_cleared:stripe:in_${id}`,
        eventType: "payment_cleared",
        companyId: id,
        source: "stripe",
        sourceRef: `in_${id}`,
        occurredAt: at(when),
      }),
    act: (whenAct = when) =>
      recordGrowthEvent({
        idempotencyKey: `first_action:${id}`,
        eventType: "first_eligible_action",
        companyId: id,
        source: "invoice_issued",
        sourceRef: "inv",
        occurredAt: at(whenAct),
      }),
  };
}
async function activated(name: string, when: string, channel?: string, a?: Tenant) {
  const c = await activate(name, when, channel, a);
  await c.pay();
  await c.act(new Date(new Date(when).getTime() + 3_600_000).toISOString());
  return c;
}
async function founder(a: Tenant, q: string) {
  const res = await a.as.get(`${G}/founder?${q}`);
  expect(res.status, res.text).toBe(200);
  return res.body as any;
}
const rowOf = (body: any, month: string) => body.rows.find((r: any) => r.month === month);

afterEach(() => {
  delete process.env.GROWTH_UNAVAILABLE_SOURCES;
  vi.restoreAllMocks();
});

describe("C4 plan versions", () => {
  it("[C4] seed loads once, reproduces the budget, and a revised forecast never alters the original", async () => {
    const a = await admin("PlanAdmin");
    const missing = await a.as.get(`${G}/founder?from=2027-01&to=2027-01&plan=original_budget`);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("PLAN_NOT_FOUND");
    const first = await seed(a);
    const again = await a.as.post(`${G}/plan-versions/seed-original-budget`, {});
    expect(again.status).toBe(200);
    expect(again.body.created).toBe(false);
    expect(again.body.version.id).toBe(first.body.version.id);

    const list = await a.as.get(`${G}/plan-versions`);
    const orig = list.body.versions.find((v: any) => v.label === "original_budget");
    expect(orig).toMatchObject({ version: 1, months: 12, grossTotal: 570, lossBudgetTotal: 45 });

    const before = await founder(a, "from=2026-12&to=2027-11&plan=original_budget");
    expect(before.rows.map((r: any) => r.cumulative.planNet)).toEqual([
      7, 19, 37, 62, 94, 133, 180, 235, 296, 364, 439, 525,
    ]);
    expect(before.plan).toMatchObject({ label: "original_budget", version: 1 });

    // The original budget cannot be superseded in place.
    const frozen = await a.as.post(`${G}/plan-versions`, {
      label: "original_budget",
      targets: [{ month: "2026-12", channel: "partner", grossTarget: 99, lossBudget: 0 }],
    });
    expect(frozen.status, frozen.text).toBe(409);

    const rev = await a.as.post(`${G}/plan-versions`, {
      label: "revised_forecast",
      note: "Q1 reforecast",
      targets: [
        { month: "2026-12", channel: "partner", grossTarget: 1, lossBudget: 0 },
        { month: "2026-12", channel: "abc_nr", grossTarget: 2, lossBudget: 0 },
        { month: "2026-12", channel: "all", grossTarget: 0, lossBudget: 1 },
      ],
      availableStaffHours: [{ month: "2026-12", hours: 5 }],
    });
    expect(rev.status, rev.text).toBe(201);
    expect(rev.body).toMatchObject({ label: "revised_forecast", version: 1 });
    const rev2 = await a.as.post(`${G}/plan-versions`, {
      label: "revised_forecast",
      targets: [{ month: "2026-12", channel: "partner", grossTarget: 4, lossBudget: 0 }],
    });
    expect(rev2.body.version).toBe(2);

    const revised = await founder(a, "from=2026-12&to=2026-12&plan=revised_forecast");
    expect(revised.plan).toMatchObject({ label: "revised_forecast", version: 2 });
    expect(rowOf(revised, "2026-12").plan.grossTotal).toBe(4);
    const after = await founder(a, "from=2026-12&to=2027-11&plan=original_budget");
    expect(after.rows.map((r: any) => r.plan)).toEqual(before.rows.map((r: any) => r.plan));
    expect(rowOf(after, "2026-12").plan).toMatchObject({ grossTotal: 7, lossBudget: 0, net: 7 });

    // Both revisions are retained; rows are immutable at the database.
    const kept = await h.sql(
      `SELECT version FROM growth_plan_versions WHERE label = 'revised_forecast' ORDER BY version`
    );
    expect(kept).toEqual([{ version: 1 }, { version: 2 }]);
    await expect(
      h.sql(`UPDATE growth_plan_targets SET gross_target = 1 WHERE plan_label = 'original_budget'`)
    ).rejects.toThrow(/append-only/);

    // Duplicate cells and loss on a gross channel row are refused.
    const dup = await a.as.post(`${G}/plan-versions`, {
      label: "revised_forecast",
      targets: [
        { month: "2026-12", channel: "partner", grossTarget: 1 },
        { month: "2026-12", channel: "partner", grossTarget: 2 },
      ],
    });
    expect(dup.status).toBe(422);
  });
});

describe("C4 actuals, channels, adoption and drilldown", () => {
  it("[C4] seeded cohorts reconcile to the drilldown and CSV entity ids; adoption and unattributed stay explicit", async () => {
    const a = await admin("ReconcileAdmin");
    await seed(a);
    const { freezeGrowthBaseline } = await svc();
    const p1 = await activated("Partner One", "2027-03-05T08:00:00Z", "partner", a);
    const p2 = await activated("Partner Two", "2027-03-06T08:00:00Z", "partner", a);
    const d1 = await activated("Direct One", "2027-03-07T08:00:00Z", "direct", a);
    const u1 = await activated("Unmapped One", "2027-03-08T08:00:00Z");
    // NR legacy migration: in the frozen baseline, so cohort `adoption`.
    const legacy = await activate("Legacy NR", "2027-03-09T08:00:00Z");
    await freezeGrowthBaseline([legacy.id]);
    await legacy.pay();
    await legacy.act("2027-03-09T09:00:00Z");
    // Outside the month: must not appear.
    await activated("April Co", "2027-04-02T08:00:00Z", "inbound", a);

    const body = await founder(a, "from=2027-03&to=2027-03&plan=original_budget");
    const row = rowOf(body, "2027-03");
    expect(row.actual.newActivations).toMatchObject({
      state: "ok",
      value: 4,
      byChannel: { partner: 2, direct: 1, abc_nr: 0, inbound: 0, unattributed: 1 },
    });
    expect(row.actual.adoption).toMatchObject({ state: "ok", value: 1 });
    expect(row.actual.net.value).toBe(4);
    expect(row.plan.grossTotal).toBe(26);
    expect(row.variance.newGross).toEqual({ state: "ok", value: 4 - 26 });
    expect(row.window).toMatchObject({ timezone: "Asia/Dubai", start: "2027-02-28T20:00:00.000Z" });
    expect(row.actual.newActivations.definition).toMatch(/Acquisition gross/);
    expect(row.actual.newActivations.lastSourceSync).toBeTruthy();
    expect(row.actual.lost.lastSourceSync).toBeNull();
    // Required hours for the 4 actual new: 4 x 2.6 = 10.4; plan 26 x 2.6 = 67.6.
    expect(row.capacity.actual.requiredHours.value).toBe(10.4);
    expect(row.capacity.plan.requiredHours.value).toBe(67.6);

    // Same numbers as the C2 count: gross new equals counts.new, adoption equals counts.adoption.
    const { countMonthlyActivations } = await svc();
    const c2: any = await countMonthlyActivations("2027-03");
    expect(c2.new).toBe(4);
    expect(c2.adoption).toBe(1);

    // Drilldown reconciles to the exact entity ids.
    const drill = async (metric: string, channel?: string) => {
      const res = await a.as.get(
        `${G}/founder/drilldown?month=2027-03&metric=${metric}${channel ? `&channel=${channel}` : ""}`
      );
      expect(res.status, res.text).toBe(200);
      return res.body;
    };
    const allNew = await drill("newActivations");
    expect(allNew.count).toBe(4);
    expect(allNew.items.map((i: any) => i.companyId).sort()).toEqual(
      [p1.id, p2.id, d1.id, u1.id].sort()
    );
    expect(allNew.items.every((i: any) => i.eventIds.length === 2 && i.activationId)).toBe(true);
    expect(
      (await drill("newActivations", "partner")).items.map((i: any) => i.companyId).sort()
    ).toEqual([p1.id, p2.id].sort());
    expect(
      (await drill("newActivations", "unattributed")).items.map((i: any) => i.companyId)
    ).toEqual([u1.id]);
    const adoptionDrill = await drill("adoption");
    expect(adoptionDrill.items.map((i: any) => i.companyId)).toEqual([legacy.id]);
    expect(allNew.items.map((i: any) => i.companyId)).not.toContain(legacy.id);

    // CSV entity ids reconcile too, adoption is its own metric row.
    const csv = await a.as.get(`${G}/founder.csv?from=2027-03&to=2027-03&plan=original_budget`);
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type")).toMatch(/text\/csv/);
    const lines = csv.text.trim().split("\r\n");
    const find = (metric: string, channel: string) =>
      lines.find((l) => l.startsWith(`2027-03,${metric},${channel},`)) as string;
    const idsOf = (line: string) => (line.match(/[0-9a-f]{8}-[0-9a-f-]{27}/g) ?? []).sort();
    expect(idsOf(find("newActivations", "all"))).toEqual([p1.id, p2.id, d1.id, u1.id].sort());
    expect(idsOf(find("newActivations", "unattributed"))).toEqual([u1.id]);
    expect(idsOf(find("adoption", "all"))).toEqual([legacy.id]);
    expect(find("newActivations", "partner")).toMatch(/^2027-03,newActivations,partner,8,2,-6,ok,/);

    // Re-mapping an entity moves it out of unattributed; nothing was silently assigned before.
    const set = await a.as.post(`${G}/companies/${u1.id}/channel`, { channel: "abc_nr" });
    expect(set.status).toBe(200);
    const moved = rowOf(await founder(a, "from=2027-03&to=2027-03"), "2027-03");
    expect(moved.actual.newActivations.byChannel).toMatchObject({ unattributed: 0, abc_nr: 1 });
    const got = await a.as.get(`${G}/companies/${u1.id}/channel`);
    expect(got.body).toMatchObject({ channel: "abc_nr", setBy: a.user.id });
    const none = await a.as.get(`${G}/companies/${legacy.id}/channel`);
    expect(none.body).toMatchObject({ channel: null, bucket: "unattributed" });
    expect((await a.as.post(`${G}/companies/${u1.id}/channel`, { channel: "retail" })).status).toBe(
      400
    );
  });

  it("[C4] lost, reactivated and corrections are separate movements and net follows the formula", async () => {
    const a = await admin("LifecycleAdmin");
    await seed(a);
    const { recordGrowthEvent } = await svc();
    const kept = await activated("Keeper", "2027-05-03T08:00:00Z", "direct", a);
    const lost = await activated("Loser", "2027-05-04T08:00:00Z", "direct", a);
    await recordGrowthEvent({
      idempotencyKey: `entity_lost:${lost.id}`,
      eventType: "entity_lost",
      companyId: lost.id,
      source: "stripe",
      sourceRef: "sub_1",
      occurredAt: at("2027-06-02T08:00:00Z"),
    });
    const corrected = await activated("Corrected", "2027-05-05T08:00:00Z", "inbound", a);
    const corr = await a.as.post(`${G}/companies/${corrected.id}/corrections`, {
      reference: "FIX-1",
      reason: "duplicate entity",
      effectiveDate: "2027-06-10",
    });
    expect(corr.status, corr.text).toBe(201);
    // Reactivate the lost entity with a fresh payment in July.
    await recordGrowthEvent({
      idempotencyKey: "payment_cleared:stripe:in_back",
      eventType: "payment_cleared",
      companyId: lost.id,
      source: "stripe",
      sourceRef: "in_back",
      occurredAt: at("2027-07-05T08:00:00Z"),
    });

    const body = await founder(a, "from=2027-05&to=2027-07");
    const may = rowOf(body, "2027-05");
    const jun = rowOf(body, "2027-06");
    const jul = rowOf(body, "2027-07");
    expect(may.actual.newActivations.value).toBe(3);
    expect(may.actual.net.value).toBe(3);
    expect(jun.actual.lost).toMatchObject({ value: 1, byChannel: { direct: 1 } });
    expect(jun.actual.corrections).toMatchObject({ value: 1, byChannel: { inbound: 1 } });
    expect(jun.actual.net.value).toBe(0 + 0 - 1 - 1);
    expect(jul.actual.reactivated).toMatchObject({ value: 1, byChannel: { direct: 1 } });
    expect(jul.actual.net.value).toBe(1);
    expect(jun.cumulative.actualNet.value - may.cumulative.actualNet.value).toBe(-2);
    expect(jul.cumulative.actualNet.value - jun.cumulative.actualNet.value).toBe(1);
    expect(jun.actual.lost.lastSourceSync).toBeTruthy();

    const lostDrill = await a.as.get(`${G}/founder/drilldown?month=2027-06&metric=lost`);
    expect(lostDrill.body.items.map((i: any) => i.companyId)).toEqual([lost.id]);
    expect(lostDrill.body.items[0].eventIds).toHaveLength(1);
    const corrDrill = await a.as.get(`${G}/founder/drilldown?month=2027-06&metric=corrections`);
    expect(corrDrill.body.items.map((i: any) => i.companyId)).toEqual([corrected.id]);
    expect(kept.id).toBeTruthy();
  });

  it("[C4] a zero-activity month is ok with 0; an unavailable source makes actuals unavailable, not 0", async () => {
    const a = await admin("UnavailAdmin");
    await seed(a);
    const quiet = rowOf(await founder(a, "from=2027-09&to=2027-09"), "2027-09");
    expect(quiet.actual.newActivations).toMatchObject({
      state: "ok",
      value: 0,
      lastSourceSync: null,
    });
    expect(quiet.actual.net).toMatchObject({ state: "ok", value: 0 });
    expect(quiet.capacity.actual.requiredHours).toEqual({ state: "ok", value: 0 });

    process.env.GROWTH_UNAVAILABLE_SOURCES = "stripe";
    const down = rowOf(await founder(a, "from=2027-09&to=2027-09"), "2027-09");
    expect(down.actual.newActivations.state).toBe("unavailable");
    expect(down.actual.newActivations.value).toBeUndefined();
    expect(down.actual.net.state).toBe("unavailable");
    expect(down.cumulative.actualNet).toEqual({ state: "unavailable" });
    expect(down.capacity.actual.requiredHours).toEqual({ state: "unavailable" });
    expect(down.plan.grossTotal).toBe(75);
    const drill = await a.as.get(`${G}/founder/drilldown?month=2027-09&metric=newActivations`);
    expect(drill.body).toMatchObject({ state: "unavailable", items: [] });
    const csv = await a.as.get(`${G}/founder.csv?from=2027-09&to=2027-09`);
    expect(csv.text).toMatch(/^2027-09,newActivations,all,75,,,unavailable,/m);
  });

  it("[C4] invalid ranges and query values are 400", async () => {
    const a = await admin("QueryAdmin");
    await seed(a);
    expect((await a.as.get(`${G}/founder?from=2027-05&to=2027-01`)).status).toBe(400);
    expect((await a.as.get(`${G}/founder?from=2027-5&to=2027-06`)).status).toBe(400);
    expect((await a.as.get(`${G}/founder?from=2020-01&to=2030-12`)).status).toBe(400);
    expect((await a.as.get(`${G}/founder/drilldown?month=2027-01&metric=bogus`)).status).toBe(400);
    expect((await a.as.get(`${G}/founder.csv?plan=nope`)).status).toBe(400);
  });
});

describe("C4 snapshots and drift", () => {
  it("[C4] snapshot revisions are append-only and a late correction shows as drift", async () => {
    const a = await admin("SnapAdmin");
    await seed(a);
    const c = await activated("Snap Co", "2027-08-05T08:00:00Z", "partner", a);

    const s1 = await a.as.post(`${G}/founder/snapshots`, {
      month: "2027-08",
      reason: "August close",
    });
    expect(s1.status, s1.text).toBe(201);
    expect(s1.body).toMatchObject({ month: "2027-08", revision: 1, planLabel: "original_budget" });

    let row = rowOf(await founder(a, "from=2027-08&to=2027-08"), "2027-08");
    expect(row.snapshot).toMatchObject({ revision: 1, reason: "August close" });
    expect(row.driftFromSnapshot).toBeNull();

    // Late correction dated inside August, after the snapshot was taken.
    const corr = await a.as.post(`${G}/companies/${c.id}/corrections`, {
      reference: "LATE-1",
      reason: "late reversal",
      effectiveDate: "2027-08-20",
    });
    expect(corr.status, corr.text).toBe(201);
    row = rowOf(await founder(a, "from=2027-08&to=2027-08"), "2027-08");
    expect(row.snapshot.revision).toBe(1);
    const paths = row.driftFromSnapshot.map((d: any) => d.path);
    expect(paths).toEqual(expect.arrayContaining(["actual.corrections.value", "actual.net.value"]));
    expect(row.driftFromSnapshot.find((d: any) => d.path === "actual.net.value")).toMatchObject({
      snapshot: 1,
      live: 0,
    });

    const s2 = await a.as.post(`${G}/founder/snapshots`, {
      month: "2027-08",
      reason: "after late correction",
    });
    expect(s2.body.revision).toBe(2);
    row = rowOf(await founder(a, "from=2027-08&to=2027-08"), "2027-08");
    expect(row.snapshot).toMatchObject({ revision: 2, reason: "after late correction" });
    expect(row.driftFromSnapshot).toBeNull();

    const list = await a.as.get(`${G}/founder/snapshots?month=2027-08&includePayload=1`);
    expect(list.body.snapshots.map((s: any) => s.revision)).toEqual([2, 1]);
    // Revision 1 still holds the pre-correction numbers.
    const rev1 = list.body.snapshots.find((s: any) => s.revision === 1);
    expect(rev1.payload.actual.newActivations.value).toBe(1);
    expect(rev1.payload.actual.corrections.value).toBe(0);
    expect(rev1.payload.actual.net.value).toBe(1);
    await expect(h.sql(`UPDATE growth_month_snapshots SET reason = 'x'`)).rejects.toThrow(
      /append-only/
    );
    await expect(h.sql(`DELETE FROM growth_month_snapshots`)).rejects.toThrow(/append-only/);

    expect(
      (await a.as.post(`${G}/founder/snapshots`, { month: "2027-08", reason: "x" })).status
    ).toBe(400);
  });
});

describe("C4 CSV", () => {
  it("[C4] escapes a formula-like value from a plan note", async () => {
    const a = await admin("CsvAdmin");
    await seed(a);
    const evil = '=HYPERLINK("http://evil.example","click")';
    const rev = await a.as.post(`${G}/plan-versions`, {
      label: "revised_forecast",
      note: evil,
      targets: [{ month: "2027-10", channel: "partner", grossTarget: 3, lossBudget: 0 }],
    });
    expect(rev.status, rev.text).toBe(201);
    const csv = await a.as.get(`${G}/founder.csv?from=2027-10&to=2027-10&plan=revised_forecast`);
    expect(csv.status).toBe(200);
    expect(csv.text).toContain(`"'=HYPERLINK(""http://evil.example"",""click"")"`);
    for (const line of csv.text.trim().split("\r\n")) {
      expect(line).not.toMatch(/(^|,)"?=HYPERLINK/);
    }
    expect(csv.headers.get("content-disposition")).toMatch(/attachment; filename="growth-founder-/);
    const plan = csv.text
      .split("\r\n")
      .find((l) => l.startsWith("2027-10,newActivations,partner,"));
    expect(plan).toMatch(/^2027-10,newActivations,partner,3,0,-3,ok,/);
  });
});

describe("C4 admin gate", () => {
  it("[C4] customers get 403/404 and anonymous 401 on every new endpoint; nothing is written", async () => {
    const owner = await h.createTenant({ name: "C4GateOwner" });
    const cid = owner.company.id;
    const calls: Array<[string, string, object?]> = [
      ["get", `${G}/founder?from=2027-01&to=2027-01`],
      ["get", `${G}/founder.csv?from=2027-01&to=2027-01`],
      ["get", `${G}/founder/drilldown?month=2027-01&metric=newActivations`],
      ["get", `${G}/founder/snapshots`],
      ["post", `${G}/founder/snapshots`, { month: "2027-01", reason: "nope nope" }],
      ["get", `${G}/plan-versions`],
      ["post", `${G}/plan-versions/seed-original-budget`, {}],
      [
        "post",
        `${G}/plan-versions`,
        {
          label: "revised_forecast",
          targets: [{ month: "2027-01", channel: "partner", grossTarget: 1 }],
        },
      ],
      ["get", `${G}/companies/${cid}/channel`],
      ["post", `${G}/companies/${cid}/channel`, { channel: "direct" }],
    ];
    const before = await h.sql(`SELECT count(*)::int AS n FROM growth_plan_versions`);
    for (const [method, url, body] of calls) {
      const anon = await (h.anon as any)[method](url, body);
      expect(method === "get" ? [401] : [401, 403], `anon ${method} ${url}`).toContain(anon.status);
      const own = await (owner.as as any)[method](url, body);
      expect([403, 404], `owner ${method} ${url}`).toContain(own.status);
    }
    expect(await h.sql(`SELECT count(*)::int AS n FROM growth_plan_versions`)).toEqual(before);
    expect(
      await h.sql(`SELECT 1 FROM growth_entity_channels WHERE company_id = $1`, [cid])
    ).toHaveLength(0);
    expect(
      await h.sql(`SELECT 1 FROM growth_month_snapshots WHERE month = '2027-01'`)
    ).toHaveLength(0);
  });
});

describe("C4 first-action short-circuit (bank reconciliation)", () => {
  it("[C4] once first_action exists a later reconciliation runs no opening-balance target queries", async () => {
    const { recordGrowthEvent } = await svc();
    const { pool } = await import("../../server/db");
    const t = await h.createTenant({ name: "ShortCircuitCo" });
    await recordGrowthEvent({
      idempotencyKey: `payment_cleared:stripe:in_${t.company.id}`,
      eventType: "payment_cleared",
      companyId: t.company.id,
      source: "stripe",
      sourceRef: "in_sc",
      occurredAt: at("2020-01-01T00:00:00Z"),
    });
    const ba = await t.as.post(`${base(t)}/bank-accounts`, {
      nameEn: "Main current",
      bankName: "Emirates NBD",
      currency: "AED",
    });
    expect(ba.status, ba.text).toBe(201);
    const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
      bankAccountId: ba.body.id,
      csvContent: [
        "Date,Description,Debit,Credit",
        "2026-10-05,SUPPLIER ONE,300.00,",
        "2026-10-06,SUPPLIER TWO,200.00,",
      ].join("\n"),
      acknowledgeAmbiguity: true,
    });
    expect(imp.status, imp.text).toBe(201);
    const list = await t.as.get(
      `${base(t)}/bank-statements/transactions?bankAccountId=${ba.body.id}`
    );
    const lines = (list.body as Array<{ id: string; description: string }>).slice();
    expect(lines).toHaveLength(2);
    const pay = (amount: number, date: string) =>
      postJournalEntry(t, {
        date,
        lines: [
          { code: "5000", debit: amount },
          { accountId: ba.body.glAccountId, credit: amount },
        ],
      });
    const j1 = await pay(300, "2026-10-05");
    const j2 = await pay(200, "2026-10-06");
    const byAmount = (n: number) => lines.find((l: any) => Math.abs(Number(l.amount)) === n)!;
    const first = byAmount(300);
    const second = byAmount(200);

    const targetQueries = (spy: ReturnType<typeof vi.spyOn>) =>
      spy.mock.calls.filter((c) => {
        const text = typeof c[0] === "string" ? c[0] : ((c[0] as { text?: string })?.text ?? "");
        return /entry_kind = 'opening'|origin = 'import'/.test(text);
      }).length;

    const spy = vi.spyOn(pool, "query");
    const r1 = await t.as.post(`${base(t)}/bank-statements/${first.id}/match`, {
      matchedType: "journal",
      matchedId: j1.id,
    });
    expect(r1.status, r1.text).toBe(201);
    expect(targetQueries(spy)).toBeGreaterThan(0);
    spy.mockClear();

    const r2 = await t.as.post(`${base(t)}/bank-statements/${second.id}/match`, {
      matchedType: "journal",
      matchedId: j2.id,
    });
    expect(r2.status, r2.text).toBe(201);
    expect(targetQueries(spy)).toBe(0);

    // Behaviour unchanged: exactly one first-action event, from the first reconciliation.
    const ev = await h.sql(
      `SELECT source, source_ref FROM growth_entity_events WHERE company_id = $1 AND event_type = 'first_eligible_action'`,
      [t.company.id]
    );
    expect(ev).toEqual([{ source: "bank_reconciled", source_ref: first.id }]);
  });
});
