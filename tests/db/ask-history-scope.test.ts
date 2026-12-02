import { expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

const SAFE_KEYS = ["companyId", "createdAt", "failed", "id", "model", "prompt", "response"].sort();

// T-272: Ask history is scoped to the calling user, even within one company.
it("returns only the caller's own conversations and never internal columns", async () => {
  const a = await h.createTenant({ name: "AskOwner" });
  const b = await h.createTenant({ name: "AskViewer" });
  const stranger = await h.createTenant({ name: "AskStranger" });
  const companyId = a.company.id;
  await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'viewer')`, [
    companyId,
    b.user.id,
  ]);
  for (const [t, label] of [
    [a, "owner-prompt"],
    [b, "viewer-prompt"],
  ] as const) {
    await h.sql(
      `INSERT INTO ai_conversations (user_id, company_id, prompt, response, system_prompt, error)
       VALUES ($1, $2, $3, 'resp', 'SECRET-SYSTEM', 'RAW-ERROR')`,
      [t.user.id, companyId, label]
    );
  }

  for (const [t, expected] of [
    [a, "owner-prompt"],
    [b, "viewer-prompt"],
  ] as const) {
    const r = await t.as.get(`/api/ask/history?companyId=${companyId}`);
    expect(r.status, r.text).toBe(200);
    expect(r.body.map((c: any) => c.prompt)).toEqual([expected]);
    expect(r.text).not.toContain("SECRET-SYSTEM");
    expect(r.text).not.toContain("RAW-ERROR");
    expect(Object.keys(r.body[0]).sort()).toEqual(SAFE_KEYS);
  }

  const denied = await stranger.as.get(`/api/ask/history?companyId=${companyId}`);
  expect(denied.status).toBe(404);
});

// T-276: company-less branch, clamped limits, failed turns.
it("company-less history returns exactly the safe keys", async () => {
  const a = await h.createTenant({ name: "AskNoCo" });
  await h.sql(
    `INSERT INTO ai_conversations (user_id, company_id, prompt, response, system_prompt, error)
     VALUES ($1, NULL, 'p', 'r', 'SECRET-SYSTEM', NULL)`,
    [a.user.id]
  );
  await h.sql(
    `INSERT INTO ai_conversations (user_id, company_id, prompt, response) VALUES ($1, $2, 'c', 'r')`,
    [a.user.id, a.company.id]
  );
  const r = await a.as.get("/api/ask/history");
  expect(r.status, r.text).toBe(200);
  expect(r.body).toHaveLength(2);
  for (const row of r.body) expect(Object.keys(row).sort()).toEqual(SAFE_KEYS);
  expect(r.text).not.toContain("SECRET-SYSTEM");
});

it("clamps limit=0, limit=abc and limit=99999", async () => {
  const a = await h.createTenant({ name: "AskLimit" });
  await h.sql(
    `INSERT INTO ai_conversations (user_id, company_id, prompt, response)
     SELECT $1, $2, 'p' || g, 'r' FROM generate_series(1, 210) g`,
    [a.user.id, a.company.id]
  );
  for (const [limit, count] of [
    ["0", 50],
    ["abc", 50],
    ["99999", 200],
    ["3", 3],
  ] as const) {
    const r = await a.as.get(`/api/ask/history?companyId=${a.company.id}&limit=${limit}`);
    expect(r.status, r.text).toBe(200);
    expect(r.body).toHaveLength(count);
  }
});

it("a removed member cannot read a removed company's rows through the company-less branch", async () => {
  const owner = await h.createTenant({ name: "AskRemovedCo" });
  const member = await h.createTenant({ name: "AskRemovedMember" });
  const companyId = owner.company.id;
  await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'viewer')`, [
    companyId,
    member.user.id,
  ]);
  await h.sql(
    `INSERT INTO ai_conversations (user_id, company_id, prompt, response)
     VALUES ($1, $2, 'old-company-qa', 'secret numbers'), ($1, NULL, 'personal-qa', 'ok')`,
    [member.user.id, companyId]
  );
  const before = await member.as.get("/api/ask/history");
  expect(before.body.map((c: any) => c.prompt).sort()).toEqual(["old-company-qa", "personal-qa"]);

  await h.sql(`DELETE FROM company_users WHERE company_id = $1 AND user_id = $2`, [
    companyId,
    member.user.id,
  ]);
  const after = await member.as.get("/api/ask/history");
  expect(after.status, after.text).toBe(200);
  expect(after.body.map((c: any) => c.prompt)).toEqual(["personal-qa"]);
  expect(after.text).not.toContain("secret numbers");
});

it("a failed-turn row does not expose provider text", async () => {
  const a = await h.createTenant({ name: "AskFailed" });
  await h.sql(
    `INSERT INTO ai_conversations (user_id, company_id, prompt, response, error) VALUES
     ($1, $2, 'legacy', 'Error: PROVIDER-SECRET-TEXT', 'PROVIDER-SECRET-TEXT'),
     ($1, $2, 'new', '', 'AI_REQUEST_FAILED')`,
    [a.user.id, a.company.id]
  );
  for (const path of [`/api/ask/history?companyId=${a.company.id}`, "/api/ask/history"]) {
    const r = await a.as.get(path);
    expect(r.status, r.text).toBe(200);
    expect(r.text).not.toContain("PROVIDER-SECRET-TEXT");
    expect(r.body).toHaveLength(2);
    for (const row of r.body) {
      expect(row.failed).toBe(true);
      expect(row.response).toBe("");
    }
  }
});
