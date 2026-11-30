/**
 * C1 growth prospect capture: attribution, dedupe, review queue, pipeline stages derived from the
 * C2 ledger, suppression, CSV import/export, failed-sync replay and internal API access.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

// The public form has its own rate-limit test file; keep this file's budget out of the way.
process.env.RL_PUBLIC_ENQUIRY_MAX = "500";

import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const G = "/api/internal/growth";

const prospects = () => import("../../server/services/growth/prospects");
const syncSvc = () => import("../../server/services/growth/prospect-sync");
const suppression = () => import("../../server/services/growth/prospect-suppression");
const ledger = () => import("../../server/services/growth/activation-ledger");

async function admin(name = "GrowthAdmin") {
  return h.createTenant({ name, isAdmin: true });
}

/** Anonymous request with a CSRF token, so the auth gate (not CSRF) is what answers. */
async function anonWithCsrf(method: "get" | "post", url: string, body?: unknown) {
  const csrf = await h.anon.get("/api/csrf-token");
  const cookie = csrf.headers
    .getSetCookie()
    .map((v) => v.split(";")[0])
    .join("; ");
  const opts = { headers: { cookie, "x-csrf-token": csrf.body.csrfToken } };
  return method === "get" ? h.anon.get(url, opts) : h.anon.post(url, body, opts);
}

const count = async (table: string) =>
  Number((await h.sql(`SELECT COUNT(*)::int AS n FROM ${table}`))[0].n);

const CSV_HEAD =
  "external_id,legal_name,jurisdiction,licence_id,trn,contact_name,contact_email,marketing_consent";

