/**
 * TRIAL-END (A1, replaces TRIAL-READONLY): when the 14-day trial ends without a paid plan the
 * company moves to the Free package. It is no longer locked: bookkeeping writes work (within the
 * 20-invoices-a-month allowance, see a1-invoice-allowance.test.ts), modules outside Free answer
 * 403 TIER_LOCKED, reads and exports always work, and the plan selection routes stay open so the
 * owner can still choose a plan (49 / 129 / 299).
 */
import { afterEach, expect, it, vi } from "vitest";
import { useHarness } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();
afterEach(() => vi.unstubAllEnvs());

it("[TRIAL-END] after the trial: reads pass, Free writes pass, paid modules are 403, plan choice stays open", async () => {
  vi.stubEnv("BILLING_ENFORCEMENT", "true");
  const t = await h.createTenant();
  const base = `/api/companies/${t.company.id}`;
  const today = dubaiToday();
  const draft = await t.as.post(`${base}/invoices`, {
    customerName: "Before expiry",
    date: today,
    lines: [{ description: "Service", quantity: 1, unitPrice: 100, vatRate: 5 }],
  });
  expect(draft.status, draft.text).toBe(200);
  await h.sql(
    "UPDATE subscriptions SET trial_ends_at = now() - interval '1 day' WHERE company_id = $1",
    [t.company.id]
  );

  for (const path of [
    `${base}/invoices`,
    `/api/invoices/${draft.body.id}`,
    `${base}/accounts`,
    `${base}/vendors`,
    `${base}/journal`,
    `${base}/receipts`,
    `${base}/billing/subscription`,
  ]) {
    const read = await t.as.get(path);
    expect(read.status, `${path} ${read.text}`).toBe(200);
  }

  const sub = await t.as.get(`${base}/billing/subscription`);
  expect(sub.body.entitlement).toMatchObject({ state: "free", planId: "free" });
  expect(sub.body.trialLocked).toBeUndefined();

  // Free keeps the bookkeeping core: these writes are not refused.
  const vendor = await t.as.post(`${base}/vendors`, { name: "Free vendor" });
  expect(vendor.status, vendor.text).toBe(201);
  const edit = await t.as.put(`/api/invoices/${draft.body.id}`, { customerName: "Edited" });
  expect(edit.status, edit.text).toBe(200);

  // Modules outside Free are read-only, with the localisable TIER_LOCKED answer.
  for (const [method, path, body] of [
    ["post", `${base}/employees`, { name: "Blocked employee" }],
    ["post", `${base}/fixed-assets`, { name: "Blocked asset" }],
  ] as const) {
    const res = await (t.as as any)[method](path, body);
    expect(res.status, `${method} ${path} ${res.text}`).toBe(403);
    expect(res.body.code).toBe("TIER_LOCKED");
    expect(res.body.messageKey).toBe("forms.serverErrors.TIER_LOCKED");
  }

  const plans = await h.anon.get("/api/billing/plans");
  expect(plans.body.plans.map((p: { id: string }) => p.id)).toEqual(
    expect.arrayContaining(["free", "starter", "professional", "enterprise", "practice"])
  );
  for (const planId of ["starter", "professional", "enterprise"]) {
    const chosen = await t.as.put(`${base}/billing/chosen-plan`, {
      planId,
      billingCycle: "monthly",
    });
    expect(chosen.status, chosen.text).toBe(200);
  }
});

it("[TRIAL-END-BACKUP] after the trial a backup can be created and downloaded; restore is not widened", async () => {
  vi.stubEnv("BILLING_ENFORCEMENT", "true");
  const t = await h.createTenant();
  const base = `/api/companies/${t.company.id}`;
  await h.sql(
    "UPDATE subscriptions SET trial_ends_at = now() - interval '1 day' WHERE company_id = $1",
    [t.company.id]
  );

  const created = await t.as.post(`${base}/backups`, { name: "Free export" });
  expect(created.status, created.text).toBe(201);
  const listed = await t.as.get(`${base}/backups`);
  expect(listed.status, listed.text).toBe(200);
  const download = await t.as.get(`/api/backups/${created.body.id}/download`);
  expect(download.status, download.text).toBe(200);

  // Another tenant's company stays a 404/403, never opened by the allowance.
  const other = await h.createTenant();
  const cross = await other.as.post(`${base}/backups`, { name: "Not mine" });
  expect([403, 404]).toContain(cross.status);
});
