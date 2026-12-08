// T-790: HTTP adapter credentials are deployment-wide, so a provider document id may be held by
// ONE invoice across ALL companies. Also: a successful poll settles mayHaveLanded, and a stored
// id resets notFoundPolls.
import { sql } from "drizzle-orm";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { HttpEInvoiceProvider } from "../../server/services/einvoice-provider-http";
import { useHarness } from "./harness";
import { recordTestAppointment } from "./einvoice-appointment-fixture";
import { dubaiToday } from "../helpers/dates";

const state = vi.hoisted(() => ({ provider: null as unknown }));
vi.mock("../../server/services/einvoice/providers/company-provider", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../server/services/einvoice/providers/company-provider")
  >()),
  getCompanyEInvoiceProvider: async () => state.provider,
}));

// A one-shot hook that runs when the persist transaction (the next locked read of the invoice's
// document after the dispatch) starts: it lets a test take an id "between dispatch and persist".
const race = vi.hoisted(() => ({
  armedFor: null as string | null,
  run: null as null | ((conn: unknown) => Promise<void>),
}));
vi.mock("../../server/services/einvoice/store", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/services/einvoice/store")>();
  return {
    ...real,
    getEInvoiceDocument: async (
      companyId: string,
      invoiceId: string,
      conn?: unknown,
      lock?: "update" | "skip-locked"
    ) => {
      if (lock === "update" && race.armedFor === invoiceId && race.run) {
        const run = race.run;
        race.armedFor = null;
        race.run = null;
        await run(conn);
      }
      return real.getEInvoiceDocument(companyId, invoiceId, conn as never, lock);
    },
  };
});

const h = useHarness();

type Call = { method: string; url: string };
type Script = (call: Call, n: number) => Response | Promise<Response>;
const json = (status: number, body: unknown = { message: "x" }) =>
  new Response(JSON.stringify(body), { status });
const timeout = () => {
  throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
};

function scripted(script: Script) {
  const calls: Call[] = [];
  const provider = new HttpEInvoiceProvider(
    { EINVOICE_ASP_BASE_URL: "https://asp.example.ae/v1", EINVOICE_ASP_API_KEY: "k" } as never,
    {
      fetch: (async (url: string, init?: RequestInit) => {
        const call = { method: init?.method ?? "GET", url: String(url) };
        calls.push(call);
        return script(call, calls.filter((c) => c.method === call.method).length);
      }) as unknown as typeof fetch,
    }
  );
  return { provider, calls };
}

async function readyInvoice() {
  const tenant = await h.createTenant({
    emailVerified: true,
    companyColumns: {
      trn_vat_number: "100123456700003",
      legal_name: "Pearl Trading L.L.C.",
      address_street: "Office 1204, Al Saqr Tower",
      address_city: "Dubai",
      address_country: "AE",
      emirate: "dubai",
      trade_licence_no: "CN-1234567",
      trade_licence_authority: "Dubai Department of Economy and Tourism",
    },
  });
  const contact = await tenant.as.post(`/api/companies/${tenant.company.id}/customer-contacts`, {
    name: "Acme Gulf FZ-LLC",
    trnNumber: "100765432100003",
    address: "Building 7, Dubai Internet City",
    city: "Dubai",
    emirate: "dubai",
    country: "AE",
  });
  expect(contact.status, contact.text).toBeLessThan(300);
  const created = await tenant.as.post(`/api/companies/${tenant.company.id}/invoices`, {
    customerName: "Acme Gulf FZ-LLC",
    customerTrn: "100765432100003",
    contactId: contact.body.id,
    date: dubaiToday(),
    paymentTerms: "net30",
    lines: [{ description: "Consulting", quantity: 2, unitPrice: 500, vatRate: 5 }],
  });
  expect(created.status, created.text).toBe(200);
  const issued = await tenant.as.patch(`/api/invoices/${created.body.id}/status`, {
    status: "sent",
  });
  expect(issued.status, issued.text).toBe(200);
  const { storage } = await import("../../server/storage");
  const company = (await storage.getCompany(tenant.company.id))!;
  const invoice = (await storage.getInvoice(created.body.id, company.id))!;
  await recordTestAppointment(tenant, "http");
  return { tenant, invoice, company, actorId: tenant.user.id };
}
type Ready = Awaited<ReturnType<typeof readyInvoice>>;

