// T-1050 - cancelling an e-invoice must not hold the invoice row lock while the provider answers.
// A cancel claim (operation id + time) lives in the document's submission JSON; the provider is
// called with no transaction open; a second transaction confirms the same claim and applies it.
import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

const date = "2026-01-20";
const MSG = "acube-doc-1050";
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

const newTenant = () =>
  h.createTenant({
    companyColumns: {
      emirate: "dubai",
      trn_vat_number: "100000000000013",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });

async function submittedInvoice(t: Tenant): Promise<string> {
  const draft = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Cancel Lock LLC",
    date,
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Services", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(draft.status, draft.text).toBe(200);
  const issued = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(200);
  const id = draft.body.id as string;
  await h.sql(
    `UPDATE invoices SET einvoice_status = 'submitted', einvoice_provider_message_id = $2 WHERE id = $1::uuid`,
    [id, MSG]
  );
  await h.sql(
    `INSERT INTO einvoice_documents (company_id, invoice_id, status, provider_message_id)
     VALUES ($1::uuid, $2::uuid, 'submitted', $3)`,
    [t.company.id, id, MSG]
  );
  return id;
}

const einvStatus = async (id: string) =>
  (
    await h.sql<{ s: string; d: string | null }>(
      `SELECT einvoice_status AS s, einvoice_status_detail AS d FROM invoices WHERE id = $1::uuid`,
      [id]
    )
  )[0];
const claimOf = async (id: string) =>
  (
    await h.sql<{ c: { operationId: string } | null }>(
      `SELECT validation->'submission'->'cancelClaim' AS c FROM einvoice_documents WHERE invoice_id = $1::uuid`,
      [id]
    )
  )[0].c;
const ageClaim = (id: string) =>
  h.sql(
    `UPDATE einvoice_documents
        SET validation = jsonb_set(validation, '{submission,cancelClaim,claimedAt}',
                                   to_jsonb((now() - interval '10 minutes')::text))
      WHERE invoice_id = $1::uuid`,
    [id]
  );

type Deferred = { promise: Promise<void>; resolve: () => void };
function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

async function makeProvider(opts: {
  cancel?: (n: number) => Promise<{ status: string; detail?: string | null }>;
  status?: () => Promise<string>;
}) {
  const { MockEInvoiceProvider } = await import("../../server/services/einvoice-provider");
  class Provider extends MockEInvoiceProvider {
    cancelCalls = 0;
    statusCalls = 0;
    async cancel(providerMessageId: string) {
      this.cancelCalls++;
      const r = (await opts.cancel?.(this.cancelCalls)) ?? { status: "cancelled" };
      return { providerMessageId, status: r.status, detail: r.detail ?? null } as never;
    }
    async getStatus(providerMessageId: string) {
      this.statusCalls++;
      const status = (await opts.status?.()) ?? "submitted";
      return { providerMessageId, status, detail: null } as never;
    }
  }
  return new Provider();
}

async function cancel(
  t: Tenant,
  id: string,
  provider: unknown,
  reason = "Customer withdrew the order"
) {
  const { storage } = await import("../../server/storage");
  const { cancelAndPersist } = await import("../../server/services/einvoice/workflow");
  const invoice = (await storage.getInvoice(id, t.company.id))!;
  const company = (await storage.getCompany(t.company.id))!;
  return cancelAndPersist({ invoice, company, provider: provider as never, reason });
}

async function until(check: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
}

it("T-1050: two concurrent cancels make one provider call and one 409", async () => {
  const t = await newTenant();
  const id = await submittedInvoice(t);
  const gate = deferred();
  const provider = await makeProvider({
    cancel: () => gate.promise.then(() => ({ status: "cancelled" })),
  });
  const first = cancel(t, id, provider);
  await until(() => provider.cancelCalls === 1);

  const second = await cancel(t, id, provider);
  expect(second.ok).toBe(false);
  expect((second as { status: number }).status).toBe(409);
  expect((second as { code: string }).code).toBe("EINVOICE_CANCEL_IN_PROGRESS");

  gate.resolve();
  const done = await first;
  expect(done.ok).toBe(true);
  expect(provider.cancelCalls).toBe(1);
  expect((await einvStatus(id)).s).toBe("cancelled");
  expect(await claimOf(id)).toBeNull();
});

it("T-1050: while the provider call is pending another connection can lock and write the invoice row", async () => {
  const t = await newTenant();
  const id = await submittedInvoice(t);
  const gate = deferred();
  const provider = await makeProvider({
    cancel: () => gate.promise.then(() => ({ status: "cancelled" })),
  });
  const pending = cancel(t, id, provider);
  await until(() => provider.cancelCalls === 1);

  // NOWAIT fails at once if the row is locked; the old code held this lock for the whole call.
  const rows = await h.sql<{ id: string }>(
    `SELECT id FROM invoices WHERE id = $1::uuid FOR UPDATE NOWAIT`,
    [id]
  );
  expect(rows).toHaveLength(1);
  await h.sql(`UPDATE invoices SET notes = 'edited during cancel' WHERE id = $1::uuid`, [id]);
  expect(await claimOf(id)).not.toBeNull();

  gate.resolve();
  expect((await pending).ok).toBe(true);
  const [row] = await h.sql<{ notes: string }>(`SELECT notes FROM invoices WHERE id = $1::uuid`, [
    id,
  ]);
  expect(row.notes).toBe("edited during cancel");
});

it("T-1050: a status refresh is refused while a cancel claim is live", async () => {
  const t = await newTenant();
  const id = await submittedInvoice(t);
  const gate = deferred();
  const provider = await makeProvider({
    cancel: () => gate.promise.then(() => ({ status: "cancelled" })),
  });
  const pending = cancel(t, id, provider);
  await until(() => provider.cancelCalls === 1);

  const { storage } = await import("../../server/storage");
  const { refreshAndPersist } = await import("../../server/services/einvoice/workflow");
  const invoice = (await storage.getInvoice(id, t.company.id))!;
  const company = (await storage.getCompany(t.company.id))!;
  const refreshed = await refreshAndPersist({ invoice, company, provider });
  expect(refreshed.ok).toBe(false);
  expect((refreshed as { code: string }).code).toBe("EINVOICE_CANCEL_IN_PROGRESS");
  expect(provider.statusCalls).toBe(0);

  gate.resolve();
  expect((await pending).ok).toBe(true);
});

it("T-1050: a provider timeout keeps the claim; the retry after the lease asks the status first", async () => {
  const t = await newTenant();
  const id = await submittedInvoice(t);
  const timedOut = await makeProvider({
    cancel: () => Promise.reject(new Error("timeout")),
  });
  const first = await cancel(t, id, timedOut);
  expect(first.ok).toBe(false);
  expect((first as { code: string }).code).toBe("EINVOICE_CANCEL_UNCERTAIN");
  const claim = await claimOf(id);
  expect(claim).not.toBeNull();
  expect((await einvStatus(id)).s).toBe("submitted");

  // Inside the lease the claim still blocks a second cancel.
  const blocked = await cancel(t, id, timedOut);
  expect((blocked as { code: string }).code).toBe("EINVOICE_CANCEL_IN_PROGRESS");
  expect(timedOut.cancelCalls).toBe(1);

  // After the lease the provider already cancelled it: record that, send nothing.
  await ageClaim(id);
  const cancelledAtProvider = await makeProvider({ status: async () => "cancelled" });
  const retried = await cancel(t, id, cancelledAtProvider);
  expect(retried.ok).toBe(true);
  expect(cancelledAtProvider.statusCalls).toBe(1);
  expect(cancelledAtProvider.cancelCalls).toBe(0);
  expect((await einvStatus(id)).s).toBe("cancelled");
  expect(await claimOf(id)).toBeNull();
});

it("T-1050: after the lease, a document the provider still holds is cancelled with a new operation", async () => {
  const t = await newTenant();
  const id = await submittedInvoice(t);
  await cancel(t, id, await makeProvider({ cancel: () => Promise.reject(new Error("crash")) }));
  const old = await claimOf(id);
  await ageClaim(id);
  const provider = await makeProvider({ status: async () => "submitted" });
  const retried = await cancel(t, id, provider);
  expect(retried.ok).toBe(true);
  expect(provider.statusCalls).toBe(1);
  expect(provider.cancelCalls).toBe(1);
  expect(old).not.toBeNull();
  expect((await einvStatus(id)).s).toBe("cancelled");
});

it("T-1050: after the lease, an unreachable status check sends no cancel and keeps the claim", async () => {
  const t = await newTenant();
  const id = await submittedInvoice(t);
  await cancel(t, id, await makeProvider({ cancel: () => Promise.reject(new Error("crash")) }));
  await ageClaim(id);
  const provider = await makeProvider({ status: () => Promise.reject(new Error("down")) });
  const retried = await cancel(t, id, provider);
  expect((retried as { code: string }).code).toBe("EINVOICE_CANCEL_UNCERTAIN");
  expect(provider.cancelCalls).toBe(0);
  expect(await claimOf(id)).not.toBeNull();
  expect((await einvStatus(id)).s).toBe("submitted");
});

it("T-1050: a definite refusal clears the claim and leaves the invoice as it is", async () => {
  const t = await newTenant();
  const id = await submittedInvoice(t);
  const provider = await makeProvider({
    cancel: async () => ({ status: "failed", detail: "Not allowed" }),
    status: async () => "submitted",
  });
  const res = await cancel(t, id, provider);
  expect(res.ok).toBe(false);
  expect((res as { code: string; message: string }).code).toBe("EINVOICE_CANCEL_FAILED");
  expect((res as { message: string }).message).toBe("Not allowed");
  expect(await claimOf(id)).toBeNull();
  expect((await einvStatus(id)).s).toBe("submitted");
  // Free to try again at once.
  const again = await cancel(t, id, await makeProvider({}));
  expect(again.ok).toBe(true);
});

it("T-1050: a failed result that the provider status shows as cancelled is recorded as cancelled", async () => {
  const t = await newTenant();
  const id = await submittedInvoice(t);
  const provider = await makeProvider({
    cancel: async () => ({ status: "failed", detail: "socket hang up" }),
    status: async () => "cancelled",
  });
  const res = await cancel(t, id, provider);
  expect(res.ok).toBe(true);
  expect((await einvStatus(id)).s).toBe("cancelled");
});

it("T-1050: transaction 2 failing keeps the claim; the retry after the lease recovers without a second cancel", async () => {
  const t = await newTenant();
  const id = await submittedInvoice(t);
  const history = await import("../../server/services/einvoice/history");
  const { vi } = await import("vitest");
  const spy = vi.spyOn(history, "applyTracks").mockRejectedValueOnce(new Error("db went away"));
  const provider = await makeProvider({ status: async () => "cancelled" });
  try {
    await expect(cancel(t, id, provider)).rejects.toThrow("db went away");
  } finally {
    spy.mockRestore();
  }
  expect(provider.cancelCalls).toBe(1);
  expect((await einvStatus(id)).s).toBe("submitted");
  expect(await claimOf(id)).not.toBeNull();

  await ageClaim(id);
  const retried = await cancel(t, id, provider);
  expect(retried.ok).toBe(true);
  expect(provider.cancelCalls).toBe(1);
  expect((await einvStatus(id)).s).toBe("cancelled");
  expect(await claimOf(id)).toBeNull();
});

it("T-1050: a claim from an older operation cannot overwrite a newer one", async () => {
  const t = await newTenant();
  const id = await submittedInvoice(t);
  const gate = deferred();
  const slow = await makeProvider({
    cancel: () => gate.promise.then(() => ({ status: "cancelled" })),
  });
  const older = cancel(t, id, slow, "older operation");
  await until(() => slow.cancelCalls === 1);

  // The older claim lapses, a newer operation takes over and finishes.
  await ageClaim(id);
  const newer = await cancel(
    t,
    id,
    await makeProvider({ status: async () => "submitted" }),
    "newer operation"
  );
  expect(newer.ok).toBe(true);

  gate.resolve();
  const late = await older;
  expect(late.ok).toBe(false);
  expect((late as { code: string }).code).toBe("EINVOICE_CANCEL_IN_PROGRESS");
  const state = await einvStatus(id);
  expect(state.s).toBe("cancelled");
  expect(state.d).toBe("newer operation");
});

it("T-1050: another tenant gets a 404 and cannot touch the claim", async () => {
  const t = await newTenant();
  const other = await h.createSecondTenant();
  const id = await submittedInvoice(t);
  const res = await other.as.post(`/api/invoices/${id}/einvoice/cancel`, { reason: "nope" });
  expect(res.status, res.text).toBe(404);
  expect(await claimOf(id)).toBeNull();
  expect((await einvStatus(id)).s).toBe("submitted");
});

it("T-1050: the new cancel error codes have English and Arabic catalog messages", () => {
  const read = (lang: string) =>
    JSON.parse(
      fs.readFileSync(
        path.join(process.cwd(), "client", "src", "locales", lang, "serverErrors.json"),
        "utf8"
      )
    ) as Record<string, string>;
  const en = read("en");
  const ar = read("ar");
  for (const code of [
    "EINVOICE_CANCEL_IN_PROGRESS",
    "EINVOICE_CANCEL_UNCERTAIN",
    "EINVOICE_CANCEL_STATE_CHANGED",
  ]) {
    const key = `serverErrors.${code}`;
    expect(en[key], key).toBeTruthy();
    expect(ar[key], key).toBeTruthy();
    // Tanween goes before the alif, never after it.
    expect(ar[key]).not.toMatch(/اً/);
  }
});
