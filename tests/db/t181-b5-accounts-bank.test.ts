/**
 * T-181 batch 5: the by-id row-existence oracle is closed in the accounts, cost-centre, inventory
 * and bank routes.
 *
 * For every by-id path, another tenant's row must answer exactly like a missing id (same status,
 * same body minus requestId), for a member of another company and for an unassigned NR firm_admin
 * (a bypass actor that passes the central role policy for a company it cannot reach, so the
 * route's own lookup is the only check). Each call is made with an invalid body ({bogus:1}, which
 * would be a 400 before any lookup if strictBody ran first) and with a well-formed body.
 *
 * Paths that carry no company id in the URL (/api/accounts/:id, /api/products/:id,
 * /api/cost-centers/:id, /api/bank-connections/:id) must answer the central policy's generic
 * NOT_FOUND "Not found". Paths under /api/companies/:companyId use the stranger's own company, so
 * the foreign row is "another tenant's row inside my own company", which must be a plain miss.
 */
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

const prevMode = process.env.RBAC_ENFORCE;
afterEach(() => {
  if (prevMode === undefined) delete process.env.RBAC_ENFORCE;
  else process.env.RBAC_ENFORCE = prevMode;
});

type Actor = "member_of_other_company" | "firm_admin";
type Method = "get" | "post" | "put" | "patch" | "delete";

interface Seeds {
  account: string;
  costCenter: string;
  product: string;
  connection: string;
  bankAccount: string;
  txn: string;
  batch: string;
  reconciliation: string;
  warehouse: string;
  stocktake: string;
}

interface Call {
  label: string;
  method: Method;
  /** `cid` is the caller's own company; `id` is the foreign or random row id. */
  path: (cid: string, id: string) => string;
  seed: keyof Seeds;
  /** A well-formed body (writes); the invalid body is always tried too. */
  body?: Record<string, unknown>;
  /** True when the path has no company id: the answer must be the generic NOT_FOUND. */
  generic?: boolean;
}

const c = (cid: string) => `/api/companies/${cid}`;

