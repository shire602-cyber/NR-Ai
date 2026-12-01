/**
 * T-181 batch 7: the by-id existence oracle is closed in the journal, AI GL, anomaly-alert and
 * classification-feedback routes.
 *
 * Bypass actors (an unassigned NR firm_admin) and members of another company must get the same
 * answer for another tenant's row as for a random missing UUID: status plus body minus requestId.
 * Write routes get an invalid body ({bogus:1}) so a strictBody that ran before the lookup would
 * show up as a 400-vs-404 difference. Runs in RBAC_ENFORCE=enforce and report mode (report mode
 * lets a missing id through the central policy to the route's own check).
 */
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { insertRow } from "./row-factory";

const h = useHarness();

const prevMode = process.env.RBAC_ENFORCE;
afterEach(() => {
  if (prevMode === undefined) delete process.env.RBAC_ENFORCE;
  else process.env.RBAC_ENFORCE = prevMode;
});

type Actor = "member_of_other_company" | "firm_admin";
type Method = "get" | "post" | "put" | "patch" | "delete";

interface Call {
  label: string;
  method: Method;
  path: (id: string) => string;
  body?: unknown;
  seed: (owner: Tenant) => Promise<string>;
}

const BOGUS = { bogus: 1 };

const entry = (o: Tenant) =>
  insertRow(
    h.sql,
    "journal_entries",
    { companyId: o.company.id, userId: o.user.id },
    { status: "draft" }
  );
const template = (o: Tenant) =>
  insertRow(
    h.sql,
    "journal_templates",
    { companyId: o.company.id, userId: o.user.id },
    { lines: JSON.stringify([]) }
  );
const alert = (o: Tenant) =>
  insertRow(h.sql, "anomaly_alerts", { companyId: o.company.id, userId: o.user.id });
const classification = (o: Tenant) =>
  insertRow(h.sql, "transaction_classifications", { companyId: o.company.id, userId: o.user.id });

const CALLS: Call[] = [
  { label: "journal get", method: "get", path: (i) => `/api/journal/${i}`, seed: entry },
  {
    label: "journal put",
    method: "put",
    path: (i) => `/api/journal/${i}`,
    body: BOGUS,
    seed: entry,
  },
  { label: "journal delete", method: "delete", path: (i) => `/api/journal/${i}`, seed: entry },
  {
    label: "journal post",
    method: "post",
    path: (i) => `/api/journal/${i}/post`,
    body: BOGUS,
    seed: entry,
  },
  {
    label: "journal approve",
    method: "post",
    path: (i) => `/api/journal/${i}/approve`,
    body: BOGUS,
    seed: entry,
  },
  {
    label: "journal reverse",
    method: "post",
    path: (i) => `/api/journal/${i}/reverse`,
    body: BOGUS,
    seed: entry,
  },
  {
    label: "journal void",
    method: "post",
    path: (i) => `/api/journal/${i}/void`,
    body: BOGUS,
    seed: entry,
  },
  {
    label: "attachments list",
    method: "get",
    path: (i) => `/api/journal/${i}/attachments`,
    seed: entry,
  },
  {
    label: "attachment add",
    method: "post",
    path: (i) => `/api/journal/${i}/attachments`,
    body: BOGUS,
    seed: entry,
  },
  {
    label: "attachment get",
    method: "get",
    path: (i) => `/api/journal/${i}/attachments/${randomUUID()}`,
    seed: entry,
  },
  {
    label: "attachment delete",
    method: "delete",
    path: (i) => `/api/journal/${i}/attachments/${randomUUID()}`,
    seed: entry,
  },
  {
    label: "template patch",
    method: "patch",
    path: (i) => `/api/journal-templates/${i}`,
    body: BOGUS,
    seed: template,
  },
  {
    label: "template delete",
    method: "delete",
    path: (i) => `/api/journal-templates/${i}`,
    seed: template,
  },
  {
    label: "template run",
    method: "post",
    path: (i) => `/api/journal-templates/${i}/run`,
    body: BOGUS,
    seed: template,
  },
  {
    label: "anomaly alert resolve",
    method: "post",
    path: (i) => `/api/anomaly-alerts/${i}/resolve`,
    body: BOGUS,
    seed: alert,
  },
];

function stripRequestId(body: Record<string, unknown>) {
  const { requestId: _requestId, ...rest } = body;
  return rest;
}

