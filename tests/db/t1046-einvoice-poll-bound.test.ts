import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EInvoiceProvider } from "../../server/services/einvoice-provider";
import { useHarness } from "./harness";

type WorkflowModule = typeof import("../../server/services/einvoice/workflow");
type CompanyProviderModule =
  typeof import("../../server/services/einvoice/providers/company-provider");

const refreshMock = vi.hoisted(() => ({
  calls: [] as string[],
  counts: new Map<string, number>(),
  failingIds: new Set<string>(),
  clock: new Date("2026-12-10T12:00:00.000Z"),
  onRefresh: null as ((invoiceId: string, at: Date) => Promise<void>) | null,
}));

const providerMock = vi.hoisted(() => ({
  provider: null as EInvoiceProvider | null,
}));

vi.mock("../../server/services/einvoice/workflow", async (importOriginal) => {
  const actual = await importOriginal<WorkflowModule>();
  return {
    ...actual,
    refreshAndPersist: vi.fn(async (args: { invoice: { id: string } }) => {
      const invoiceId = args.invoice.id;
      refreshMock.calls.push(invoiceId);
      refreshMock.counts.set(invoiceId, (refreshMock.counts.get(invoiceId) ?? 0) + 1);
      if (refreshMock.failingIds.has(invoiceId)) {
        return { ok: false as const, status: 502, error: "Provider unavailable" };
      }
      if (refreshMock.onRefresh) {
        await refreshMock.onRefresh(invoiceId, refreshMock.clock);
      }
      return { ok: true as const };
    }),
  };
});

vi.mock("../../server/services/einvoice/providers/company-provider", async (importOriginal) => {
  const actual = await importOriginal<CompanyProviderModule>();
  return {
    ...actual,
    getCompanyEInvoiceProvider: vi.fn(async () => {
      if (!providerMock.provider) throw new Error("Fake provider not initialized");
      return providerMock.provider;
    }),
  };
});

const h = useHarness();

const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;
const BASE_TIME = new Date("2026-12-10T12:00:00.000Z");
// Must match exported INFLIGHT_FRESH_BATCH and INFLIGHT_AGED_BATCH in provider-events.ts.
const FRESH_CAP = 200;
const AGED_CAP = 50;

const fakeProvider: EInvoiceProvider = {
  name: "acube",
  environment: "sandbox",
  capabilities: { submit: false, getStatus: true, receive: false, cancel: false },
  submit: async () => {
    throw new Error("Unexpected submit");
  },
  getStatus: async () => {
    throw new Error("Unexpected getStatus");
  },
  receive: async () => [],
  cancel: async () => {
    throw new Error("Unexpected cancel");
  },
  parseWebhook: () => null,
};

let invoiceSeq = 0;
const createdInvoiceIds: string[] = [];

beforeEach(() => {
  vi.stubEnv("ACUBE_ENV", "sandbox");
  refreshMock.calls.length = 0;
  refreshMock.counts.clear();
  refreshMock.failingIds.clear();
  refreshMock.clock = BASE_TIME;
  refreshMock.onRefresh = async (invoiceId, at) => {
    await h.sql("UPDATE einvoice_documents SET updated_at = $1 WHERE invoice_id = $2", [
      at.toISOString(),
      invoiceId,
    ]);
  };
  providerMock.provider = fakeProvider;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  if (createdInvoiceIds.length > 0) {
    const ids = createdInvoiceIds.splice(0, createdInvoiceIds.length);
    await h.sql("DELETE FROM einvoice_documents WHERE invoice_id = ANY($1::uuid[])", [ids]);
    await h.sql("DELETE FROM invoices WHERE id = ANY($1::uuid[])", [ids]);
  }
});

