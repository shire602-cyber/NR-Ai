/**
 * T-721 (T-648 follow-ups): a malformed access or refresh cookie is a clean 401 (never a 500 and
 * never authenticated), a cookie that fails to verify does not shadow a valid Bearer header, and
 * a literal "%" in an evidence issue id is a 404 EVIDENCE_ISSUE_NOT_FOUND.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

async function names() {
  const { accessCookieName, refreshCookieName } =
    await import("../../server/services/auth-cookies.service");
  return { access: accessCookieName(), refresh: refreshCookieName() };
}

describe("T-721 malformed auth cookies", () => {
  it("a malformed access cookie alone is 401 TOKEN_INVALID", async () => {
    const { access } = await names();
    const res = await h.anon.get("/api/auth/me", {
      headers: { Cookie: `${access}=%E0%A4%A` },
    });
    expect(res.status, res.text).toBe(401);
    expect(res.body.code).toBe("TOKEN_INVALID");
  });

  it("a malformed access cookie does not shadow a valid Bearer header", async () => {
    const t = await h.createTenant({ name: "T721bearer" });
    const { access } = await names();
    const res = await h.anon.get("/api/auth/me", {
      headers: { Cookie: `${access}=%E0%A4%A`, Authorization: `Bearer ${t.token}` },
    });
    expect(res.status, res.text).toBe(200);
  });

  it("a valid cookie still wins and an invalid Bearer beside a bad cookie stays 401", async () => {
    const t = await h.createTenant({ name: "T721both" });
    const { access } = await names();
    const ok = await h.anon.get("/api/auth/me", {
      headers: { Cookie: `${access}=${t.token}`, Authorization: "Bearer not-a-token" },
    });
    expect(ok.status, ok.text).toBe(200);
    const bad = await h.anon.get("/api/auth/me", {
      headers: { Cookie: `${access}=%E0%A4%A`, Authorization: "Bearer not-a-token" },
    });
    expect(bad.status, bad.text).toBe(401);
    expect(bad.body.code).toBe("TOKEN_INVALID");
  });

  it("logout with a junk access cookie beside a valid Bearer revokes the Bearer", async () => {
    const t = await h.createTenant({ name: "T721logout" });
    const { access } = await names();
    const headers = { Cookie: `${access}=junk`, Authorization: `Bearer ${t.token}` };
    const out = await h.anon.post("/api/auth/logout", undefined, { headers });
    expect(out.status, out.text).toBe(200);
    const after = await h.anon.get("/api/auth/me", {
      headers: { Authorization: `Bearer ${t.token}` },
    });
    expect(after.status, after.text).toBe(401);
  });

  it("a malformed refresh cookie is a 401, not a 500", async () => {
    const { refresh } = await names();
    const res = await h.anon.post("/api/auth/refresh", undefined, {
      headers: { Cookie: `${refresh}=%E0%A4%A` },
    });
    expect(res.status, res.text).toBe(401);
    expect(res.body.code).toBe("REFRESH_TOKEN_INVALID");
  });
});

describe("T-721 evidence issue ids", () => {
  it("an issue id with a literal percent is 404 EVIDENCE_ISSUE_NOT_FOUND", async () => {
    const t = await h.createTenant({ name: "T721evidence" });
    const res = await t.as.post(
      `/api/companies/${t.company.id}/evidence-center/issues/100%25/actions`,
      { action: "resolve", reason: "Checked and fine" }
    );
    expect(res.status, res.text).toBe(404);
    expect(res.body.code).toBe("EVIDENCE_ISSUE_NOT_FOUND");
  });
});