const CALLS: Call[] = [
  // accounts
  {
    label: "account put",
    method: "put",
    path: (_c, id) => `/api/accounts/${id}`,
    seed: "account",
    body: { nameEn: "Renamed" },
    generic: true,
  },
  {
    label: "account archive",
    method: "post",
    path: (_c, id) => `/api/accounts/${id}/archive`,
    seed: "account",
    body: {},
    generic: true,
  },
  {
    label: "account unarchive",
    method: "post",
    path: (_c, id) => `/api/accounts/${id}/unarchive`,
    seed: "account",
    body: {},
    generic: true,
  },
  {
    label: "account delete",
    method: "delete",
    path: (_c, id) => `/api/accounts/${id}`,
    seed: "account",
    generic: true,
  },
  {
    label: "account ledger",
    method: "get",
    path: (_c, id) => `/api/accounts/${id}/ledger`,
    seed: "account",
    generic: true,
  },
  // cost centres
  {
    label: "cost-centre get",
    method: "get",
    path: (_c, id) => `/api/cost-centers/${id}`,
    seed: "costCenter",
    generic: true,
  },
  {
    label: "cost-centre put",
    method: "put",
    path: (_c, id) => `/api/cost-centers/${id}`,
    seed: "costCenter",
    body: { name: "Renamed" },
    generic: true,
  },
  {
    label: "cost-centre delete",
    method: "delete",
    path: (_c, id) => `/api/cost-centers/${id}`,
    seed: "costCenter",
    generic: true,
  },
  {
    label: "cost-centre report",
    method: "get",
    path: (cid, id) => `${c(cid)}/cost-centers/${id}/report`,
    seed: "costCenter",
  },
  // products
  {
    label: "product get",
    method: "get",
    path: (_c, id) => `/api/products/${id}`,
    seed: "product",
    generic: true,
  },
  {
    label: "product patch",
    method: "patch",
    path: (_c, id) => `/api/products/${id}`,
    seed: "product",
    body: { name: "Renamed" },
    generic: true,
  },
  {
    label: "product delete",
    method: "delete",
    path: (_c, id) => `/api/products/${id}`,
    seed: "product",
    generic: true,
  },
  {
    label: "product components",
    method: "put",
    path: (_c, id) => `/api/products/${id}/components`,
    seed: "product",
    body: { components: [] },
    generic: true,
  },
  {
    label: "product movements",
    method: "post",
    path: (_c, id) => `/api/products/${id}/movements`,
    seed: "product",
    body: { type: "adjustment", quantity: 1 },
    generic: true,
  },
  {
    label: "product write-down",
    method: "post",
    path: (_c, id) => `/api/products/${id}/write-down`,
    seed: "product",
    body: { amount: 100, reason: "NRV" },
    generic: true,
  },
  {
    label: "product write-down-reversal",
    method: "post",
    path: (_c, id) => `/api/products/${id}/write-down-reversal`,
    seed: "product",
    body: { amount: 100, reason: "NRV" },
    generic: true,
  },
  // warehouses and stocktakes (inside the caller's company)
  {
    label: "warehouse patch",
    method: "patch",
    path: (cid, id) => `${c(cid)}/warehouses/${id}`,
    seed: "warehouse",
    body: { name: "Renamed" },
  },
  {
    label: "stocktake get",
    method: "get",
    path: (cid, id) => `${c(cid)}/stocktakes/${id}`,
    seed: "stocktake",
  },
  {
    label: "stocktake post",
    method: "post",
    path: (cid, id) => `${c(cid)}/stocktakes/${id}/post`,
    seed: "stocktake",
    body: {},
  },
  // bank connections
  {
    label: "connection delete",
    method: "delete",
    path: (_c, id) => `/api/bank-connections/${id}`,
    seed: "connection",
    generic: true,
  },
  {
    label: "connection sync",
    method: "post",
    path: (_c, id) => `/api/bank-connections/${id}/sync`,
    seed: "connection",
    body: {},
    generic: true,
  },
  {
    label: "connection balance",
    method: "get",
    path: (_c, id) => `/api/bank-connections/${id}/balance`,
    seed: "connection",
    generic: true,
  },
  {
    label: "connection link",
    method: "post",
    path: (cid, id) => `${c(cid)}/bank-connections/${id}/link`,
    seed: "connection",
    body: { bankAccountId: randomUUID() },
  },
  {
    label: "connection import",
    method: "post",
    path: (cid, id) => `${c(cid)}/bank-connections/${id}/import`,
    seed: "connection",
    body: { csvContent: "Date,Description,Debit,Credit\n2026-10-05,X,1.00," },
  },
  // bank accounts
  {
    label: "bank-account currency-balance",
    method: "get",
    path: (cid, id) => `${c(cid)}/bank-accounts/${id}/currency-balance`,
    seed: "bankAccount",
  },
  {
    label: "bank-account patch",
    method: "patch",
    path: (cid, id) => `${c(cid)}/bank-accounts/${id}`,
    seed: "bankAccount",
    body: { nameEn: "Renamed" },
  },
  {
    label: "bank-account relink",
    method: "post",
    path: (cid, id) => `${c(cid)}/bank-accounts/${id}/relink`,
    seed: "bankAccount",
    body: { glAccountId: randomUUID() },
  },
  {
    label: "bank-account reconciliation-statement",
    method: "get",
    path: (cid, id) =>
      `${c(cid)}/bank-accounts/${id}/reconciliation-statement?periodEnd=2026-10-31&statementClosingBalance=1000`,
    seed: "bankAccount",
  },
  {
    label: "bank-account reconciliations list",
    method: "get",
    path: (cid, id) => `${c(cid)}/bank-accounts/${id}/reconciliations`,
    seed: "bankAccount",
  },
  {
    label: "bank-account reconciliations save",
    method: "post",
    path: (cid, id) => `${c(cid)}/bank-accounts/${id}/reconciliations`,
    seed: "bankAccount",
    body: { periodEnd: "2026-10-31", statementClosingBalance: 100000 },
  },
  {
    label: "reconciliation sign-off",
    method: "post",
    path: (cid, id) => `${c(cid)}/bank-reconciliations/${id}/sign-off`,
    seed: "reconciliation",
    body: {},
  },
  {
    label: "reconciliation export",
    method: "get",
    path: (cid, id) => `${c(cid)}/bank-reconciliations/${id}/export?format=csv`,
    seed: "reconciliation",
  },
  // bank statements
  {
    label: "import undo",
    method: "post",
    path: (cid, id) => `${c(cid)}/bank-statements/imports/${id}/undo`,
    seed: "batch",
    body: {},
  },
  {
    label: "txn match",
    method: "post",
    path: (cid, id) => `${c(cid)}/bank-statements/${id}/match`,
    seed: "txn",
    body: { matchedType: "invoice", matchedId: randomUUID() },
  },
  {
    label: "txn create-entry",
    method: "post",
    path: (cid, id) => `${c(cid)}/bank-statements/${id}/create-entry`,
    seed: "txn",
    body: { accountId: randomUUID() },
  },
  {
    label: "txn confirm-entry",
    method: "post",
    path: (cid, id) => `${c(cid)}/bank-statements/${id}/confirm-entry`,
    seed: "txn",
    body: {},
  },
  {
    label: "txn unmatch",
    method: "delete",
    path: (cid, id) => `${c(cid)}/bank-statements/${id}/match`,
    seed: "txn",
    body: {},
  },
  {
    label: "txn matches",
    method: "get",
    path: (cid, id) => `${c(cid)}/bank-statements/${id}/matches`,
    seed: "txn",
  },
  {
    label: "txn suggestions",
    method: "get",
    path: (cid, id) => `${c(cid)}/bank-statements/${id}/suggestions`,
    seed: "txn",
  },
  {
    label: "txn patch",
    method: "patch",
    path: (cid, id) => `${c(cid)}/bank-statements/${id}`,
    seed: "txn",
    body: { description: "Edited" },
  },
  {
    label: "txn exclude",
    method: "post",
    path: (cid, id) => `${c(cid)}/bank-statements/${id}/exclude`,
    seed: "txn",
    body: { reason: "duplicate" },
  },
  {
    label: "txn restore",
    method: "post",
    path: (cid, id) => `${c(cid)}/bank-statements/${id}/restore`,
    seed: "txn",
    body: {},
  },
  {
    label: "txn delete",
    method: "delete",
    path: (cid, id) => `${c(cid)}/bank-statements/${id}`,
    seed: "txn",
    body: { reason: "duplicate" },
  },
];