describe.each(["enforce", "report"])("T-181 batch 7 RBAC_ENFORCE=%s", (mode) => {
  describe.each<Actor>(["member_of_other_company", "firm_admin"])("%s", (kind) => {
    it("answers another tenant's row exactly like a missing id", async () => {
      process.env.RBAC_ENFORCE = mode;
      const owner = await h.createTenant({ companyColumns: { company_type: "client" } });
      const stranger =
        kind === "firm_admin"
          ? await h.createSecondTenant({ firmRole: "firm_admin" })
          : await h.createSecondTenant();
      for (const c of CALLS) {
        const id = await c.seed(owner);
        const call = (rowId: string) =>
          c.method === "get" || c.method === "delete"
            ? stranger.as[c.method](c.path(rowId))
            : stranger.as[c.method](c.path(rowId), c.body ?? {});
        const missing = await call(randomUUID());
        const foreign = await call(id);
        // Report mode lets a missing id reach strictBody first (400); enforce answers 404 centrally.
        if (mode === "enforce") {
          expect(missing.status, `${c.label} missing: ${missing.text}`).toBe(404);
          expect(missing.body.code, c.label).toBe("NOT_FOUND");
        }
        expect(foreign.text, c.label).not.toContain(id);
        expect(foreign.status, `${c.label} foreign: ${foreign.text}`).toBe(missing.status);
        expect(stripRequestId(foreign.body), c.label).toEqual(stripRequestId(missing.body));
        // An empty body is valid for resolve/post/approve/void-style routes: past strictBody the
        // route's own lookup answers, which must not tell foreign from missing either.
        if (c.body !== undefined) {
          const missing2 = await stranger.as[c.method](c.path(randomUUID()), {});
          const foreign2 = await stranger.as[c.method](c.path(id), {});
          expect(foreign2.status, `${c.label} {} foreign: ${foreign2.text}`).toBe(missing2.status);
          expect(stripRequestId(foreign2.body), `${c.label} {}`).toEqual(
            stripRequestId(missing2.body)
          );
        }
      }
    });
  });
});

describe("T-181 batch 7 classification feedback", () => {
  it("another tenant's classification answers like a missing one", async () => {
    const owner = await h.createTenant();
    const stranger = await h.createSecondTenant({ firmRole: "firm_admin" });
    const id = await classification(owner);
    const call = (classificationId: string) =>
      stranger.as.post(`/api/ai/classification-feedback`, { classificationId, wasAccepted: true });
    const missing = await call(randomUUID());
    const foreign = await call(id);
    expect(foreign.status, foreign.text).toBe(404);
    expect(foreign.status).toBe(missing.status);
    expect(stripRequestId(foreign.body)).toEqual(stripRequestId(missing.body));
  });
});

describe("T-181 batch 7 AI GL queue", () => {
  it("another tenant's queue item answers like a missing one, under the caller's own company and a foreign company", async () => {
    const owner = await h.createTenant({ companyColumns: { company_type: "client" } });
    const stranger = await h.createSecondTenant({ firmRole: "firm_admin" });
    const other = await h.createSecondTenant();
    const item = await insertRow(
      h.sql,
      "ai_gl_queue",
      { companyId: owner.company.id, userId: owner.user.id },
      { status: "pending_review" }
    );
    for (const actor of [stranger, other]) {
      for (const action of ["accept", "reject", "correct"]) {
        const post = (companyId: string, id: string) =>
          actor.as.post(`/api/companies/${companyId}/ai-gl/queue/${id}/${action}`, BOGUS);
        const own = await post(actor.company.id, item);
        const ownMissing = await post(actor.company.id, randomUUID());
        expect(own.status, `${action} own: ${own.text}`).toBe(ownMissing.status);
        expect(stripRequestId(own.body), action).toEqual(stripRequestId(ownMissing.body));
        const foreign = await post(owner.company.id, item);
        const missing = await post(randomUUID(), item);
        expect(foreign.status, `${action} foreign: ${foreign.text}`).toBe(404);
        expect(foreign.status, action).toBe(missing.status);
        expect(stripRequestId(foreign.body), action).toEqual(stripRequestId(missing.body));
      }
    }
    const [row] = await h.sql(`SELECT status FROM ai_gl_queue WHERE id = $1`, [item]);
    expect(row.status).toBe("pending_review");
  });
});