async function seedDocument(opts: {
  companyId: string;
  submittedAt: Date;
  updatedAt: Date;
  status?: string;
  deliveryStatus?: string;
  providerStatus?: string;
}): Promise<string> {
  const number = `INV-T1046-${++invoiceSeq}`;
  const providerMessageId = crypto.randomUUID();
  const status = opts.status ?? "submitted";
  const deliveryStatus = opts.deliveryStatus ?? "delivered";
  const providerStatus = opts.providerStatus ?? "delivered";

  const [invoice] = await h.sql<{ id: string }>(
    `INSERT INTO invoices
       (company_id, number, customer_name, date, status, einvoice_status, einvoice_provider, einvoice_provider_message_id)
     VALUES ($1, $2, 'Example Buyer LLC', $3, 'sent', $4, 'acube', $5)
     RETURNING id`,
    [opts.companyId, number, opts.submittedAt.toISOString(), status, providerMessageId]
  );
  createdInvoiceIds.push(invoice.id);

  await h.sql(
    `INSERT INTO einvoice_documents
       (company_id, invoice_id, status, provider, provider_message_id, delivery_status,
        provider_status, validation, submitted_at, created_at, updated_at)
     VALUES ($1, $2, $3, 'acube', $4, $5, $6, $7::jsonb, $8, $8, $9)`,
    [
      opts.companyId,
      invoice.id,
      status,
      providerMessageId,
      deliveryStatus,
      providerStatus,
      JSON.stringify({ valid: true, submission: { environment: "sandbox" } }),
      opts.submittedAt.toISOString(),
      opts.updatedAt.toISOString(),
    ]
  );

  return invoice.id;
}

/** Bulk-seeds in-flight documents and returns invoice IDs ordered by einvoice_documents.id ASC. */
async function seedDocumentBatch(opts: {
  companyId: string;
  count: number;
  submittedAt: Date;
  updatedAt: Date;
}): Promise<string[]> {
  const prefix = `INV-T1046-${++invoiceSeq}`;
  const rows = await h.sql<{ id: string }>(
    `WITH seeded_invoices AS (
       INSERT INTO invoices
         (company_id, number, customer_name, date, status, einvoice_status,
          einvoice_provider, einvoice_provider_message_id)
       SELECT $1::uuid,
              $2::text || '-' || gs::text,
              'Example Buyer LLC',
              ($3::timestamptz AT TIME ZONE 'UTC'),
              'sent',
              'submitted',
              'acube',
              gen_random_uuid()::text
         FROM generate_series(1, $4::int) AS gs
       RETURNING id, einvoice_provider_message_id
     ),
     seeded_docs AS (
       INSERT INTO einvoice_documents
         (company_id, invoice_id, status, provider, provider_message_id, delivery_status,
          provider_status, validation, submitted_at, created_at, updated_at)
       SELECT $1::uuid,
              si.id,
              'submitted',
              'acube',
              si.einvoice_provider_message_id,
              'delivered',
              'delivered',
              $5::jsonb,
              ($3::timestamptz AT TIME ZONE 'UTC'),
              ($3::timestamptz AT TIME ZONE 'UTC'),
              ($6::timestamptz AT TIME ZONE 'UTC')
         FROM seeded_invoices si
       RETURNING id AS doc_id, invoice_id
     )
     SELECT invoice_id AS id
       FROM seeded_docs
      ORDER BY doc_id ASC`,
    [
      opts.companyId,
      prefix,
      opts.submittedAt.toISOString(),
      opts.count,
      JSON.stringify({ valid: true, submission: { environment: "sandbox" } }),
      opts.updatedAt.toISOString(),
    ]
  );
  for (const row of rows) createdInvoiceIds.push(row.id);
  return rows.map((row) => row.id);
}

async function pollTick(now: Date, opts: { companyId?: string } = {}) {
  refreshMock.clock = now;
  const { runProviderPoll } = await import("../../server/services/einvoice/provider-events");
  return runProviderPoll("acube", {
    now,
    ...(opts.companyId ? { companyId: opts.companyId, provider: fakeProvider } : {}),
  });
}