function stripRequestId(body: Record<string, unknown>) {
  const { requestId: _requestId, ...rest } = body ?? {};
  return rest;
}

async function seed(owner: Tenant): Promise<Seeds> {
  const cid = owner.company.id;
  const ok = (r: { status: number; text: string }, want = [200, 201]) =>
    expect(want, r.text).toContain(r.status);

  const accounts = await owner.as.get(`${c(cid)}/accounts`);
  ok(accounts);
  const account =
    accounts.body.find((a: { isSystemAccount: boolean }) => !a.isSystemAccount)?.id ??
    accounts.body[0].id;

  const cc = await owner.as.post(`${c(cid)}/cost-centers`, { code: "CC1", name: "Ops" });
  ok(cc);
  const product = await owner.as.post(`${c(cid)}/products`, {
    name: "Widget",
    sku: "W-1",
    unitPrice: 10,
  });
  ok(product);
  const conn = await owner.as.post(`${c(cid)}/bank-connections`, { bankName: "Emirates NBD" });
  ok(conn);
  const ba = await owner.as.post(`${c(cid)}/bank-accounts`, {
    nameEn: "Main current",
    bankName: "Emirates NBD",
    currency: "AED",
  });
  ok(ba);
  const imp = await owner.as.post(`${c(cid)}/bank-statements/import`, {
    bankAccountId: ba.body.id,
    csvContent: ["Date,Description,Debit,Credit", "2026-10-05,BANK FEE,26.25,"].join("\n"),
    acknowledgeAmbiguity: true,
  });
  ok(imp);
  const txns = await owner.as.get(
    `${c(cid)}/bank-statements/transactions?bankAccountId=${ba.body.id}`
  );
  ok(txns);
  const rec = await owner.as.post(`${c(cid)}/bank-accounts/${ba.body.id}/reconciliations`, {
    periodEnd: "2026-10-31",
    statementClosingBalance: 100000,
  });
  ok(rec);
  const wh = await owner.as.post(`${c(cid)}/warehouses`, { code: "W2", name: "Second" });
  ok(wh);
  const st = await owner.as.post(`${c(cid)}/stocktakes`, {
    countDate: "2026-10-05",
    lines: [{ productId: product.body.id, countedQty: 1 }],
  });
  ok(st);

  return {
    account,
    costCenter: cc.body.id,
    product: product.body.id,
    connection: conn.body.id,
    bankAccount: ba.body.id,
    txn: txns.body[0].id,
    batch: imp.body.batchId,
    reconciliation: rec.body.id,
    warehouse: wh.body.id,
    stocktake: st.body.id,
  };
}

