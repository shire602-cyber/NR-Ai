import { expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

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
    expect(Object.keys(r.body[0]).sort()).toEqual(
      ["companyId", "createdAt", "id", "model", "prompt", "response"].sort()
    );
  }

  const denied = await stranger.as.get(`/api/ask/history?companyId=${companyId}`);
  expect(denied.status).toBe(404);
});
