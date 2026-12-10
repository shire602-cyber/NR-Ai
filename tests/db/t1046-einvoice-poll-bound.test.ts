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
    const { INFLIGHT_AGED_BATCH } = await import("../../server/services/einvoice/provider-events");
    const submittedAt = new Date(BASE_TIME.getTime() - 40 * DAY_MS);

    for (let i = 0; i < 60; i++) {
      await seedDocument({
        companyId: tenant.company.id,
        submittedAt,
        updatedAt: new Date(BASE_TIME.getTime() - 25 * HOUR_MS - (60 - i) * 1000),
      });
    }

    const res = await pollTick(BASE_TIME, { companyId: tenant.company.id });
    expect(INFLIGHT_AGED_BATCH).toBe(50);
    expect(res.refreshed).toBe(INFLIGHT_AGED_BATCH);
    expect(refreshMock.calls).toHaveLength(INFLIGHT_AGED_BATCH);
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
    const { INFLIGHT_AGED_BATCH } = await import("../../server/services/einvoice/provider-events");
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
    expect(first.refreshed).toBe(INFLIGHT_AGED_BATCH);

    const deferredIds = ids.filter((id) => (refreshMock.counts.get(id) ?? 0) === 0);
    expect(deferredIds).toHaveLength(60 - INFLIGHT_AGED_BATCH);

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
    const { INFLIGHT_AGED_BATCH } = await import("../../server/services/einvoice/provider-events");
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
    expect(res.refreshed).toBe(1 + INFLIGHT_AGED_BATCH);
  });

  it("(e) serves aged documents across companies in round-robin order", async () => {
    const heavy = await h.createTenant();
    const light = await h.createSecondTenant();
    const { INFLIGHT_AGED_BATCH } = await import("../../server/services/einvoice/provider-events");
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

    const res = await pollTick(BASE_TIME);
    expect(res.refreshed).toBe(INFLIGHT_AGED_BATCH);

    const lightSet = new Set(lightIds);
    const heavySet = new Set(heavyIds);
    const lightPolled = refreshMock.calls.filter((id) => lightSet.has(id)).length;
    const heavyPolled = refreshMock.calls.filter((id) => heavySet.has(id)).length;

    expect(lightPolled).toBe(5);
    expect(heavyPolled).toBe(INFLIGHT_AGED_BATCH - 5);

    const firstTen = refreshMock.calls.slice(0, 10);
    expect(firstTen.filter((id) => lightSet.has(id))).toHaveLength(5);
    expect(firstTen.filter((id) => heavySet.has(id))).toHaveLength(5);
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
});