describe.each(["enforce", "report"])("T-181 batch 5 RBAC_ENFORCE=%s", (mode) =>
  describe.each<Actor>(["member_of_other_company", "firm_admin"])(
    "%s on accounts, cost-centre, inventory and bank by-id routes",
    (kind) => {
      it("answers another tenant's row exactly like a missing id", async () => {
        process.env.RBAC_ENFORCE = mode;
        const owner = await h.createTenant({ planId: "enterprise" });
        const stranger: Tenant =
          kind === "firm_admin"
            ? await h.createSecondTenant({ firmRole: "firm_admin", planId: "enterprise" })
            : await h.createSecondTenant({ planId: "enterprise" });
        const seeds = await seed(owner);
        const cid = stranger.company.id;

        for (const call of CALLS) {
          const foreignId = seeds[call.seed];
          const bodies: Array<Record<string, unknown> | undefined> =
            call.method === "get" ? [undefined] : [{ bogus: 1 }, call.body ?? {}];
          for (const body of bodies) {
            const run = (id: string) => {
              const url = call.path(cid, id);
              return call.method === "get"
                ? stranger.as.get(url)
                : stranger.as[call.method](url, body);
            };
            const tag = `${call.label} ${JSON.stringify(body ?? null)}`;
            const missing = await run(randomUUID());
            const foreign = await run(foreignId);
            expect(missing.status, `${tag} missing: ${missing.text}`).toBeLessThan(500);
            expect(foreign.status, `${tag} foreign: ${foreign.text}`).toBe(missing.status);
            expect(stripRequestId(foreign.body), `${tag} body`).toEqual(
              stripRequestId(missing.body)
            );
            expect(foreign.text, tag).not.toContain(foreignId);
            if (call.generic && !(body && "bogus" in body)) {
              expect(missing.status, `${tag}: ${missing.text}`).toBe(404);
              expect(missing.body.code, tag).toBe("NOT_FOUND");
              expect(missing.body.message, tag).toBe("Not found");
            }
          }
        }

        // The foreign rows are untouched: the owner still reads them.
        expect((await owner.as.get(`/api/cost-centers/${seeds.costCenter}`)).status).toBe(200);
        expect((await owner.as.get(`/api/products/${seeds.product}`)).status).toBe(200);
        const rows = await owner.as.get(`${c(owner.company.id)}/accounts`);
        expect(rows.body.some((a: { id: string }) => a.id === seeds.account)).toBe(true);
      });
    }
  )
);
