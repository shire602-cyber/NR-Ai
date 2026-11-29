/**
 * C3 growth acquisition tasks: lifecycle and referral generators, idempotency, auto-close and cancel,
 * the append-only completion record, the dispatch gate's blocked-attempt record and admin-only access.
 * Nothing in these flows sends a message.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const G = "/api/internal/growth/tasks";

const ledger = () => import("../../server/services/growth/activation-ledger");
const prospects = () => import("../../server/services/growth/prospects");
const gen = () => import("../../server/services/growth/task-generator");
const dispatch = () => import("../../server/services/growth/task-dispatch");

const at = (iso: string) => new Date(iso);
const admin = (name = "TaskAdmin") => h.createTenant({ name, isAdmin: true });

const payment = (companyId: string, ref: string, when: Date) => ({
  idempotencyKey: `payment_cleared:stripe:${ref}`,
  eventType: "payment_cleared" as const,
  companyId,
  source: "stripe",
  sourceRef: ref,
  occurredAt: when,
});
const action = (companyId: string, when: Date) => ({
  idempotencyKey: `first_action:${companyId}`,
  eventType: "first_eligible_action" as const,
  companyId,
  source: "invoice_issued",
  sourceRef: "inv-1",
  occurredAt: when,
});

async function tasksFor(companyId: string) {
  return h.sql(`SELECT * FROM growth_tasks WHERE company_id = $1 ORDER BY due_at, kind`, [
    companyId,
  ]);
}
async function eventTypes(taskId: string) {
  const rows = await h.sql(
    `SELECT event_type FROM growth_task_events WHERE task_id = $1 ORDER BY occurred_at, id`,
    [taskId]
  );
  return rows.map((r: { event_type: string }) => r.event_type);
}
const count = async (table: string) =>
  Number((await h.sql(`SELECT COUNT(*)::int AS n FROM ${table}`))[0].n);

async function anonWithCsrf(method: "get" | "post", url: string, body?: unknown) {
  const csrf = await h.anon.get("/api/csrf-token");
  const cookie = csrf.headers
    .getSetCookie()
    .map((v) => v.split(";")[0])
    .join("; ");
  const opts = { headers: { cookie, "x-csrf-token": csrf.body.csrfToken } };
  return method === "get" ? h.anon.get(url, opts) : h.anon.post(url, body, opts);
}

describe("[C3] lifecycle generator", () => {
  it("[C3] creates setup_24h once payment has cleared without an action for 24h, and a rerun creates nothing", async () => {
    const { recordGrowthEvent } = await ledger();
    const { runLifecycleGenerator } = await gen();
    const t = await h.createTenant({ name: "SetupCo" });
    await recordGrowthEvent(payment(t.company.id, "in_s1", at("2027-02-01T08:00:00Z")));

    const early = await runLifecycleGenerator(at("2027-02-02T07:59:00Z"));
    expect(early.created).toBe(0);
    expect(await tasksFor(t.company.id)).toHaveLength(0);

    const first = await runLifecycleGenerator(at("2027-02-02T08:00:00Z"));
    expect(first.created).toBeGreaterThanOrEqual(1);
    const rows = await tasksFor(t.company.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "setup_24h",
      status: "open",
      business_key: `lifecycle:setup_24h:${t.company.id}`,
      owner_user_id: null,
    });
    expect(new Date(rows[0].due_at + "Z").toISOString()).toBe("2027-02-02T08:00:00.000Z");
    expect(await eventTypes(rows[0].id)).toEqual(["created"]);

    const before = await count("growth_tasks");
    const events = await count("growth_task_events");
    const again = await runLifecycleGenerator(at("2027-02-02T09:00:00Z"));
    expect(again).toMatchObject({ created: 0, skippedNotApplicable: 0, autoClosed: 0 });
    expect(await count("growth_tasks")).toBe(before);
    expect(await count("growth_task_events")).toBe(events);
  });

  it("[C3] auto-closes setup_24h and d7 when a first action arrives, with an auto_closed event and reason", async () => {
    const { recordGrowthEvent } = await ledger();
    const { runLifecycleGenerator } = await gen();
    const t = await h.createTenant({ name: "AutoCloseCo" });
    await recordGrowthEvent(payment(t.company.id, "in_a1", at("2027-02-01T08:00:00Z")));
    await runLifecycleGenerator(at("2027-02-08T09:00:00Z"));
    // setup_24h + migration_escalation_d7 (other tests' companies are in the same database)
    expect((await tasksFor(t.company.id)).map((r) => r.kind)).toEqual([
      "setup_24h",
      "migration_escalation_d7",
    ]);

    await recordGrowthEvent(action(t.company.id, at("2027-02-08T10:00:00Z")));
    await runLifecycleGenerator(at("2027-02-08T11:00:00Z"));
    const rows = await tasksFor(t.company.id);
    expect(rows.map((r) => [r.kind, r.status, r.outcome])).toEqual([
      ["setup_24h", "skipped_not_applicable", "condition_resolved"],
      ["migration_escalation_d7", "skipped_not_applicable", "condition_resolved"],
    ]);
    const detail = await h.sql(
      `SELECT event_type, actor_kind, reason FROM growth_task_events WHERE task_id = $1 ORDER BY occurred_at, id`,
      [rows[0].id]
    );
    expect(detail.map((d) => d.event_type)).toEqual(["created", "auto_closed"]);
    expect(detail[1]).toMatchObject({ actor_kind: "system" });
    expect(detail[1].reason).toMatch(/first action/);
  });

  it("[C3] records skipped_not_applicable for d7 when the action already exists at the checkpoint, then plans d14/d30/d45 off the activation", async () => {
    const { recordGrowthEvent } = await ledger();
    const { runLifecycleGenerator } = await gen();
    const t = await h.createTenant({ name: "ActivatedCo" });
    await recordGrowthEvent(payment(t.company.id, "in_b1", at("2027-02-01T08:00:00Z")));
    await recordGrowthEvent(action(t.company.id, at("2027-02-03T08:00:00Z")));
    await runLifecycleGenerator(at("2027-02-10T00:00:00Z"));
    const early = await tasksFor(t.company.id);
    expect(early.map((r) => [r.kind, r.status])).toEqual([
      ["setup_24h", "skipped_not_applicable"],
      ["migration_escalation_d7", "skipped_not_applicable"],
    ]);

    await runLifecycleGenerator(at("2027-03-25T00:00:00Z")); // activation 3 Feb + 14d, 30d, 45d
    const all = await tasksFor(t.company.id);
    const due = Object.fromEntries(
      all.map((r) => [r.kind, new Date(r.due_at + "Z").toISOString()])
    );
    expect(due.support_check_d14).toBe("2027-02-17T08:00:00.000Z");
    expect(due.close_referral_d30).toBe("2027-03-05T08:00:00.000Z");
    expect(due.renewal_review_d45).toBe("2027-03-20T08:00:00.000Z");
    expect(all.filter((r) => r.status === "open")).toHaveLength(3);
  });

  it("[C3] cancels open tasks when a refund reverses the activation", async () => {
    const { recordGrowthEvent } = await ledger();
    const { recordPaymentRefundedSafe } =
      await import("../../server/services/growth/payment-sources");
    const { runLifecycleGenerator } = await gen();
    const t = await h.createTenant({ name: "ReverseCo" });
    await recordGrowthEvent(payment(t.company.id, "in_r1", at("2027-02-01T08:00:00Z")));
    await recordGrowthEvent(action(t.company.id, at("2027-02-01T09:00:00Z")));
    await runLifecycleGenerator(at("2027-02-16T00:00:00Z"));
    expect((await tasksFor(t.company.id)).filter((r) => r.status === "open")).toHaveLength(1); // d14

    await recordPaymentRefundedSafe({
      companyId: t.company.id,
      source: "stripe",
      paymentRef: "in_r1",
      occurredAt: at("2027-02-16T08:00:00Z"),
    });
    const run = await runLifecycleGenerator(at("2027-02-16T09:00:00Z"));
    expect(run.cancelled).toBe(1);
    const d14 = (await tasksFor(t.company.id)).find((r) => r.kind === "support_check_d14")!;
    expect(d14.status).toBe("cancelled");
    expect(d14.outcome).toBe("subject_reversed");
    expect(await eventTypes(d14.id)).toEqual(["created", "cancelled"]);
    // Later checkpoints are never created for a reversed activation.
    await runLifecycleGenerator(at("2027-04-01T00:00:00Z"));
    expect((await tasksFor(t.company.id)).filter((r) => r.status === "open")).toHaveLength(0);
  });

  it("[C3] non-production companies get no tasks, and reclassifying cancels the open ones", async () => {
    const { recordGrowthEvent, setCompanyClassification } = await ledger();
    const { runLifecycleGenerator } = await gen();
    const demo = await h.createTenant({ name: "DemoTaskCo" });
    await setCompanyClassification({
      companyId: demo.company.id,
      classification: "staff_demo",
      setBy: null,
    });
    await recordGrowthEvent(payment(demo.company.id, "in_d1", at("2027-02-01T08:00:00Z")));
    await recordGrowthEvent(action(demo.company.id, at("2027-02-01T09:00:00Z")));
    await runLifecycleGenerator(at("2027-03-20T00:00:00Z"));
    expect(await tasksFor(demo.company.id)).toHaveLength(0);

    const live = await h.createTenant({ name: "LiveTaskCo" });
    await recordGrowthEvent(payment(live.company.id, "in_d2", at("2027-02-01T08:00:00Z")));
    await runLifecycleGenerator(at("2027-02-02T09:00:00Z"));
    expect((await tasksFor(live.company.id)).filter((r) => r.status === "open")).toHaveLength(1);
    await setCompanyClassification({
      companyId: live.company.id,
      classification: "sandbox",
      setBy: null,
    });
    const run = await runLifecycleGenerator(at("2027-02-02T10:00:00Z"));
    expect(run.cancelled).toBe(1);
    expect((await tasksFor(live.company.id))[0].status).toBe("cancelled");
  });

  it("[C3] a new task defaults to the owner of the linked prospect", async () => {
    const { recordGrowthEvent } = await ledger();
    const { ingestTouch, linkCompany, assignProspect } = await prospects();
    const { runLifecycleGenerator } = await gen();
    const staff = await admin("OwnerStaff");
    const t = await h.createTenant({ name: "OwnedCo" });
    const { prospectId } = await ingestTouch({
      source: "direct",
      externalId: "OWN-1",
      legalName: "Owned Prospect LLC",
      jurisdiction: "Dubai",
      payload: {},
    });
    await linkCompany(prospectId, t.company.id);
    await assignProspect(prospectId, { ownerUserId: staff.user.id });
    await recordGrowthEvent(payment(t.company.id, "in_o1", at("2027-02-01T08:00:00Z")));
    await runLifecycleGenerator(at("2027-02-02T09:00:00Z"));
    const [row] = await tasksFor(t.company.id);
    expect(row.owner_user_id).toBe(staff.user.id);
    expect(await eventTypes(row.id)).toEqual(["created", "assigned"]);
  });

  it("[C3] a subject that keeps failing backs off, then goes dead after the attempt limit", async () => {
    const { recordGrowthEvent } = await ledger();
    const { runLifecycleGenerator, recordFailure, MAX_GENERATOR_ATTEMPTS } = await gen();
    const t = await h.createTenant({ name: "FlakyCo" });
    await recordGrowthEvent(payment(t.company.id, "in_f1", at("2027-02-01T08:00:00Z")));
    await runLifecycleGenerator(at("2027-02-02T09:00:00Z"));
    const counts = {
      created: 0,
      skippedNotApplicable: 0,
      autoClosed: 0,
      cancelled: 0,
      failed: 0,
      dead: 0,
      backedOff: 0,
    };
    const now = at("2027-02-02T10:00:00Z");
    await recordFailure({ companyId: t.company.id }, new Error("boom"), counts, now);
    let [row] = await tasksFor(t.company.id);
    expect(row).toMatchObject({ attempts: 1, last_error: "boom", status: "open" });
    expect(new Date(row.next_attempt_at + "Z").getTime()).toBe(now.getTime() + 300_000);

    // While backed off the runner skips the company.
    const skipped = await runLifecycleGenerator(at("2027-02-02T10:01:00Z"));
    expect(skipped.backedOff).toBe(1);

    for (let i = 1; i < MAX_GENERATOR_ATTEMPTS; i++) {
      await recordFailure({ companyId: t.company.id }, new Error("boom"), counts, now);
    }
    [row] = await tasksFor(t.company.id);
    expect(row.status).toBe("dead");
    expect(counts.dead).toBe(1);
    const types = await eventTypes(row.id);
    expect(types.slice(-1)).toEqual(["dead"]);
    expect(types.filter((x) => x === "retry_scheduled")).toHaveLength(MAX_GENERATOR_ATTEMPTS - 1);
  });
});

describe("[C3] referral follow-up generator", () => {
  it("[C3] a referral touch gets a followup_1bd due one UAE business day later; a rerun creates nothing", async () => {
    const { ingestTouch } = await prospects();
    const { runFollowupGenerator } = await gen();
    // Friday 2027-03-12 15:00 Dubai -> due Monday 2027-03-15 15:00 Dubai.
    const { prospectId, touchId } = await ingestTouch({
      source: "practice_referral",
      externalId: "FU-1",
      receivedAt: at("2027-03-12T15:00:00+04:00"),
      legalName: "Followup Trading LLC",
      jurisdiction: "Dubai",
      payload: {},
    });
    const first = await runFollowupGenerator(at("2027-03-12T16:00:00+04:00"));
    expect(first.created).toBeGreaterThanOrEqual(1);
    const rows = await h.sql(`SELECT * FROM growth_tasks WHERE prospect_id = $1`, [prospectId]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "followup_1bd",
      status: "open",
      business_key: `prospect:followup_1bd:${prospectId}:${touchId}`,
    });
    expect(new Date(rows[0].due_at + "Z").toISOString()).toBe(
      at("2027-03-15T15:00:00+04:00").toISOString()
    );
    const again = await runFollowupGenerator(at("2027-03-12T17:00:00+04:00"));
    expect(again.created).toBe(0);
    expect(
      await h.sql(`SELECT 1 FROM growth_tasks WHERE prospect_id = $1`, [prospectId])
    ).toHaveLength(1);
  });

  it("[C3] non-referral sources get no follow-up; a prospect that leaves stage new auto-closes it", async () => {
    const { ingestTouch, transitionStage } = await prospects();
    const { runFollowupGenerator } = await gen();
    const staff = await admin("StageStaff");
    const direct = await ingestTouch({
      source: "direct",
      externalId: "FU-D",
      receivedAt: at("2027-03-10T10:00:00+04:00"),
      legalName: "Direct Source LLC",
      jurisdiction: "Dubai",
      payload: {},
    });
    const referral = await ingestTouch({
      source: "nr_referral",
      externalId: "FU-N",
      receivedAt: at("2027-03-10T10:00:00+04:00"),
      legalName: "Referral Source LLC",
      jurisdiction: "Dubai",
      payload: {},
    });
    await runFollowupGenerator(at("2027-03-10T11:00:00+04:00"));
    expect(
      await h.sql(`SELECT 1 FROM growth_tasks WHERE prospect_id = $1`, [direct.prospectId])
    ).toHaveLength(0);
    const [task] = await h.sql(`SELECT id, status FROM growth_tasks WHERE prospect_id = $1`, [
      referral.prospectId,
    ]);
    expect(task.status).toBe("open");

    await transitionStage(referral.prospectId, { stage: "qualified" }, staff.user.id);
    const run = await runFollowupGenerator(at("2027-03-10T12:00:00+04:00"));
    expect(run.autoClosed).toBe(1);
    const [closed] = await h.sql(`SELECT status, outcome, note FROM growth_tasks WHERE id = $1`, [
      task.id,
    ]);
    expect(closed).toMatchObject({
      status: "skipped_not_applicable",
      outcome: "condition_resolved",
    });
    expect(closed.note).toMatch(/qualified/);
    expect(await eventTypes(task.id)).toEqual(["created", "auto_closed"]);
  });
});

describe("[C3] append-only completion record and dispatch gate", () => {
  async function oneTask() {
    const { ingestTouch } = await prospects();
    const { runFollowupGenerator } = await gen();
    const p = await ingestTouch({
      source: "abc_crm",
      externalId: `AO-${randomUUID()}`,
      receivedAt: at("2027-03-10T10:00:00+04:00"),
      legalName: `Append Only ${randomUUID().slice(0, 6)} LLC`,
      jurisdiction: "Dubai",
      payload: {},
    });
    await runFollowupGenerator(at("2027-03-10T11:00:00+04:00"));
    const [task] = await h.sql(`SELECT * FROM growth_tasks WHERE prospect_id = $1`, [p.prospectId]);
    return task;
  }

  it("[C3] growth_task_events rejects UPDATE and DELETE", async () => {
    const task = await oneTask();
    await expect(
      h.sql(`UPDATE growth_task_events SET reason = 'edited' WHERE task_id = $1`, [task.id])
    ).rejects.toThrow(/append-only/);
    await expect(
      h.sql(`DELETE FROM growth_task_events WHERE task_id = $1`, [task.id])
    ).rejects.toThrow(/append-only/);
    expect((await eventTypes(task.id)).length).toBeGreaterThan(0);
  });

  it("[C3] a blocked dispatch attempt leaves a dispatch_blocked event and nothing is enqueued", async () => {
    const { attemptDispatch } = await dispatch();
    const task = await oneTask();
    const outboxBefore = await count("email_outbox");
    const decision = await attemptDispatch(task.id, "email", {
      now: at("2027-03-10T11:00:00+04:00"),
    });
    expect(decision).toMatchObject({ allowed: false, code: "SENDING_NOT_AUTHORIZED" });
    const events = await h.sql(
      `SELECT event_type, actor_kind, detail FROM growth_task_events WHERE task_id = $1 AND event_type = 'dispatch_blocked'`,
      [task.id]
    );
    expect(events).toHaveLength(1);
    expect(events[0].detail).toMatchObject({ channel: "email", code: "SENDING_NOT_AUTHORIZED" });
    expect(await count("email_outbox")).toBe(outboxBefore);
  });

  it("[C3] a business key that was already dispatched on a channel is blocked as a duplicate", async () => {
    const { attemptDispatch, readDispatchConfig } = await dispatch();
    const task = await oneTask();
    await h.sql(
      `INSERT INTO growth_task_events (task_id, event_type, actor_kind, detail) VALUES ($1, 'dispatched', 'system', $2)`,
      [task.id, JSON.stringify({ channel: "email" })]
    );
    const decision = await attemptDispatch(task.id, "email", {
      now: at("2027-03-10T11:00:00+04:00"),
      config: readDispatchConfig({ GROWTH_SENDING_AUTHORIZED_CHANNELS: "email" }),
    });
    expect(decision).toMatchObject({ allowed: false, code: "DUPLICATE_DISPATCH" });
  });

  it("[C3] a suppressed contact is blocked at dispatch", async () => {
    const { attemptDispatch, readDispatchConfig } = await dispatch();
    const { ingestTouch } = await prospects();
    const { recordOptOut } = await import("../../server/services/growth/prospect-suppression");
    const { runFollowupGenerator } = await gen();
    const email = `optout-${randomUUID().slice(0, 6)}@example.com`;
    const p = await ingestTouch({
      source: "nr_referral",
      externalId: `SUP-${randomUUID()}`,
      receivedAt: at("2027-03-10T10:00:00+04:00"),
      legalName: `Suppressed ${randomUUID().slice(0, 6)} LLC`,
      jurisdiction: "Dubai",
      contact: { fullName: "Opt Out", email },
      payload: {},
    });
    await runFollowupGenerator(at("2027-03-10T11:00:00+04:00"));
    const [task] = await h.sql(`SELECT id FROM growth_tasks WHERE prospect_id = $1`, [
      p.prospectId,
    ]);
    const [contact] = await h.sql(
      `SELECT id FROM growth_prospect_contacts WHERE prospect_id = $1`,
      [p.prospectId]
    );
    await recordOptOut({
      contactId: contact.id,
      source: "test",
      reason: "asked to stop",
      actor: null,
    });
    const decision = await attemptDispatch(task.id, "email", {
      now: at("2027-03-10T11:00:00+04:00"),
      config: readDispatchConfig({ GROWTH_SENDING_AUTHORIZED_CHANNELS: "email" }),
      recipient: { id: contact.id, email },
    });
    expect(decision).toMatchObject({ allowed: false, code: "RECIPIENT_SUPPRESSED" });
  });
});

describe("[C3] internal task API", () => {
  const endpoints: Array<[string, string, unknown?]> = [
    ["get", G],
    ["post", `${G}/run`, {}],
    ["get", `${G}/${randomUUID()}`],
    ["post", `${G}/${randomUUID()}/assign`, { ownerUserId: null }],
    ["post", `${G}/${randomUUID()}/start`, {}],
    ["post", `${G}/${randomUUID()}/complete`, { outcome: "completed", note: "done" }],
    ["post", `${G}/${randomUUID()}/cancel`, { reason: "no longer needed" }],
  ];

  it("[C3] anonymous callers get 401", async () => {
    for (const [method, url, body] of endpoints) {
      const r = await anonWithCsrf(method as "get" | "post", url, body);
      expect(r.status, `${method} ${url}`).toBe(401);
    }
  });

  it("[C3] non-admin users, even company owners, get 403", async () => {
    const owner: Tenant = await h.createTenant({ name: "PlainOwner" });
    for (const [method, url, body] of endpoints) {
      const r = await (owner.as as any)[method](url, body);
      expect(r.status, `${method} ${url}`).toBe(403);
    }
  });

  it("[C3] an admin runs the generators, lists, assigns, starts and completes with a visible record", async () => {
    const { recordGrowthEvent } = await ledger();
    const a = await admin("ApiAdmin");
    const co = await h.createTenant({ name: "ApiCo" });
    // A payment 25h ago (real clock: the route runs the generator at the current time).
    await recordGrowthEvent(
      payment(co.company.id, "in_api1", new Date(Date.now() - 25 * 3_600_000))
    );

    const run = await a.as.post(`${G}/run`, {});
    expect(run.status, run.text).toBe(200);
    expect(run.body.lifecycle.created).toBeGreaterThanOrEqual(1);

    const list = await a.as.get(`${G}?status=open&kind=setup_24h&due=today`);
    expect(list.status, list.text).toBe(200);
    const mine = list.body.tasks.find((t: any) => t.companyId === co.company.id);
    expect(mine).toBeTruthy();
    expect(mine.dueAt).toBeTruthy();
    const unassigned = await a.as.get(`${G}?owner=unassigned&kind=setup_24h`);
    expect(unassigned.body.tasks.some((t: any) => t.id === mine.id)).toBe(true);

    // outcome and note are both required
    expect((await a.as.post(`${G}/${mine.id}/complete`, { outcome: "completed" })).status).toBe(
      400
    );
    expect((await a.as.post(`${G}/${mine.id}/complete`, { note: "called them" })).status).toBe(400);
    expect((await a.as.post(`${G}/${mine.id}/cancel`, {})).status).toBe(400);
    expect((await a.as.post(`${G}/${mine.id}/start`, { extra: 1 })).status).toBe(400);

    const nonStaff = await h.createTenant({ name: "NotStaffOwner" });
    const bad = await a.as.post(`${G}/${mine.id}/assign`, { ownerUserId: nonStaff.user.id });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe("GROWTH_OWNER_INVALID");

    expect((await a.as.post(`${G}/${mine.id}/assign`, { ownerUserId: a.user.id })).status).toBe(
      200
    );
    const started = await a.as.post(`${G}/${mine.id}/start`, {});
    expect(started.body.status).toBe("in_progress");
    const done = await a.as.post(`${G}/${mine.id}/complete`, {
      outcome: "reached_customer",
      note: "Walked the owner through the first invoice",
    });
    expect(done.status, done.text).toBe(200);
    expect(done.body).toMatchObject({
      status: "done",
      outcome: "reached_customer",
      completedBy: a.user.id,
    });

    const detail = await a.as.get(`${G}/${mine.id}`);
    expect(detail.body.events.map((e: any) => e.eventType)).toEqual([
      "created",
      "assigned",
      "started",
      "completed",
    ]);
    expect(detail.body.events[3]).toMatchObject({
      actorUserId: a.user.id,
      reason: "Walked the owner through the first invoice",
    });

    // Closed tasks cannot be completed or cancelled again.
    const twice = await a.as.post(`${G}/${mine.id}/complete`, {
      outcome: "completed",
      note: "second attempt",
    });
    expect(twice.status).toBe(409);
    expect(twice.body.code).toBe("GROWTH_TASK_NOT_ACTIVE");
    expect((await a.as.post(`${G}/${mine.id}/cancel`, { reason: "too late" })).status).toBe(409);

    // A rerun of the generators creates no second task for the same company and kind.
    await a.as.post(`${G}/run`, {});
    const rows = await h.sql(`SELECT 1 FROM growth_tasks WHERE business_key = $1`, [
      `lifecycle:setup_24h:${co.company.id}`,
    ]);
    expect(rows).toHaveLength(1);

    const audits = await h.sql(
      `SELECT action FROM audit_logs WHERE resource_type = 'growth_task' AND resource_id = $1 ORDER BY created_at`,
      [mine.id]
    );
    expect(audits.map((r: any) => r.action)).toEqual([
      "growth.task_assign",
      "growth.task_start",
      "growth.task_complete",
    ]);
  });

  it("[C3] cancel requires a reason, records who cancelled, and unknown tasks are 404", async () => {
    const { ingestTouch } = await prospects();
    const { runFollowupGenerator } = await gen();
    const a = await admin("CancelAdmin");
    const p = await ingestTouch({
      source: "abc_crm",
      externalId: `CAN-${randomUUID()}`,
      receivedAt: new Date(),
      legalName: `Cancel Me ${randomUUID().slice(0, 6)} LLC`,
      jurisdiction: "Dubai",
      payload: {},
    });
    await runFollowupGenerator(new Date());
    const [task] = await h.sql(`SELECT id FROM growth_tasks WHERE prospect_id = $1`, [
      p.prospectId,
    ]);
    const cancelled = await a.as.post(`${G}/${task.id}/cancel`, {
      reason: "Duplicate of a manual call",
    });
    expect(cancelled.status, cancelled.text).toBe(200);
    expect(cancelled.body).toMatchObject({ status: "cancelled", completedBy: a.user.id });
    expect(await eventTypes(task.id)).toEqual(["created", "cancelled"]);

    const missing = await a.as.get(`${G}/${randomUUID()}`);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("GROWTH_TASK_NOT_FOUND");
    expect((await a.as.get(`${G}/not-a-uuid`)).status).toBe(400);
  });
});