async function stored(invoiceId: string) {
  const [row] = await h.sql(
    `SELECT d.delivery_status, d.provider_message_id, i.einvoice_provider_message_id,
       d.next_retry_at AT TIME ZONE 'UTC' AS next_retry_at,
       d.validation->'submission'->>'mayHaveLanded' AS may_have_landed,
       d.validation->'submission'->>'notFoundPolls' AS not_found_polls
     FROM einvoice_documents AS d JOIN invoices AS i ON d.invoice_id = i.id
     WHERE d.invoice_id = $1`,
    [invoiceId]
  );
  return row;
}

async function queue(args: Ready, provider: HttpEInvoiceProvider) {
  const { enqueueEInvoiceSubmission } = await import("../../server/services/einvoice/workflow");
  const now = new Date();
  const queued = await enqueueEInvoiceSubmission({
    invoice: args.invoice,
    company: args.company,
    actorId: args.actorId,
    provider,
    now,
  });
  expect(queued.ok, JSON.stringify(queued)).toBe(true);
  await h.sql("UPDATE einvoice_documents SET next_retry_at = NULL WHERE invoice_id <> $1", [
    args.invoice.id,
  ]);
  return now;
}

async function runOnce(args: Ready, provider: HttpEInvoiceProvider, now: Date) {
  const { runEInvoiceRetries } = await import("../../server/services/einvoice/workflow");
  await runEInvoiceRetries(now, () => provider);
  return stored(args.invoice.id);
}

/** timeout, then a 409 that names `id` and a GET that proves it: the retry's adopt path. */
async function adoptVia409(args: Ready, id: string, onFirst?: () => Promise<void>) {
  const s = scripted((c, n) => {
    if (c.method === "GET") return json(200, { id, status: "accepted" });
    return n === 1 ? timeout() : json(409, { message: "duplicate", id });
  });
  const now = await queue(args, s.provider);
  const first = await runOnce(args, s.provider, now);
  await onFirst?.();
  return runOnce(args, s.provider, new Date(first.next_retry_at));
}

describe("T-790 duplicate provider document ids across companies", () => {
  it("the 409 auto-adopt falls back to needs_link when another company holds the id", async () => {
    const a = await readyInvoice();
    const adopted = await adoptVia409(a, "asp-shared");
    expect(adopted).toMatchObject({ provider_message_id: "asp-shared" });

    const b = await readyInvoice();
    const held = await adoptVia409(b, "asp-shared");
    expect(held).toMatchObject({
      delivery_status: "needs_link",
      may_have_landed: "true",
      provider_message_id: null,
      einvoice_provider_message_id: null,
    });
    // Company A's link is untouched.
    expect(await stored(a.invoice.id)).toMatchObject({ provider_message_id: "asp-shared" });
  });

  it("an operator link of an id another company holds is refused generically (409)", async () => {
    const a = await readyInvoice();
    await adoptVia409(a, "asp-held");
    const b = await readyInvoice();
    const s = scripted((_c, n) => (n === 1 ? timeout() : json(409, { message: "duplicate" })));
    const now = await queue(b, s.provider);
    const first = await runOnce(b, s.provider, now);
    const held = await runOnce(b, s.provider, new Date(first.next_retry_at));
    expect(held.delivery_status).toBe("needs_link");
    state.provider = scripted(() => json(200, { id: "asp-held", status: "accepted" })).provider;
    const r = await b.tenant.as.post(`/api/invoices/${b.invoice.id}/einvoice/link`, {
      providerMessageId: "asp-held",
    });
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("EINVOICE_LINK_REJECTED");
    // The answer never names the other company, its invoice or its number.
    expect(r.text).not.toContain(a.company.id);
    expect(r.text).not.toContain(a.invoice.id);
    expect((await stored(b.invoice.id)).delivery_status).toBe("needs_link");
    expect(await stored(a.invoice.id)).toMatchObject({ provider_message_id: "asp-held" });
  });
});