describe("T-1046: bounded e-invoice provider poll", () => {
  it("(a) caps aged waiting documents to INFLIGHT_AGED_BATCH per tick", async () => {
    const tenant = await h.createTenant();
    const submittedAt = new Date(BASE_TIME.getTime() - 40 * DAY_MS);

    for (let i = 0; i < 60; i++) {
      await seedDocument({
        companyId: tenant.company.id,
        submittedAt,
        updatedAt: new Date(BASE_TIME.getTime() - 25 * HOUR_MS - (60 - i) * 1000),
      });
    }

    const res = await pollTick(BASE_TIME, { companyId: tenant.company.id });
    expect(res.refreshed).toBe(AGED_CAP);
    expect(refreshMock.calls).toHaveLength(AGED_CAP);
  });

  it("(b) spaces aged polls by the tier gap instead of polling every tick", async () => {
    const tenant = await h.createTenant();
    // 2 days old -> aged tier with 1-hour minimum gap between polls.
    const docId = await seedDocument({
      companyId: tenant.company.id,
      submittedAt: new Date(BASE_TIME.getTime() - 2 * DAY_MS),
      updatedAt: new Date(BASE_TIME.getTime() - 2 * HOUR_MS),
    });

    const first = await pollTick(BASE_TIME, { companyId: tenant.company.id });
    expect(first.refreshed).toBe(1);
    expect(refreshMock.counts.get(docId)).toBe(1);

    const tooSoon = await pollTick(new Date(BASE_TIME.getTime() + 30 * MIN_MS), {
      companyId: tenant.company.id,
    });
    expect(tooSoon.refreshed).toBe(0);
    expect(refreshMock.counts.get(docId)).toBe(1);

    const dueAgain = await pollTick(new Date(BASE_TIME.getTime() + 70 * MIN_MS), {
      companyId: tenant.company.id,
    });
    expect(dueAgain.refreshed).toBe(1);
    expect(refreshMock.counts.get(docId)).toBe(2);
  });

  it("(c) polls a deferred aged document within 24 h of its last poll", async () => {
    const tenant = await h.createTenant();
    // 10 days old (6-hour gap), last polled ~6 hours ago so all 60 are due on the first tick.
    const submittedAt = new Date(BASE_TIME.getTime() - 10 * DAY_MS);
    const ids: string[] = [];
    const lastPolledAt = new Map<string, Date>();

    for (let i = 0; i < 60; i++) {
      const updatedAt = new Date(BASE_TIME.getTime() - 6 * HOUR_MS - (60 - i) * 1000);
      const id = await seedDocument({
        companyId: tenant.company.id,
        submittedAt,
        updatedAt,
      });
      ids.push(id);
      lastPolledAt.set(id, updatedAt);
    }

    const first = await pollTick(BASE_TIME, { companyId: tenant.company.id });
    expect(first.refreshed).toBe(AGED_CAP);

    const deferredIds = ids.filter((id) => (refreshMock.counts.get(id) ?? 0) === 0);
    expect(deferredIds).toHaveLength(60 - AGED_CAP);

    const polledAt = new Map<string, Date>();
    let tickTime = BASE_TIME;
    for (let step = 1; step <= 6 && polledAt.size < deferredIds.length; step++) {
      tickTime = new Date(BASE_TIME.getTime() + step * 10 * MIN_MS);
      await pollTick(tickTime, { companyId: tenant.company.id });
      for (const id of deferredIds) {
        if (!polledAt.has(id) && (refreshMock.counts.get(id) ?? 0) >= 1) {
          polledAt.set(id, tickTime);
        }
      }
    }

    expect(polledAt.size).toBe(deferredIds.length);
    for (const id of deferredIds) {
      const elapsed = polledAt.get(id)!.getTime() - lastPolledAt.get(id)!.getTime();
      expect(elapsed).toBeLessThanOrEqual(24 * HOUR_MS);
    }
  });

  it("(d) polls fresh documents without starvation while capping the aged batch", async () => {
    const tenant = await h.createTenant();
    const agedSubmittedAt = new Date(BASE_TIME.getTime() - 40 * DAY_MS);

    for (let i = 0; i < 60; i++) {
      await seedDocument({
        companyId: tenant.company.id,
        submittedAt: agedSubmittedAt,
        updatedAt: new Date(BASE_TIME.getTime() - 48 * HOUR_MS - (60 - i) * 1000),
      });
    }

    // Much newer updated_at than the 60 aged rows, but submitted 2 h ago (fresh tier).
    const freshId = await seedDocument({
      companyId: tenant.company.id,
      submittedAt: new Date(BASE_TIME.getTime() - 2 * HOUR_MS),
      updatedAt: new Date(BASE_TIME.getTime() - 10 * MIN_MS),
    });

    const res = await pollTick(BASE_TIME, { companyId: tenant.company.id });
    expect(refreshMock.counts.get(freshId)).toBe(1);
    expect(refreshMock.calls[0]).toBe(freshId);
    expect(res.refreshed).toBe(1 + AGED_CAP);
  });

  it("(e) serves aged documents across companies in round-robin order", async () => {
    const heavy = await h.createTenant();
    const light = await h.createSecondTenant();
    const submittedAt = new Date(BASE_TIME.getTime() - 40 * DAY_MS);

    const heavyIds: string[] = [];
    for (let i = 0; i < 60; i++) {
      heavyIds.push(
        await seedDocument({
          companyId: heavy.company.id,
          submittedAt,
          updatedAt: new Date(BASE_TIME.getTime() - 72 * HOUR_MS - (60 - i) * 1000),
        })
      );
    }

    const lightIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      lightIds.push(
        await seedDocument({
          companyId: light.company.id,
          submittedAt,
          updatedAt: new Date(BASE_TIME.getTime() - 25 * HOUR_MS - (5 - i) * 1000),
        })
      );
    }

    // With 65 due rows and cap 50, BASE_TIME starts the ring window at pos = (tick * 50) % 65 = 5,
    // covering pos 5..54. Positions 0..9 alternate between the two companies by company_id ASC, so
    // pos 5..9 hold 2 light rows if light.company.id < heavy.company.id, or 3 otherwise.
    const res = await pollTick(BASE_TIME);
    expect(res.refreshed).toBe(AGED_CAP);

    const lightSet = new Set(lightIds);
    const heavySet = new Set(heavyIds);
    const lightPolled = refreshMock.calls.filter((id) => lightSet.has(id)).length;
    const heavyPolled = refreshMock.calls.filter((id) => heavySet.has(id)).length;
    const expectedLightFirstTick =
      light.company.id.toLowerCase() < heavy.company.id.toLowerCase() ? 2 : 3;

    expect(lightPolled).toBe(expectedLightFirstTick);
    expect(heavyPolled).toBe(AGED_CAP - expectedLightFirstTick);

    const firstFive = refreshMock.calls.slice(0, 5);
    expect(firstFive.filter((id) => lightSet.has(id))).toHaveLength(expectedLightFirstTick);
    expect(firstFive.filter((id) => heavySet.has(id))).toHaveLength(5 - expectedLightFirstTick);
    for (let i = 0; i < firstFive.length - 1; i++) {
      expect(lightSet.has(firstFive[i])).not.toBe(lightSet.has(firstFive[i + 1]));
    }

    const res2 = await pollTick(new Date(BASE_TIME.getTime() + 10 * MIN_MS));
    expect(res2.refreshed).toBe(65 - AGED_CAP);
    expect(lightIds.every((id) => refreshMock.counts.get(id) === 1)).toBe(true);
    expect(heavyIds.every((id) => refreshMock.counts.get(id) === 1)).toBe(true);
  });

  it("(f) never polls a settled document that is already delivered and accepted", async () => {
    const tenant = await h.createTenant();

    await seedDocument({
      companyId: tenant.company.id,
      submittedAt: new Date(BASE_TIME.getTime() - 2 * HOUR_MS),
      updatedAt: new Date(BASE_TIME.getTime() - HOUR_MS),
      status: "accepted",
      deliveryStatus: "delivered",
      providerStatus: "accepted",
    });
    await seedDocument({
      companyId: tenant.company.id,
      submittedAt: new Date(BASE_TIME.getTime() - 40 * DAY_MS),
      updatedAt: new Date(BASE_TIME.getTime() - 48 * HOUR_MS),
      status: "accepted",
      deliveryStatus: "delivered",
      providerStatus: "accepted",
    });

    expect((await pollTick(BASE_TIME, { companyId: tenant.company.id })).refreshed).toBe(0);
    expect(
      (
        await pollTick(new Date(BASE_TIME.getTime() + 2 * HOUR_MS), {
          companyId: tenant.company.id,
        })
      ).refreshed
    ).toBe(0);
    expect(
      (
        await pollTick(new Date(BASE_TIME.getTime() + 48 * HOUR_MS), {
          companyId: tenant.company.id,
        })
      ).refreshed
    ).toBe(0);
    expect(refreshMock.calls).toEqual([]);
  });

  it("(g) rotates past failing aged documents within ceil(61 / 50) = 2 ticks", async () => {
    const tenant = await h.createTenant();
    const totalDocs = 61;
    const submittedAt = new Date(BASE_TIME.getTime() - 40 * DAY_MS);
    const failingUpdatedAt = new Date(BASE_TIME.getTime() - 48 * HOUR_MS);

    const orderedIds = await seedDocumentBatch({
      companyId: tenant.company.id,
      count: totalDocs,
      submittedAt,
      updatedAt: failingUpdatedAt,
    });

    // At BASE_TIME, tick0 = 2_994_840 -> start0 = (tick0 * 50) % 61 = 54, so tick 0 covers
    // pos 54..60 and 0..42 (50 docs) and skips pos 43..53; tick 1 starts at pos 43 and covers
    // the skipped positions. Place the good doc at pos 43 with a newer updated_at so it is
    // missed by tick 0 (and permanently starved under updated_at ordering) and rescued on tick 1.
    const tick0 = BigInt(Math.floor(BASE_TIME.getTime() / (10 * MIN_MS)));
    const start0 = Number((tick0 * BigInt(AGED_CAP)) % BigInt(totalDocs));
    const skippedPos = (start0 + AGED_CAP) % totalDocs;
    const goodId = orderedIds[skippedPos];

    for (const id of orderedIds) {
      if (id !== goodId) refreshMock.failingIds.add(id);
    }
    await h.sql(
      "UPDATE einvoice_documents SET updated_at = ($1::timestamptz AT TIME ZONE 'UTC') WHERE invoice_id = $2::uuid",
      [new Date(BASE_TIME.getTime() - 30 * HOUR_MS).toISOString(), goodId]
    );

    let firstRefreshedTick: number | null = null;
    const refreshedByTick: number[] = [];
    const callsByTick: string[][] = [];

    for (let k = 0; k <= 2; k++) {
      const before = refreshMock.calls.length;
      const res = await pollTick(new Date(BASE_TIME.getTime() + k * 10 * MIN_MS), {
        companyId: tenant.company.id,
      });
      refreshedByTick.push(res.refreshed);
      callsByTick.push(refreshMock.calls.slice(before));
      if (firstRefreshedTick === null && res.refreshed > 0) {
        firstRefreshedTick = k;
      }
    }

    expect(callsByTick[0]).toHaveLength(AGED_CAP);
    expect(callsByTick[1]).toHaveLength(AGED_CAP);
    expect(callsByTick[2]).toHaveLength(AGED_CAP);
    expect(refreshedByTick).toEqual([0, 1, 0]);
    expect(firstRefreshedTick).toBe(1);
    expect(refreshMock.counts.get(goodId)).toBe(1);
    expect(new Set([...callsByTick[0], ...callsByTick[1]]).size).toBe(totalDocs);
  });

  it("(h) rotates past failing fresh documents within ceil(211 / 200) = 2 ticks", async () => {
    const tenant = await h.createTenant();
    const totalDocs = 211;
    const submittedAt = new Date(BASE_TIME.getTime() - 2 * HOUR_MS);
    const failingUpdatedAt = new Date(BASE_TIME.getTime() - 30 * MIN_MS);

    const orderedIds = await seedDocumentBatch({
      companyId: tenant.company.id,
      count: totalDocs,
      submittedAt,
      updatedAt: failingUpdatedAt,
    });

    // At BASE_TIME, tick0 = 2_994_840 -> start0 = (tick0 * 200) % 211 = 190, so tick 0 covers
    // pos 190..210 and 0..178 (200 docs) and skips pos 179..189; tick 1 starts at pos 179 and
    // covers the skipped positions.
    const tick0 = BigInt(Math.floor(BASE_TIME.getTime() / (10 * MIN_MS)));
    const start0 = Number((tick0 * BigInt(FRESH_CAP)) % BigInt(totalDocs));
    const skippedPos = (start0 + FRESH_CAP) % totalDocs;
    const goodId = orderedIds[skippedPos];

    for (const id of orderedIds) {
      if (id !== goodId) refreshMock.failingIds.add(id);
    }
    await h.sql(
      "UPDATE einvoice_documents SET updated_at = ($1::timestamptz AT TIME ZONE 'UTC') WHERE invoice_id = $2::uuid",
      [new Date(BASE_TIME.getTime() - 5 * MIN_MS).toISOString(), goodId]
    );

    let firstRefreshedTick: number | null = null;
    const refreshedByTick: number[] = [];
    const callsByTick: string[][] = [];

    for (let k = 0; k <= 1; k++) {
      const before = refreshMock.calls.length;
      const res = await pollTick(new Date(BASE_TIME.getTime() + k * 10 * MIN_MS), {
        companyId: tenant.company.id,
      });
      refreshedByTick.push(res.refreshed);
      callsByTick.push(refreshMock.calls.slice(before));
      if (firstRefreshedTick === null && res.refreshed > 0) {
        firstRefreshedTick = k;
      }
    }

    expect(callsByTick[0]).toHaveLength(FRESH_CAP);
    expect(callsByTick[1]).toHaveLength(FRESH_CAP);
    expect(refreshedByTick).toEqual([0, 1]);
    expect(firstRefreshedTick).toBe(1);
    expect(refreshMock.counts.get(goodId)).toBe(1);
    expect(new Set([...callsByTick[0], ...callsByTick[1]]).size).toBe(totalDocs);
  });
});