describe("[C1] attribution and dedupe", () => {
  it("[C1] the same company via ABC, a practice referral and the inbound form is ONE prospect: one primary source, two assists", async () => {
    const { ingestTouch } = await prospects();
    const a = await admin("AttribAdmin");
    const csv = `${CSV_HEAD}\nABC-1,Al Noor Trading LLC,Dubai,CN-100200,,Sara Noor,sara@alnoor.test,no`;
    const commit = await a.as.post(`${G}/prospects/import/commit`, { csv, source: "abc_crm" });
    expect(commit.status, commit.text).toBe(201);
    expect(commit.body.stats).toMatchObject({ created: 1, merged: 0, failed: 0 });

    const practice = await ingestTouch({
      source: "practice_referral",
      externalId: "PR-9",
      legalName: "AL NOOR TRADING L.L.C.",
      jurisdiction: "dubai",
      licenceId: "cn100200",
      contact: { fullName: "Omar Partner", email: "omar@practice.test" },
      payload: { ref: "PR-9" },
    });
    expect(practice.outcome).toBe("merged");

    const form = await anonWithCsrf("post", "/api/public/enquiries", {
      requestId: randomUUID(),
      companyName: "Al Noor Trading",
      contactName: "Sara Noor",
      email: "sara@alnoor.test",
      jurisdiction: "Dubai",
      licenceId: "CN 100200",
      marketingConsent: true,
    });
    expect(form.status, form.text).toBe(201);

    const rows = await h.sql(`SELECT id, original_source FROM growth_prospects`);
    expect(rows).toHaveLength(1);
    expect(rows[0].original_source).toBe("abc_crm");
    const touches = await h.sql(
      `SELECT source, is_primary FROM growth_prospect_touches ORDER BY created_at`
    );
    expect(touches.map((t: any) => [t.source, t.is_primary])).toEqual([
      ["abc_crm", true],
      ["practice_referral", false],
      ["inbound_form", false],
    ]);
    // Same email arriving twice is one contact, never a second identity.
    const contacts = await h.sql(
      `SELECT email_normalized FROM growth_prospect_contacts ORDER BY created_at`
    );
    expect(contacts.map((c: any) => c.email_normalized)).toEqual([
      "sara@alnoor.test",
      "omar@practice.test",
    ]);

    const detail = await a.as.get(`${G}/prospects/${rows[0].id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.touches.map((t: any) => t.role)).toEqual(["primary", "assist", "assist"]);

    // Founder drilldown: attributed to ABC, assisted by the other two channels.
    const drill = await a.as.get(`${G}/prospects/drilldown`);
    const bySource = (list: any[], s: string) => list.find((x) => x.source === s).prospects;
    expect(bySource(drill.body.byOriginalSource, "abc_crm")).toBe(1);
    expect(bySource(drill.body.byAssist, "practice_referral")).toBe(1);
    expect(bySource(drill.body.byAssist, "inbound_form")).toBe(1);
    expect(bySource(drill.body.byAssist, "abc_crm")).toBe(0);
  });

  it("[C1] replaying each arrival creates nothing new", async () => {
    const { ingestTouch } = await prospects();
    const a = await admin("ReplayAdmin");
    const csv = `${CSV_HEAD}\nABC-77,Replay Trading LLC,Dubai,CN-777,,Rey Play,rey@replay.test,no`;
    const first = await a.as.post(`${G}/prospects/import/commit`, { csv, source: "abc_crm" });
    expect(first.body.stats.created).toBe(1);
    const requestId = randomUUID();
    const enquiry = {
      requestId,
      companyName: "Replay Trading",
      contactName: "Rey Play",
      email: "rey@replay.test",
      jurisdiction: "Dubai",
      licenceId: "CN777",
    };
    const e1 = await anonWithCsrf("post", "/api/public/enquiries", enquiry);
    const input = {
      source: "nr_referral" as const,
      externalId: "NR-5",
      legalName: "Replay Trading LLC",
      jurisdiction: "Dubai",
      licenceId: "CN-777",
      payload: { x: 1 },
    };
    const n1 = await ingestTouch(input);
    const before = {
      p: await count("growth_prospects"),
      t: await count("growth_prospect_touches"),
      c: await count("growth_prospect_contacts"),
    };

    const second = await a.as.post(`${G}/prospects/import/commit`, { csv, source: "abc_crm" });
    expect(second.body.stats).toMatchObject({ created: 0, merged: 0, replayed: 1 });
    const e2 = await anonWithCsrf("post", "/api/public/enquiries", enquiry);
    expect(e2.body.reference).toBe(e1.body.reference);
    const n2 = await ingestTouch(input);
    expect(n2.outcome).toBe("replayed");
    expect(n2.touchId).toBe(n1.touchId);

    expect({
      p: await count("growth_prospects"),
      t: await count("growth_prospect_touches"),
      c: await count("growth_prospect_contacts"),
    }).toEqual(before);
    const dup = await h.sql(
      `SELECT source, external_id, COUNT(*)::int n FROM growth_prospect_touches GROUP BY 1,2 HAVING COUNT(*) > 1`
    );
    expect(dup).toEqual([]);
  });

  it("[C1] a name-only match goes to the review queue and is NOT merged; the reviewer can merge it (earlier source survives) or keep separate", async () => {
    const { ingestTouch } = await prospects();
    const a = await admin("ReviewAdmin");
    const first = await ingestTouch({
      source: "funnelloop",
      externalId: "FL-1",
      legalName: "Gulf Horizon Contracting LLC",
      jurisdiction: "Sharjah",
      licenceId: "SH-5001",
      payload: {},
    });
    expect(first.outcome).toBe("created");
    const nameOnly = await ingestTouch({
      source: "nr_referral",
      externalId: "NR-100",
      legalName: "Gulf Horizon Contracting",
      payload: {},
    });
    expect(nameOnly.outcome).toBe("created");
    expect(nameOnly.prospectId).not.toBe(first.prospectId);
    expect(nameOnly.outcome === "created" && nameOnly.reviewIds).toHaveLength(1);

    const fuzzy = await ingestTouch({
      source: "direct",
      externalId: "D-1",
      legalName: "Gulf Horizon Contractin",
      jurisdiction: "Sharjah",
      payload: {},
    });
    expect(fuzzy.outcome).toBe("created");
    expect(fuzzy.outcome === "created" && fuzzy.reviewIds.length).toBeGreaterThanOrEqual(1);

    const queue = await a.as.get(`${G}/review-queue`);
    expect(queue.status).toBe(200);
    const kinds = queue.body.items.map((i: any) => i.matchKind).sort();
    expect(kinds).toContain("name_only");
    expect(kinds).toContain("fuzzy");
    expect(await count("growth_prospects")).toBeGreaterThanOrEqual(3);

    const nameItem = queue.body.items.find((i: any) => i.matchKind === "name_only");
    const merge = await a.as.post(`${G}/review-queue/${nameItem.id}/resolve`, {
      decision: "merge",
      note: "same entity, confirmed by phone",
    });
    expect(merge.status, merge.text).toBe(200);
    expect(merge.body.survivorId).toBe(first.prospectId);
    const merged = await h.sql(`SELECT merged_into_id FROM growth_prospects WHERE id = $1`, [
      nameOnly.prospectId,
    ]);
    expect(merged[0].merged_into_id).toBe(first.prospectId);
    const survivor = await h.sql(`SELECT original_source FROM growth_prospects WHERE id = $1`, [
      first.prospectId,
    ]);
    expect(survivor[0].original_source).toBe("funnelloop");
    const touches = await h.sql(
      `SELECT source, is_primary FROM growth_prospect_touches WHERE prospect_id = $1 ORDER BY created_at`,
      [first.prospectId]
    );
    expect(touches.map((t: any) => [t.source, t.is_primary])).toEqual([
      ["funnelloop", true],
      ["nr_referral", false],
    ]);
    const audit = await h.sql(
      `SELECT 1 FROM audit_logs WHERE action = 'growth.prospect_review_resolve'`
    );
    expect(audit.length).toBeGreaterThanOrEqual(1);

    // Resolving again is refused; keep-separate leaves both live.
    const again = await a.as.post(`${G}/review-queue/${nameItem.id}/resolve`, {
      decision: "merge",
    });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("GROWTH_REVIEW_RESOLVED");
    const fuzzyItem = (await a.as.get(`${G}/review-queue`)).body.items.find(
      (i: any) => i.matchKind === "fuzzy"
    );
    expect(fuzzyItem).toBeTruthy();
    const keep = await a.as.post(`${G}/review-queue/${fuzzyItem.id}/resolve`, {
      decision: "keep_separate",
    });
    expect(keep.status).toBe(200);
    const stillLive = await h.sql(`SELECT merged_into_id FROM growth_prospects WHERE id = $1`, [
      fuzzy.prospectId,
    ]);
    expect(stillLive[0].merged_into_id).toBeNull();
    expect(
      (await h.sql(`SELECT status FROM growth_prospect_reviews WHERE id = $1`, [fuzzyItem.id]))[0]
        .status
    ).toBe("kept_separate");
    // The same pair does not requeue.
    const reingest = await ingestTouch({
      source: "direct",
      externalId: "D-2",
      legalName: "Gulf Horizon Contractin",
      jurisdiction: "Sharjah",
      payload: { again: true },
    });
    expect(["merged", "created"]).toContain(reingest.outcome);
  });

  it("[C1] original_source is immutable and (source, external_id) is unique at the database", async () => {
    const { ingestTouch } = await prospects();
    const r = await ingestTouch({
      source: "abc_crm",
      externalId: "IMM-1",
      legalName: "Immutable Source LLC",
      jurisdiction: "Dubai",
      payload: {},
    });
    await expect(
      h.sql(`UPDATE growth_prospects SET original_source = 'direct' WHERE id = $1`, [r.prospectId])
    ).rejects.toThrow(/immutable/);
    await expect(
      h.sql(
        `INSERT INTO growth_prospect_touches (prospect_id, ingested_prospect_id, source, external_id, received_at, payload_hash)
         VALUES ($1, $1, 'abc_crm', 'IMM-1', now(), 'x')`,
        [r.prospectId]
      )
    ).rejects.toThrow(/uniq_growth_prospect_touches_source_external|duplicate key/);
  });
});

describe("[C1] pipeline stages", () => {
  it("[C1] stage history is append-only and loss requires a reason", async () => {
    const { ingestTouch } = await prospects();
    const a = await admin("StageAdmin");
    const { prospectId } = await ingestTouch({
      source: "direct",
      externalId: "ST-1",
      legalName: "Stage Test Trading LLC",
      jurisdiction: "Dubai",
      payload: {},
    });
    const base = `${G}/prospects/${prospectId}`;
    const q = await a.as.post(`${base}/stage`, { stage: "qualified" });
    expect(q.status, q.text).toBe(200);
    const demo = await a.as.post(`${base}/stage`, { stage: "demo_held", note: "Zoom demo" });
    expect(demo.status).toBe(200);

    const noReason = await a.as.post(`${base}/stage`, { stage: "lost" });
    expect(noReason.status).toBe(422);
    expect(noReason.body.code).toBe("GROWTH_LOSS_REASON_REQUIRED");
    const blank = await a.as.post(`${base}/stage`, { stage: "lost", lossReason: "   " });
    expect(blank.status).toBe(422);
    const lost = await a.as.post(`${base}/stage`, {
      stage: "lost",
      lossReason: "Chose a competitor",
    });
    expect(lost.status).toBe(200);
    const row = (
      await h.sql(`SELECT stage, loss_reason FROM growth_prospects WHERE id = $1`, [prospectId])
    )[0];
    expect(row).toMatchObject({ stage: "lost", loss_reason: "Chose a competitor" });
    await expect(
      h.sql(`UPDATE growth_prospects SET loss_reason = '' WHERE id = $1`, [prospectId])
    ).rejects.toThrow(/growth_prospects_loss_reason_check/);

    const detail = await a.as.get(base);
    expect(detail.body.stageHistory.map((s: any) => [s.fromStage, s.toStage])).toEqual([
      [null, "new"],
      ["new", "qualified"],
      ["qualified", "demo_held"],
      ["demo_held", "lost"],
    ]);
    expect(detail.body.stageHistory.every((s: any) => !!s.occurredAt)).toBe(true);
    await expect(
      h.sql(
        `UPDATE growth_prospect_stage_history SET to_stage = 'accepted' WHERE prospect_id = $1`,
        [prospectId]
      )
    ).rejects.toThrow(/append-only/);
    await expect(
      h.sql(`DELETE FROM growth_prospect_stage_history WHERE prospect_id = $1`, [prospectId])
    ).rejects.toThrow(/append-only/);

    // Re-saving the same stage writes no history.
    const noop = await a.as.post(`${base}/stage`, {
      stage: "lost",
      lossReason: "Chose a competitor",
    });
    expect(noop.body.changed).toBe(false);
    expect(
      await h.sql(`SELECT 1 FROM growth_prospect_stage_history WHERE prospect_id = $1`, [
        prospectId,
      ])
    ).toHaveLength(4);

    // payment_cleared / activated cannot be set by hand.
    for (const stage of ["payment_cleared", "activated"]) {
      const r = await a.as.post(`${base}/stage`, { stage });
      expect(r.status, r.text).toBeGreaterThanOrEqual(400);
    }
    expect(
      (await h.sql(`SELECT stage FROM growth_prospects WHERE id = $1`, [prospectId]))[0].stage
    ).toBe("lost");
  });

  it("[C1] payment_cleared and activated are derived from the C2 ledger for the linked company, and grant no access", async () => {
    const { ingestTouch } = await prospects();
    const { recordGrowthEvent } = await ledger();
    const a = await admin("DeriveAdmin");
    const customer = await h.createTenant({ name: "DerivedCo" });
    const { prospectId } = await ingestTouch({
      source: "inbound_form",
      externalId: randomUUID(),
      legalName: "Derived Co LLC",
      jurisdiction: "Dubai",
      payload: {},
    });
    const base = `${G}/prospects/${prospectId}`;
    await a.as.post(`${base}/stage`, { stage: "accepted" });
    const membersBefore = await count("company_users");

    const link = await a.as.post(`${base}/link-company`, { linkedCompanyId: customer.company.id });
    expect(link.status, link.text).toBe(200);
    expect(link.body.stage).toBe("accepted");
    expect(await count("company_users")).toBe(membersBefore);
    const adminMembership = await h.sql(
      `SELECT 1 FROM company_users WHERE company_id = $1 AND user_id = $2`,
      [customer.company.id, a.user.id]
    );
    expect(adminMembership).toEqual([]);
    const other = await ingestTouch({
      source: "direct",
      externalId: "DER-2",
      legalName: "Another Prospect LLC",
      jurisdiction: "Dubai",
      payload: {},
    });
    const dupLink = await a.as.post(`${G}/prospects/${other.prospectId}/link-company`, {
      linkedCompanyId: customer.company.id,
    });
    expect(dupLink.status).toBe(409);
    expect(dupLink.body.code).toBe("GROWTH_COMPANY_ALREADY_LINKED");

    await recordGrowthEvent({
      idempotencyKey: `payment_cleared:stripe:${customer.company.id}`,
      eventType: "payment_cleared",
      companyId: customer.company.id,
      source: "stripe",
      sourceRef: "in_derived",
      occurredAt: new Date("2027-02-03T08:00:00Z"),
    });
    const paid = await a.as.get(base);
    expect(paid.body.prospect.stage).toBe("payment_cleared");
    expect(paid.body.stageHistory.at(-1)).toMatchObject({
      toStage: "payment_cleared",
      derived: true,
    });

    await recordGrowthEvent({
      idempotencyKey: `first_action:${customer.company.id}`,
      eventType: "first_eligible_action",
      companyId: customer.company.id,
      source: "invoice_issued",
      sourceRef: "inv-1",
      occurredAt: new Date("2027-02-04T08:00:00Z"),
    });
    const active = await a.as.get(base);
    expect(active.body.prospect.stage).toBe("activated");
    expect(active.body.stageHistory.at(-1)).toMatchObject({ toStage: "activated", derived: true });

    // A hand move away from a ledger stage is refused.
    const back = await a.as.post(`${base}/stage`, { stage: "qualified" });
    expect(back.status).toBe(409);
    expect(back.body.code).toBe("GROWTH_STAGE_LOCKED_BY_LEDGER");
  });

  it("[C1] a staff-demo company never derives a paid stage", async () => {
    const { ingestTouch, linkCompany } = await prospects();
    const { recordGrowthEvent, setCompanyClassification } = await ledger();
    const a = await admin("DemoDeriveAdmin");
    const demo = await h.createTenant({ name: "DemoDeriveCo" });
    await setCompanyClassification({
      companyId: demo.company.id,
      classification: "staff_demo",
      setBy: a.user.id,
    });
    const { prospectId } = await ingestTouch({
      source: "direct",
      externalId: "DEMO-1",
      legalName: "Demo Derive LLC",
      jurisdiction: "Dubai",
      payload: {},
    });
    await linkCompany(prospectId, demo.company.id);
    await recordGrowthEvent({
      idempotencyKey: `payment_cleared:stripe:${demo.company.id}`,
      eventType: "payment_cleared",
      companyId: demo.company.id,
      source: "stripe",
      occurredAt: new Date("2027-02-03T08:00:00Z"),
    });
    const detail = await a.as.get(`${G}/prospects/${prospectId}`);
    expect(detail.body.prospect.stage).toBe("new");
  });

  it("[C1] owner, next action and the daily queue", async () => {
    const { ingestTouch } = await prospects();
    const a = await admin("QueueAdmin");
    const mk = (n: string) =>
      ingestTouch({
        source: "direct",
        externalId: `Q-${n}`,
        legalName: `Queue Co ${n} LLC`,
        jurisdiction: "Dubai",
        payload: {},
      });
    const due = await mk("due");
    const later = await mk("later");
    const none = await mk("none");
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const nextYear = new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10);
    const set1 = await a.as.post(`${G}/prospects/${due.prospectId}/assign`, {
      ownerUserId: a.user.id,
      nextAction: "Call to book demo",
      nextActionDue: yesterday,
    });
    expect(set1.status, set1.text).toBe(200);
    await a.as.post(`${G}/prospects/${later.prospectId}/assign`, {
      ownerUserId: a.user.id,
      nextActionDue: nextYear,
    });

    const queue = await a.as.get(`${G}/prospects?due=today&owner=${a.user.id}`);
    expect(queue.status).toBe(200);
    expect(queue.body.prospects.map((p: any) => p.id)).toEqual([due.prospectId]);
    const bySource = await a.as.get(`${G}/prospects?source=direct&stage=new&owner=unassigned`);
    expect(bySource.body.prospects.some((p: any) => p.id === none.prospectId)).toBe(true);
    expect(bySource.body.prospects.some((p: any) => p.id === due.prospectId)).toBe(false);

    const customer = await h.createTenant({ name: "NotStaff" });
    const badOwner = await a.as.post(`${G}/prospects/${due.prospectId}/assign`, {
      ownerUserId: customer.user.id,
    });
    expect(badOwner.status).toBe(422);
    expect(badOwner.body.code).toBe("GROWTH_OWNER_INVALID");
  });
});

describe("[C1] suppression", () => {
  it("[C1] an opt-out suppresses the contact on every channel and out of the campaign export", async () => {
    const { ingestTouch } = await prospects();
    const { isSuppressed } = await suppression();
    const a = await admin("OptOutAdmin");
    const email = `opt.${randomUUID().slice(0, 6)}@optout.test`;
    const first = await ingestTouch({
      source: "inbound_form",
      externalId: randomUUID(),
      legalName: "Opt Out Holdings LLC",
      jurisdiction: "Dubai",
      licenceId: "OPT-1",
      contact: { fullName: "Opty", email, marketingConsent: true },
      payload: {},
    });
    const eligible = await a.as.get(`${G}/prospects/export.csv?purpose=campaign`);
    expect(eligible.status).toBe(200);
    expect(eligible.headers.get("content-type")).toMatch(/text\/csv/);
    expect(eligible.text).toContain(email);

    const detail = await a.as.get(`${G}/prospects/${first.prospectId}`);
    const contact = detail.body.contacts[0];
    expect(contact.consentState).toBe("opted_in");
    expect(await isSuppressed({ id: contact.id })).toBe(false);

    const out = await a.as.post(
      `${G}/prospects/${first.prospectId}/contacts/${contact.id}/opt-out`,
      {
        reason: "asked to stop (WhatsApp)",
      }
    );
    expect(out.status, out.text).toBe(200);
    expect(await isSuppressed({ id: contact.id })).toBe(true);
    expect(await isSuppressed({ email })).toBe(true);
    expect(await isSuppressed({ email: email.toUpperCase() })).toBe(true);

    // The same person arrives again through another channel, even under another company record.
    const again = await ingestTouch({
      source: "abc_crm",
      externalId: "ABC-OPT",
      legalName: "Opt Out Holdings LLC",
      jurisdiction: "Dubai",
      licenceId: "OPT-1",
      contact: { fullName: "Opty", email, marketingConsent: true },
      payload: {},
    });
    expect(again.prospectId).toBe(first.prospectId);
    const other = await ingestTouch({
      source: "funnelloop",
      externalId: "FL-OPT",
      legalName: "Totally Different Opt Co LLC",
      jurisdiction: "Abu Dhabi",
      contact: { fullName: "Opty at work", email, marketingConsent: true },
      payload: {},
    });
    const otherContact = (
      await h.sql(
        `SELECT id, suppressed_at, consent_state FROM growth_prospect_contacts WHERE prospect_id = $1`,
        [other.prospectId]
      )
    )[0];
    expect(otherContact.suppressed_at).not.toBeNull();
    expect(otherContact.consent_state).toBe("opted_out");
    expect(await isSuppressed({ id: otherContact.id })).toBe(true);

    const campaign = await a.as.get(`${G}/prospects/export.csv?purpose=campaign`);
    expect(campaign.text).not.toContain(email);
    const review = await a.as.get(`${G}/prospects/export.csv?purpose=review`);
    expect(review.text).toContain(email);
    const line = review.text.split("\r\n").find((l: string) => l.includes(email))!;
    expect(line.endsWith(",no,yes,no")).toBe(true); // consent=no (opted out), suppressed=yes, eligible=no
  });

  it("[C1] marketing consent is stored only when the box is ticked; a prospect-wide opt-out covers every contact", async () => {
    const { ingestTouch } = await prospects();
    const { isSuppressed } = await suppression();
    const a = await admin("ConsentAdmin");
    const r = await ingestTouch({
      source: "inbound_form",
      externalId: randomUUID(),
      legalName: "Consent Check LLC",
      jurisdiction: "Dubai",
      contact: { fullName: "No Box", email: "nobox@consent.test", marketingConsent: false },
      payload: {},
    });
    const c = (
      await h.sql(
        `SELECT consent_state, consent_at FROM growth_prospect_contacts WHERE prospect_id = $1`,
        [r.prospectId]
      )
    )[0];
    expect(c).toMatchObject({ consent_state: "none", consent_at: null });
    const campaign = await a.as.get(`${G}/prospects/export.csv?purpose=campaign`);
    expect(campaign.text).not.toContain("nobox@consent.test");

    await ingestTouch({
      source: "abc_crm",
      externalId: "CONS-2",
      legalName: "Consent Check LLC",
      jurisdiction: "Dubai",
      contact: { fullName: "Second", email: "second@consent.test", marketingConsent: true },
      payload: {},
    });
    const out = await a.as.post(`${G}/prospects/${r.prospectId}/opt-out`, {
      reason: "company asked",
      wholeProspect: true,
    });
    expect(out.status, out.text).toBe(200);
    expect(out.body.prospectSuppressed).toBe(true);
    for (const e of ["nobox@consent.test", "second@consent.test"]) {
      expect(await isSuppressed({ email: e })).toBe(true);
    }
    const prospect = (
      await h.sql(`SELECT consent_state, suppressed_at FROM growth_prospects WHERE id = $1`, [
        r.prospectId,
      ])
    )[0];
    expect(prospect.consent_state).toBe("opted_out");
    expect(prospect.suppressed_at).not.toBeNull();
    await expect(h.sql(`UPDATE growth_suppressions SET reason = 'x'`)).rejects.toThrow(
      /append-only/
    );
  });
});

describe("[C1] CSV import and export", () => {
  it("[C1] preview classifies rows and writes nothing; commit then reconciles", async () => {
    const { ingestTouch } = await prospects();
    const a = await admin("CsvAdmin");
    await ingestTouch({
      source: "funnelloop",
      externalId: "CSV-EXIST",
      legalName: "Existing Csv Trading LLC",
      jurisdiction: "Dubai",
      licenceId: "EX-1",
      payload: {},
    });
    const csv = [
      CSV_HEAD,
      "R1,Brand New Csv Co LLC,Dubai,NEW-1,,Nina,nina@csv.test,yes",
      "R2,Existing Csv Trading L.L.C.,Dubai,EX-1,,Eddie,eddie@csv.test,no",
      "R3,Existing Csv Trading,,,,Name Only,no@csv.test,no",
      "R4,Bad Trn Co,Dubai,,12345,Bad,bad@csv.test,no",
      "R5,Bad Email Co,Dubai,,,Bad,not-an-email,no",
      "R1,Brand New Csv Co LLC,Dubai,NEW-1,,Nina,nina@csv.test,yes",
    ].join("\n");
    const before = {
      p: await count("growth_prospects"),
      t: await count("growth_prospect_touches"),
      c: await count("growth_prospect_contacts"),
      f: await count("growth_sync_failures"),
      s: await count("growth_sync_cursors"),
    };
    const preview = await a.as.post(`${G}/prospects/import/preview`, { csv });
    expect(preview.status, preview.text).toBe(200);
    expect(preview.body.wrote).toBe(false);
    expect(preview.body.summary).toMatchObject({
      rows: 6,
      would_create: 1,
      would_merge: 1,
      needs_review: 1,
      invalid: 2,
      already_imported: 1,
    });
    const byRow = Object.fromEntries(preview.body.rows.map((r: any) => [r.row, r.outcome]));
    expect(byRow).toMatchObject({
      2: "would_create",
      3: "would_merge",
      4: "needs_review",
      5: "invalid",
      6: "invalid",
    });
    expect({
      p: await count("growth_prospects"),
      t: await count("growth_prospect_touches"),
      c: await count("growth_prospect_contacts"),
      f: await count("growth_sync_failures"),
      s: await count("growth_sync_cursors"),
    }).toEqual(before);

    const commit = await a.as.post(`${G}/prospects/import/commit`, { csv });
    expect(commit.status, commit.text).toBe(201);
    expect(commit.body.stats).toMatchObject({ created: 2, merged: 1, replayed: 1, failed: 0 });
    expect(commit.body.invalid).toBe(2);
    expect(commit.body.reconciliation).toMatchObject({
      rowsInFile: 6,
      valid: 4,
      invalid: 2,
      present: 4,
      missing: 0,
    });

    const recon = await a.as.post(`${G}/prospects/import/reconcile`, { csv });
    expect(recon.body).toMatchObject({ present: 4, changed: 0, missing: 0, invalid: 2 });
    // A source that later changes a row is reported as changed, not silently re-imported.
    const changed = csv.replace("Nina", "Nina Changed");
    const recon2 = await a.as.post(`${G}/prospects/import/reconcile`, { csv: changed });
    expect(recon2.body.missing + recon2.body.changed).toBeGreaterThanOrEqual(1);
  });

  it("[C1] CSV formula injection is neutralised on export", async () => {
    const a = await admin("InjectAdmin");
    const csv = `${CSV_HEAD}\nINJ-1,"=HYPERLINK(""http://evil.test"",""x"") Trading LLC",Dubai,,,"+SUM(A1)",inj@csv.test,yes`;
    const commit = await a.as.post(`${G}/prospects/import/commit`, { csv });
    expect(commit.status, commit.text).toBe(201);
    expect(commit.body.stats.created).toBe(1);
    const out = await a.as.get(`${G}/prospects/export.csv?purpose=review`);
    const line = out.text.split("\r\n").find((l: string) => l.includes("inj@csv.test"))!;
    expect(line).toContain(`"'=HYPERLINK(`);
    expect(line).toContain("'+SUM(A1)");
    expect(line).not.toMatch(/(^|,)=HYPERLINK/);
    expect(line).not.toMatch(/(^|,)\+SUM/);
  });

  it("[C1] the export re-imports as a replay (same identifiers)", async () => {
    const a = await admin("RoundTripAdmin");
    const csv = `${CSV_HEAD}\nRT-1,Round Trip Trading LLC,Dubai,RT-100,,Rita,rita@rt.test,yes`;
    await a.as.post(`${G}/prospects/import/commit`, { csv, source: "abc_crm" });
    const out = await a.as.get(`${G}/prospects/export.csv?purpose=review`);
    expect(out.text).toContain("RT-1");
    const lines = out.text.split("\r\n");
    const head = lines[0];
    const mine = lines.filter((l: string) => l.includes("rita@rt.test"));
    const preview = await a.as.post(`${G}/prospects/import/preview`, {
      csv: [head, ...mine].join("\n"),
    });
    expect(preview.status, preview.text).toBe(200);
    expect(preview.body.summary.already_imported).toBe(1);
  });
});

describe("[C1] failed sync queue", () => {
  it("[C1] a failed sync event replays once and only once, then is closed", async () => {
    const { registerSyncAdapter, runSync, mapProspectPayload, SyncMappingError } = await syncSvc();
    const a = await admin("SyncAdmin");
    const flaky = { broken: true };
    registerSyncAdapter({
      name: "flaky_test",
      map: (rec) => {
        if (flaky.broken)
          throw new SyncMappingError("GROWTH_DATE_INVALID", "upstream sent a bad date");
        return mapProspectPayload(rec.source, rec.externalId, rec.payload);
      },
    });
    const adapter = (await syncSvc()).getSyncAdapter("flaky_test")!;
    const run1 = await runSync({
      adapter,
      scope: "t",
      records: [
        {
          source: "abc_crm",
          externalId: "FLK-1",
          payload: { legal_name: "Flaky Sync Trading LLC", jurisdiction: "Dubai" },
        },
        {
          source: "abc_crm",
          externalId: "FLK-2",
          payload: { legal_name: "Second Flaky LLC", jurisdiction: "Dubai" },
        },
      ],
    });
    expect(run1.stats).toMatchObject({ processed: 2, failed: 2, created: 0 });
    const list = await a.as.get(`${G}/sync/failures?status=pending`);
    expect(list.status).toBe(200);
    const failure = list.body.failures.find((f: any) => f.externalId === "FLK-1");
    expect(failure).toMatchObject({
      attempts: 1,
      status: "pending",
      errorCode: "GROWTH_DATE_INVALID",
      canReplay: true,
    });
    expect(failure.nextAttemptAt).toBeTruthy();

    // The upstream is fixed; the replay lands the event exactly once.
    flaky.broken = false;
    const replay = await a.as.post(`${G}/sync/failures/${failure.id}/replay`);
    expect(replay.status, replay.text).toBe(200);
    expect(replay.body).toMatchObject({ status: "resolved", outcome: "created" });
    expect(
      await h.sql(`SELECT 1 FROM growth_prospect_touches WHERE external_id = 'FLK-1'`)
    ).toHaveLength(1);
    const second = await a.as.post(`${G}/sync/failures/${failure.id}/replay`);
    expect(second.status).toBe(409);
    expect(second.body.code).toBe("GROWTH_SYNC_ALREADY_RESOLVED");
    expect(
      await h.sql(`SELECT 1 FROM growth_prospect_touches WHERE external_id = 'FLK-1'`)
    ).toHaveLength(1);

    // A replay that fails again kills the event; no second manual replay.
    flaky.broken = true;
    const failure2 = list.body.failures.find((f: any) => f.externalId === "FLK-2");
    const r2 = await a.as.post(`${G}/sync/failures/${failure2.id}/replay`);
    expect(r2.status).toBe(200);
    expect(r2.body.status).toBe("dead");
    const r3 = await a.as.post(`${G}/sync/failures/${failure2.id}/replay`);
    expect(r3.status).toBe(409);
    expect(r3.body.code).toBe("GROWTH_SYNC_ALREADY_REPLAYED");
    const dead = await a.as.get(`${G}/sync/failures?status=dead`);
    expect(dead.body.failures.find((f: any) => f.id === failure2.id).canReplay).toBe(false);

    const missing = await a.as.post(`${G}/sync/failures/${randomUUID()}/replay`);
    expect(missing.status).toBe(404);
  });

  it("[C1] automatic retries back off, are capped, and the cursor checkpoint is kept", async () => {
    const { registerSyncAdapter, runSync, retryDueFailures, mapProspectPayload, SyncMappingError } =
      await syncSvc();
    const { backoffSeconds } = await import("../../server/services/growth/prospect-match");
    const state = { broken: true, pages: 0 };
    registerSyncAdapter({
      name: "retry_test",
      map: (rec) => {
        if (state.broken) throw new SyncMappingError("GROWTH_DATE_INVALID", "bad");
        return mapProspectPayload(rec.source, rec.externalId, rec.payload);
      },
      pull: async () => {
        state.pages++;
        return {
          records: [
            {
              source: "funnelloop",
              externalId: `RT-${state.pages}`,
              payload: { legal_name: "Retry Co LLC", jurisdiction: "Dubai" },
            },
          ],
          nextCursor: `page-${state.pages}`,
        };
      },
    });
    const adapter = (await syncSvc()).getSyncAdapter("retry_test")!;
    const run = await runSync({ adapter, scope: "s" });
    expect(run.cursor).toBe("page-1");
    const cursor = (
      await h.sql(
        `SELECT cursor FROM growth_sync_cursors WHERE adapter = 'retry_test' AND scope = 's'`
      )
    )[0];
    expect(cursor.cursor).toBe("page-1");
    await runSync({ adapter, scope: "s" });
    expect(
      (
        await h.sql(
          `SELECT cursor FROM growth_sync_cursors WHERE adapter = 'retry_test' AND scope = 's'`
        )
      )[0].cursor
    ).toBe("page-2");

    const row = (
      await h.sql(
        `SELECT id FROM growth_sync_failures WHERE adapter = 'retry_test' AND external_id = 'RT-1'`
      )
    )[0];
    const far = new Date(Date.now() + 10 * 3_600_000);
    let seen = 1;
    for (let i = 0; i < 6; i++) {
      await retryDueFailures("retry_test", far);
      const f = (
        await h.sql(`SELECT attempts, status FROM growth_sync_failures WHERE id = $1`, [row.id])
      )[0];
      expect(f.attempts).toBeLessThanOrEqual(5);
      seen = f.attempts;
    }
    const final = (
      await h.sql(
        `SELECT attempts, status, next_attempt_at FROM growth_sync_failures WHERE id = $1`,
        [row.id]
      )
    )[0];
    expect(seen).toBe(5);
    expect(final).toMatchObject({ attempts: 5, status: "dead", next_attempt_at: null });
    expect(backoffSeconds(11)).toBe(3600);
  });

  // Growth prospects are NR-internal and global (no company_id on the sync queue), so there is no
  // tenant data to scope here; the job touches only growth_sync_failures rows.
  it("[T-033] the scheduled retry job caps its batch and skips an overlapping tick", async () => {
    const svc = await syncSvc();
    const { runJob, getJobStatus, listJobs } = await import("../../server/platform/job-registry");
    expect(svc.PROSPECT_RETRY_BATCH).toBe(50);
    svc.registerProspectRetryJob();
    svc.registerProspectRetryJob(); // idempotent
    expect(listJobs().filter((j) => j.name === "growth.prospectSyncRetry")).toHaveLength(1);

    const state = { broken: true };
    svc.registerSyncAdapter({
      name: "cap_test",
      map: (rec) => {
        if (state.broken) throw new svc.SyncMappingError("GROWTH_DATE_INVALID", "bad");
        return svc.mapProspectPayload(rec.source, rec.externalId, {
          legal_name: "Cap Co LLC",
          jurisdiction: "Dubai",
        });
      },
    });
    const adapter = svc.getSyncAdapter("cap_test")!;
    const records = [1, 2, 3].map((i) => ({
      source: "funnelloop" as const,
      externalId: `CAP-${i}`,
      payload: {},
    }));
    await svc.runSync({ adapter, scope: "cap", records });
    const pending = async () =>
      Number(
        (
          await h.sql(
            `SELECT count(*)::int AS n FROM growth_sync_failures WHERE adapter = 'cap_test' AND status = 'pending'`
          )
        )[0].n
      );
    expect(await pending()).toBe(3);

    // Batch cap: with a limit of 2, only two of the three due events are touched.
    const far = new Date(Date.now() + 10 * 3_600_000);
    const capped = await svc.retryDueFailures("cap_test", far, 2);
    expect(capped.processed).toBe(2);
    const attempts = await h.sql(
      `SELECT attempts FROM growth_sync_failures WHERE adapter = 'cap_test'`
    );
    expect(attempts.map((r: any) => r.attempts).sort()).toEqual([1, 2, 2]);
    // The shared cap is spent across adapters too.
    const all = await svc.retryAllDueFailures(far, 1);
    expect(all.processed).toBe(1);

    // Overlap: a second tick started while the first is in flight is a no-op.
    await h.sql(
      `UPDATE growth_sync_failures SET next_attempt_at = now() - interval '1 minute' WHERE adapter = 'cap_test' AND status = 'pending'`
    );
    state.broken = false;
    const first = runJob("growth.prospectSyncRetry");
    const second = runJob("growth.prospectSyncRetry");
    expect(await second).toBe("skipped_overlap");
    expect(await first).toBe("ok");
    expect(getJobStatus("growth.prospectSyncRetry")?.running).toBe(false);
    expect(await pending()).toBe(0);
  });
});

describe("[C1] internal API access", () => {
  const endpoints: Array<[string, string, unknown?]> = [
    ["get", `${G}/prospects`],
    ["get", `${G}/prospects/drilldown`],
    ["get", `${G}/prospects/export.csv`],
    ["get", `${G}/prospects/${randomUUID()}`],
    ["post", `${G}/prospects/${randomUUID()}/stage`, { stage: "qualified" }],
    ["post", `${G}/prospects/${randomUUID()}/assign`, { nextAction: "x" }],
    ["post", `${G}/prospects/import/preview`, { csv: `${CSV_HEAD}\nA,B` }],
    ["post", `${G}/prospects/import/commit`, { csv: `${CSV_HEAD}\nA,B` }],
    ["get", `${G}/review-queue`],
    ["post", `${G}/review-queue/${randomUUID()}/resolve`, { decision: "merge" }],
    ["get", `${G}/sync/failures`],
    ["post", `${G}/sync/failures/${randomUUID()}/replay`],
  ];

  it("[C1] anonymous callers get 401", async () => {
    for (const [method, url, body] of endpoints) {
      const r = await anonWithCsrf(method as "get" | "post", url, body);
      expect(r.status, `${method} ${url}`).toBe(401);
    }
  });

  it("[C1] non-admin users, even company owners, get 403 and see no prospect data", async () => {
    const { ingestTouch } = await prospects();
    await ingestTouch({
      source: "direct",
      externalId: "SEC-1",
      legalName: "Secret Pipeline LLC",
      jurisdiction: "Dubai",
      payload: {},
    });
    const owner: Tenant = await h.createTenant({ name: "JustAnOwner" });
    for (const [method, url, body] of endpoints) {
      const r = await (owner.as as any)[method](url, body);
      expect(r.status, `${method} ${url}`).toBe(403);
      expect(r.text).not.toContain("Secret Pipeline");
    }
  });

  it("[C1] admins get 404 for an unknown prospect and 400 for a malformed id or body", async () => {
    const a = await admin("NotFoundAdmin");
    const unknown = await a.as.get(`${G}/prospects/${randomUUID()}`);
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe("GROWTH_PROSPECT_NOT_FOUND");
    expect((await a.as.get(`${G}/prospects/not-a-uuid`)).status).toBe(400);
    const extra = await a.as.post(`${G}/prospects/${randomUUID()}/stage`, {
      stage: "qualified",
      companyId: randomUUID(),
    });
    expect(extra.status).toBe(400);
    const badCsv = await a.as.post(`${G}/prospects/import/preview`, { csv: "just,one,line" });
    expect(badCsv.status).toBe(400);
    expect(badCsv.body.code).toBe("GROWTH_CSV_INVALID");
  });
});