describe("T-790 auto-adopt race", () => {
  it("an id another company takes between dispatch and persist ends in needs_link", async () => {
    const b = await readyInvoice();
    await adoptVia409(b, "asp-other");
    const a = await readyInvoice();
    // The 409 names asp-race and the lookup proves it; no one holds it at dispatch time.
    const s = scripted((c, n) => {
      if (c.method === "GET") {
        race.armedFor = a.invoice.id;
        // Runs on the persist transaction's own connection (the test pool is a single connection
        // under PGlite, so a second connection would wait on the open transaction).
        race.run = async (conn) => {
          await (conn as { execute: (q: unknown) => Promise<unknown> }).execute(
            sql`UPDATE einvoice_documents SET provider_message_id = 'asp-race' WHERE invoice_id = ${b.invoice.id}`
          );
        };
        return json(200, { id: "asp-race", status: "accepted" });
      }
      return n === 1 ? timeout() : json(409, { message: "duplicate", id: "asp-race" });
    });
    const now = await queue(a, s.provider);
    const first = await runOnce(a, s.provider, now);
    const held = await runOnce(a, s.provider, new Date(first.next_retry_at));
    expect(race.armedFor).toBeNull();
    expect(held).toMatchObject({
      delivery_status: "needs_link",
      may_have_landed: "true",
      provider_message_id: null,
      einvoice_provider_message_id: null,
    });
    expect(await stored(b.invoice.id)).toMatchObject({ provider_message_id: "asp-race" });
  });
});

describe("T-790 auto-adopt lock", () => {
  it("the persist step waits on the provider-document advisory lock", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const a = await readyInvoice();
    const s = scripted((c, n) =>
      c.method === "GET"
        ? json(200, { id: "asp-lock", status: "accepted" })
        : n === 1
          ? timeout()
          : json(409, { message: "duplicate", id: "asp-lock" })
    );
    const now = await queue(a, s.provider);
    const first = await runOnce(a, s.provider, now);

    // The HTTP adapter has no submission scope, so the key carries no company.
    const key = JSON.stringify([null, s.provider.name, s.provider.environment, "asp-lock"]);
    const blocker = new pg.Client({ connectionString: h.databaseUrl });
    try {
      await blocker.connect();
      const { rows } = await blocker.query<{ pid: number }>(
        `SELECT pg_backend_pid() AS pid, pg_advisory_lock(hashtextextended($1, 0))`,
        [key]
      );
      const second = runOnce(a, s.provider, new Date(first.next_retry_at));
      await vi.waitFor(
        async () => {
          const blocked = await h.sql(
            `SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
              AND $1::int = ANY(pg_blocking_pids(pid))`,
            [rows[0].pid]
          );
          expect(blocked).toHaveLength(1);
        },
        { timeout: 8_000, interval: 25 }
      );
      await blocker.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]);
      expect(await second).toMatchObject({ provider_message_id: "asp-lock" });
    } finally {
      await blocker.end();
    }
  });
});

describe("T-790 recovery flags", () => {
  it("a stored id resets notFoundPolls; a successful poll clears mayHaveLanded", async () => {
    const a = await readyInvoice();
    const adopted = await adoptVia409(a, "asp-reset", async () => {
      await h.sql(
        `UPDATE einvoice_documents
            SET validation = jsonb_set(validation, '{submission,notFoundPolls}', '2')
          WHERE invoice_id = $1`,
        [a.invoice.id]
      );
    });
    expect(adopted).toMatchObject({
      provider_message_id: "asp-reset",
      not_found_polls: "0",
      may_have_landed: "false",
    });

    // Re-arm the sticky flag on a document that holds an id; one successful poll settles it.
    await h.sql(
      `UPDATE einvoice_documents
          SET validation = jsonb_set(validation, '{submission,mayHaveLanded}', 'true')
        WHERE invoice_id = $1`,
      [a.invoice.id]
    );
    const { storage } = await import("../../server/storage");
    const { refreshAndPersist } = await import("../../server/services/einvoice/workflow");
    const polled = await refreshAndPersist({
      invoice: (await storage.getInvoice(a.invoice.id, a.company.id))!,
      company: a.company,
      provider: scripted(() => json(200, { id: "asp-reset", status: "accepted" })).provider,
    });
    expect(polled.ok, JSON.stringify(polled)).toBe(true);
    expect((await stored(a.invoice.id)).may_have_landed).toBe("false");
  });
});
