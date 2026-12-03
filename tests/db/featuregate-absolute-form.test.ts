/**
 * featureGate absolute-form bypass: a request line `POST http://host/api/...` is still routed by
 * pathname in Express 4, but `req.originalUrl` then holds the whole URL, so gates that matched on
 * originalUrl found no rule and let the write through. The gates now match on baseUrl + path.
 */
import http from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();
afterEach(() => vi.unstubAllEnvs());

/** Raw request: Node's http client writes `path` verbatim on the request line. */
function raw(
  method: string,
  requestTarget: string,
  token: string,
  body: unknown
): Promise<{ status: number; body: any }> {
  const { port } = new URL(h.baseUrl);
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: Number(port),
        method,
        path: requestTarget,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          let parsed: any = null;
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = text;
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      }
    );
    req.on("error", reject);
    req.end(payload);
  });
}

it("[featureGate absolute-form bypass] plan feature gate refuses absolute-form like origin-form", async () => {
  vi.stubEnv("BILLING_ENFORCEMENT", "true");
  const t = await h.createTenant({ planId: "starter" });
  const path = `/api/companies/${t.company.id}/employees`;

  const control = await raw("POST", path, t.token, {});
  expect(control.status, JSON.stringify(control.body)).toBe(403);
  expect(control.body).toMatchObject({ code: "TIER_LOCKED", feature: "payroll" });

  for (const target of [`http://localhost${path}`, `http://localhost${path}?x=1`, `${path}#f`]) {
    const res = await raw("POST", target, t.token, {});
    expect(res.status, `${target} ${JSON.stringify(res.body)}`).toBe(403);
    expect(res.body).toMatchObject({ code: "TIER_LOCKED", feature: "payroll" });
  }
});

it("[featureGate absolute-form bypass] expired trial write is 402 in absolute form too", async () => {
  vi.stubEnv("BILLING_ENFORCEMENT", "true");
  const t = await h.createTenant();
  await h.sql(
    "UPDATE subscriptions SET trial_ends_at = now() - interval '1 day' WHERE company_id = $1",
    [t.company.id]
  );
  const path = `/api/companies/${t.company.id}/vendors`;
  for (const target of [path, `http://localhost${path}`]) {
    const res = await raw("POST", target, t.token, { name: "Blocked vendor" });
    expect(res.status, `${target} ${JSON.stringify(res.body)}`).toBe(402);
    expect(res.body.code).toBe("PLAN_REQUIRED");
  }
});
