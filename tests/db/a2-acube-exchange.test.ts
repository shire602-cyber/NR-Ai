import { recordTestAppointment } from "./einvoice-appointment-fixture";
/**
 * A2: the A-Cube exchange between two independent legal entities, against an in-memory A-Cube
 * (no real provider, no credentials; the transport is a stubbed fetch built from the doc-derived
 * shapes in tests/db/einvoice-acube.test.ts).
 *
 * Covers: send, buyer-side receive, delivery kept apart from the tax outcome, a linked credit,
 * one draft and one posting per supplier bill, an invalid participant, a lost response, a repeated
 * callback, a duplicate inbound, a wrong-tenant event, a provider outage with dead-lettering,
 * credential rotation and the lifecycle gate on dispatch.
 */
import crypto from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";
import {
  companyCredentialVariable,
  sealCompanyCredentials,
} from "../../server/services/einvoice/providers/company-credentials";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();
const TRN = "100123456700003";
const TIN = "1001234567";

const PUBLIC_BASE = "https://app.muhasib.example";
const WEBHOOK = "/api/webhooks/einvoice/acube/sandbox";
const today = () => dubaiToday();

// Opted in to e-invoicing with a go-live date already reached, so FTA reporting applies.
const SELLER_COLUMNS = {
  einvoice_scope: "b2b",
  einvoice_go_live_date: "2026-01-01",
  trn_vat_number: TRN,
  legal_name: "Pearl Trading L.L.C.",
  address_street: "Office 1204, Al Saqr Tower",
  address_city: "Dubai",
  address_country: "AE",
  emirate: "dubai",
  trade_licence_no: "CN-1234567",
  trade_licence_authority: "Dubai Department of Economy and Tourism",
};

// ─── In-memory A-Cube (doc-derived shapes) ──────────────────────────────

type DocumentKind = "invoices" | "credit-notes";

interface FakeDocument {
  id: string;
  kind: DocumentKind;
  number: string;
  xml: string;
}

interface FakeIncoming extends FakeDocument {
  ownerTin?: string;
  leId?: string;
}

interface FakeDoc extends FakeDocument {
  status: string;
  updatedAt?: string;
  tdd: boolean;
}

function documentUuid(): string {
  const epochMs = Date.now().toString(16).padStart(12, "0");
  const [, , random, variant, tail] = crypto.randomUUID().split("-");
  return `${epochMs.slice(0, 8)}-${epochMs.slice(8)}-7${random.slice(1)}-${variant}-${tail}`;
}

function restDocument(d: FakeDocument, direction: "incoming" | "outgoing", status: string) {
  return {
    uuid: d.id,
    direction,
    status,
    ...(d.kind === "invoices"
      ? { invoiceNumber: d.number, documentTypeCode: 380 }
      : { creditNoteNumber: d.number, documentTypeCode: 381 }),
  };
}

const fake = {
  posts: 0,
  requests: 0,
  destination: null as {
    eventId: string;
    event: string;
    target: string;
    authType: string;
    authKey: string | null;
    authToken: string | null;
  } | null,
  outboundOwnerTin: null as string | null,
  beforeSourceRead: null as (() => Promise<void>) | null,
  tddReads: 0,
  submitDelayMs: 0,
  nextSubmit: [] as Array<"201" | "422" | "network" | "503">,
  docs: new Map<string, FakeDoc>(),
  legalEntityStatus: "Active",
  legalEntityTin: TIN,
  reservations: 0,
  beforeReserveReply: null as (() => Promise<void>) | null,
  leId: crypto.randomUUID() as string,
  incoming: [] as FakeIncoming[],
  sourceStatus: 200,
  outage: false,
  reset() {
    this.posts = 0;
    this.requests = 0;
    this.destination = null;
    this.outboundOwnerTin = null;
    this.beforeSourceRead = null;
    this.tddReads = 0;
    this.submitDelayMs = 0;
    this.nextSubmit = [];
    this.docs.clear();
    this.legalEntityStatus = "Active";
    this.legalEntityTin = TIN;
    this.reservations = 0;
    this.beforeReserveReply = null;
    this.leId = crypto.randomUUID();
    this.incoming = [];
    this.sourceStatus = 200;
    this.outage = false;
  },
};

const json = (status: number, body: unknown) =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

async function acube(url: URL, init: RequestInit): Promise<Response> {
  fake.requests++;
  const method = (init.method ?? "GET").toUpperCase();
  const p = url.pathname;
  if (url.host === "common.api.acubeapi.com" && p === "/login") {
    return json(200, { token: "e30.eyJleHAiOjQxMDI0NDQ4MDB9.c2ln" });
  }
  if (method === "GET" && p === "/event-destinations" && fake.destination) {
    return json(200, {
      member: [{ ...fake.destination, authToken: "****", delivery: "webhook" }],
      view: {},
    });
  }
  if (
    method === "PUT" &&
    fake.destination &&
    p === `/event-destinations/${fake.destination.eventId}`
  ) {
    const { authType, authKey, authToken } = JSON.parse(String(init.body));
    fake.destination = { ...fake.destination, authType, authKey, authToken };
    return json(200, { eventId: fake.destination.eventId });
  }
  if (method === "POST" && p === "/legal-entities") {
    fake.reservations++;
    const beforeReply = fake.beforeReserveReply;
    fake.beforeReserveReply = null;
    await beforeReply?.();
    return json(201, {
      uuid: fake.leId,
      tin: fake.legalEntityTin,
      status: "RESERVED",
      enabledCapabilities: [],
    });
  }
  if (method === "GET" && p === `/legal-entities/${fake.leId}`) {
    const active = fake.legalEntityStatus === "Active";
    return json(200, {
      uuid: fake.leId,
      tin: fake.legalEntityTin,
      status: fake.legalEntityStatus,
      nameEn: "Pearl Trading L.L.C.",
      nameAr: "بيرل للتجارة ش.ذ.م.م",
      vatTrn: `${fake.legalEntityTin}00003`,
      isEnabled: active,
      enabledCapabilities: active
        ? [{ key: "billing.invoice" }, { key: "billing.credit_note" }]
        : [],
      smpSyncAt: active ? "2026-11-16T08:04:52+00:00" : null,
      registrySyncAt: active ? "2026-11-16T08:04:55+00:00" : null,
    });
  }
  if (method === "POST" && (p === "/invoices" || p === "/credit-notes")) {
    const kind = p === "/invoices" ? "invoices" : "credit-notes";
    fake.posts++;
    const xml = String(init.body);
    const number = /<cbc:ID>([^<]+)<\/cbc:ID>/.exec(xml)?.[1] ?? "?";
    const mode = fake.nextSubmit.shift() ?? "201";
    if (fake.submitDelayMs) await new Promise((r) => setTimeout(r, fake.submitDelayMs));
    if (mode === "503") {
      return json(503, { detail: "provider outage" });
    }
    if (mode === "422") {
      return json(422, {
        status: 422,
        detail: "Buyer TRN must be 15 digits",
        violations: [
          {
            propertyPath: "AccountingCustomerParty/Party/PartyTaxScheme/CompanyID",
            message: "Buyer TRN must be 15 digits",
            code: "ibr-138-ae",
          },
        ],
      });
    }
    const id = documentUuid();
    const document = { id, kind, number, xml, status: "processed", tdd: false } satisfies FakeDoc;
    fake.docs.set(id, document);
    if (mode === "network") throw new TypeError("fetch failed: socket hang up");
    return json(201, restDocument(document, "outgoing", document.status));
  }
  const list = /^\/(invoices|credit-notes)$/.exec(p);
  if (method === "GET" && list) {
    const kind = list[1];
    if (url.searchParams.get("direction") === "incoming") {
      return json(
        200,
        fake.incoming
          .filter((d) => d.kind === kind)
          .map((d) => ({
            ...restDocument(d, "incoming", "received"),
            legalEntityUuid: d.leId ?? fake.leId,
            ownerFiscalId: d.ownerTin ?? TIN,
          }))
      );
    }
    return json(
      200,
      [...fake.docs.values()]
        .filter((d) => d.kind === kind)
        .map((d) => restDocument(d, "outgoing", d.status))
    );
  }

  const m = /^\/(invoices|credit-notes)\/([^/]+)(\/tdd|\/source)?$/.exec(p);
  if (method === "GET" && m) {
    const [, kind, id, resource] = m;
    const incoming = fake.incoming.find((d) => d.id === id && d.kind === kind);
    if (incoming) {
      if (resource === "/source") {
        if (fake.sourceStatus !== 200)
          return json(fake.sourceStatus, { detail: "provider outage" });
        return new Response(incoming.xml, { status: 200 });
      }
      return json(200, {
        ...restDocument(incoming, "incoming", "received"),
        legalEntityUuid: incoming.leId ?? fake.leId,
        ownerFiscalId: incoming.ownerTin ?? TIN,
      });
    }
    const document = fake.docs.get(id);
    if (!document || document.kind !== kind) return json(404, { detail: "Not found" });
    if (resource === "/source") {
      const before = fake.beforeSourceRead;
      fake.beforeSourceRead = null;
      await before?.();
      return new Response(document.xml, { status: 200 });
    }
    if (resource === "/tdd") {
      fake.tddReads++;
      return document.tdd
        ? new Response("<TaxDataDocument/>", { status: 200 })
        : new Response(null, { status: 204 });
    }
    return json(200, {
      ...restDocument(document, "outgoing", document.status),
      ...(document.updatedAt ? { updatedAt: document.updatedAt } : {}),
      ...(fake.outboundOwnerTin ? { ownerFiscalId: fake.outboundOwnerTin } : {}),
    });
  }
  return json(500, { detail: `fake A-Cube: no route ${method} ${p}` });
}

const realFetch = globalThis.fetch;
beforeAll(() => {
  vi.stubGlobal("fetch", (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.host.endsWith("acubeapi.com")) return acube(url, init);
    return realFetch(input as string, init);
  }) as typeof fetch);
});

// ─── Env ────────────────────────────────────────────────────────────────

const keys = crypto.generateKeyPairSync("ed25519");
const ENV_KEYS = [
  "EINVOICE_PROVIDER",
  "ACUBE_ENV",
  "ACUBE_SIGNATURE_PUBLIC_KEY",
  "ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS",
  "ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS_UNTIL",
  "ACUBE_WEBHOOK_BASE_URL",
  "ACUBE_WEBHOOK_INLINE",
  "ACUBE_WEBHOOK_TOKEN_HEADER",
  "ACUBE_WEBHOOK_EVENTS",
  "EINVOICE_ASP_BASE_URL",
  "EINVOICE_ASP_API_KEY",
];
const saved: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) saved[k] = process.env[k];

const credentialVariables: string[] = [];

interface AcubeOptions {
  webhookToken?: string;
  previous?: { token: string; until: string };
}

async function useAcube(t: Tenant, opts: string | AcubeOptions = {}) {
  const o: AcubeOptions = typeof opts === "string" ? { webhookToken: opts } : opts;
  await recordTestAppointment(t, "acube").catch(() => undefined);
  const context = { companyId: t.company.id, provider: "acube", environment: "sandbox" } as const;
  const variable = companyCredentialVariable(context);
  credentialVariables.push(variable);
  process.env[variable] = sealCompanyCredentials(context, {
    email: "sandbox@example.test",
    password: crypto.randomUUID(),
    webhookToken: o.webhookToken,
    ...(o.previous
      ? { previousWebhookToken: o.previous.token, previousWebhookTokenUntil: o.previous.until }
      : {}),
  });
  process.env.ACUBE_SIGNATURE_PUBLIC_KEY = keys.publicKey
    .export({ type: "spki", format: "pem" })
    .toString();
  process.env.ACUBE_WEBHOOK_BASE_URL = PUBLIC_BASE;
  process.env.ACUBE_WEBHOOK_INLINE = "false";
  const { resetAcubeTokenCache } = await import("../../server/services/einvoice/providers/acube");
  resetAcubeTokenCache();
}

beforeEach(() => fake.reset());
afterEach(() => {
  for (const variable of credentialVariables.splice(0)) delete process.env[variable];
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

// ─── Helpers ────────────────────────────────────────────────────────────

let signAcubeRequest: typeof import("../../server/services/einvoice/acube-signature").signAcubeRequest;
let runProviderEvents: typeof import("../../server/services/einvoice/provider-events").runProviderEvents;
let runEInvoiceRetries: typeof import("../../server/services/einvoice/workflow").runEInvoiceRetries;
beforeAll(async () => {
  ({ signAcubeRequest } = await import("../../server/services/einvoice/acube-signature"));
  ({ runProviderEvents } = await import("../../server/services/einvoice/provider-events"));
  ({ runEInvoiceRetries } = await import("../../server/services/einvoice/workflow"));
});

function webhook(
  tenant: Tenant,
  payload: Record<string, unknown>,
  opts: {
    created?: number;
    key?: crypto.KeyObject;
    token?: string;
    tokenHeader?: string;
    body?: string;
  } = {}
) {
  const body = JSON.stringify(payload);
  const path = `${WEBHOOK}/${tenant.company.id}`;
  const headers = signAcubeRequest({
    privateKey: opts.key ?? keys.privateKey,
    method: "POST",
    targetUri: `${PUBLIC_BASE}${path}`,
    body,
    created: opts.created,
  });
  return h.anon.post(path, undefined, {
    raw: Buffer.from(opts.body ?? body, "utf8"),
    headers: {
      "Content-Type": "application/json",
      ...headers,
      ...(opts.token ? { [opts.tokenHeader ?? "X-Acube-Token"]: opts.token } : {}),
    },
  });
}

const linkEvent = (action = "LINK", status = "Active") => ({
  eventId: crypto.randomUUID(),
  eventType: "legal_entity.synchronized",
  legalEntityId: fake.leId,
  tin: TIN,
  name: "Pearl Trading L.L.C.",
  status,
  action,
  timestamp: new Date().toISOString(),
});

async function issuedInvoice(
  t: Tenant,
  customerTrn = "100765432100003",
  invoiceFields: Record<string, unknown> = {}
) {
  const c = await t.as.post(`/api/companies/${t.company.id}/customer-contacts`, {
    name: "Acme Gulf FZ-LLC",
    trnNumber: customerTrn,
    address: "Building 7, Dubai Internet City",
    city: "Dubai",
    emirate: "dubai",
    country: "AE",
  });
  expect(c.status, c.text).toBeLessThan(300);
  const inv = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    customerName: "Acme Gulf FZ-LLC",
    customerTrn,
    contactId: c.body.id,
    date: today(),
    paymentTerms: "net30",
    lines: [{ description: "Consulting", quantity: 2, unitPrice: 500, vatRate: 5 }],
    ...invoiceFields,
  });
  expect(inv.status, inv.text).toBe(200);
  const sent = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
  expect(sent.status, sent.text).toBe(200);
  return inv.body as { id: string; number: string };
}

async function linkedTenant() {
  const t = await h.createTenant({
    companyColumns: { ...SELLER_COLUMNS, einvoice_partner: "acube" },
  });
  await useAcube(t);
  const r = await t.as.post(`/api/companies/${t.company.id}/einvoicing/acube/reserve`, {
    approver: "me",
  });
  expect(r.status, r.text).toBe(200);
  const w = await webhook(t, linkEvent());
  expect(w.status, w.text).toBe(200);
  await runProviderEvents();
  return t;
}

const statusOf = async (t: Tenant, id: string) =>
  (await t.as.get(`/api/invoices/${id}/einvoice/status`)).body;

// ─── Tests ──────────────────────────────────────────────────────────────

// ─── A2 helpers ─────────────────────────────────────────────────────────

const B_TRN = "100765432100003";
const B_TIN = "1007654321";

/** The buyer: a second, independent legal entity with its own TIN and A-Cube registration. */
async function buyerTenant() {
  const t = await h.createTenant({
    companyColumns: {
      ...SELLER_COLUMNS,
      trn_vat_number: B_TRN,
      legal_name: "Acme Gulf FZ-LLC",
      einvoice_partner: "acube",
    },
  });
  await useAcube(t);
  const leB = crypto.randomUUID();
  const { upsertLegalEntity } = await import("../../server/services/einvoice/legal-entities");
  await upsertLegalEntity(t.company.id, "acube", "sandbox", B_TIN, {
    status: "active",
    legalEntityId: leB,
  });
  return { t, leB };
}

const exchangeRows = (companyId: string, direction?: string) =>
  h.sql<Record<string, any>>(
    `SELECT * FROM einvoice_exchange_documents WHERE company_id = $1
      ${direction ? "AND direction = '" + direction + "'" : ""} ORDER BY document_version, created_at`,
    [companyId]
  );

/** Send an invoice from A to B and return the remote (A-Cube) document id. */
async function sendInvoice(a: Tenant) {
  const inv = await issuedInvoice(a, B_TRN);
  expect((await a.as.post(`/api/invoices/${inv.id}/einvoice/submit`, {})).status).toBe(202);
  await runEInvoiceRetries();
  const s = await statusOf(a, inv.id);
  return { inv, remoteId: s.transmission.providerDocumentId as string };
}

/** Feed the document A-Cube holds for A into B's inbox, as A-Cube does after delivery. */
async function deliverToBuyer(
  b: { t: Tenant; leB: string },
  remoteId: string,
  kind: DocumentKind = "invoices"
) {
  const remote = fake.docs.get(remoteId)!;
  const id = documentUuid();
  fake.incoming.push({
    id,
    kind,
    number: remote.number,
    xml: remote.xml,
    ownerTin: B_TIN,
    leId: b.leB,
  });
  const payload =
    kind === "invoices"
      ? { eventType: "invoice.inbound", invoiceUuid: id }
      : { eventType: "credit_note.inbound", creditNoteUuid: id };
  const res = await webhook(b.t, { eventId: crypto.randomUUID(), ...payload });
  expect(res.status, res.text).toBe(200);
  await runProviderEvents({ companyId: b.t.company.id });
  return id;
}

// ─── Tests ──────────────────────────────────────────────────────────────

describe("A2: invoice exchange between two independent legal entities", () => {
  it("sends, is received at the buyer, and keeps delivery apart from the unknown tax outcome", async () => {
    const a = await linkedTenant();
    const b = await buyerTenant();
    const { inv, remoteId } = await sendInvoice(a);

    const [sent] = await exchangeRows(a.company.id, "outbound");
    const [stored] = await h.sql("SELECT einvoice_hash, einvoice_xml FROM invoices WHERE id = $1", [
      inv.id,
    ]);
    expect(sent).toMatchObject({
      provider: "acube",
      environment: "sandbox",
      invoice_id: inv.id,
      document_number: inv.number,
      document_version: 1,
      provider_document_id: remoteId,
      provider_legal_entity_id: fake.leId,
      supplier_participant_id: `0235:${TIN}`,
      recipient_participant_id: `0235:${B_TIN}`,
      source_sha256: stored.einvoice_hash,
      validation_state: "passed",
      dispatch_state: "handed_over",
      buyer_delivery_state: "pending",
      reporting_state: "pending",
    });
    expect(sent.dispatch_at).toBeTruthy();
    expect(sent.buyer_delivery_at).toBeNull();
    // The immutable archive entry holds the exact bytes the hash was taken from.
    const [archive] = await h.sql("SELECT xml, sha256 FROM einvoice_archive WHERE id = $1", [
      sent.source_archive_id,
    ]);
    expect(archive.sha256).toBe(sent.source_sha256);
    expect(archive.xml).toBe(stored.einvoice_xml);

    // The provider reports receipt: delivery moves, the tax outcome does not.
    fake.docs.get(remoteId)!.status = "delivered";
    const received = {
      documentId: remoteId,
      documentNumber: inv.number,
      documentType: "invoice",
      status: "delivered",
    };
    expect((await webhook(a, received)).status).toBe(200);
    expect((await webhook(a, received)).body.duplicate).toBe(true);
    await runProviderEvents();
    const [delivered] = await exchangeRows(a.company.id, "outbound");
    expect(delivered).toMatchObject({
      buyer_delivery_state: "received",
      buyer_delivery_raw: "delivered",
      reporting_state: "pending",
    });
    expect(delivered.buyer_delivery_at).toBeTruthy();
    expect(delivered.reporting_at).toBeNull();
    const list = await a.as.get(`/api/companies/${a.company.id}/einvoicing/exchange`);
    expect(list.status, list.text).toBe(200);
    expect(list.body.documents[0]).toMatchObject({
      taxOutcomeUnconfirmed: true,
      tracks: {
        buyer_delivery: { state: "received" },
        reporting: { state: "pending" },
      },
    });

    // Buyer side: the same document arrives at the second legal entity as a draft bill.
    await deliverToBuyer(b, remoteId);
    const bills = await h.sql(
      "SELECT status, origin, bill_number FROM vendor_bills WHERE company_id = $1",
      [b.t.company.id]
    );
    expect(bills).toEqual([{ status: "draft", origin: "einvoice", bill_number: inv.number }]);
    const [inbound] = await exchangeRows(b.t.company.id, "inbound");
    expect(inbound).toMatchObject({
      direction: "inbound",
      source_sha256: sent.source_sha256,
      supplier_participant_id: `0235:${TIN}`,
      recipient_participant_id: `0235:${B_TIN}`,
      provider_legal_entity_id: b.leB,
      buyer_delivery_state: "received",
    });
    expect(inbound.source_archive_id).toBeTruthy();
    // Nothing of A's reached B's tenant, and nothing of B's reached A's.
    expect(await exchangeRows(a.company.id, "inbound")).toEqual([]);
  });

  it("keeps the exchange evidence immutable in the database", async () => {
    const a = await linkedTenant();
    const { remoteId } = await sendInvoice(a);
    const [row] = await exchangeRows(a.company.id, "outbound");
    await expect(
      h.sql("UPDATE einvoice_exchange_documents SET source_sha256 = 'x' WHERE id = $1", [row.id])
    ).rejects.toThrow(/immutable/);
    await expect(
      h.sql("UPDATE einvoice_exchange_documents SET provider_document_id = 'other' WHERE id = $1", [
        row.id,
      ])
    ).rejects.toThrow(/set once/);
    await expect(
      h.sql("UPDATE einvoice_exchange_documents SET document_number = 'x' WHERE id = $1", [row.id])
    ).rejects.toThrow(/immutable/);
    await expect(
      h.sql("UPDATE einvoice_exchange_observations SET state = 'x' WHERE company_id = $1", [
        a.company.id,
      ])
    ).rejects.toThrow(/append-only/);
    await expect(
      h.sql("DELETE FROM einvoice_exchange_observations WHERE company_id = $1", [a.company.id])
    ).rejects.toThrow(/append-only/);
    // The tracks themselves stay writable evidence.
    await h.sql("UPDATE einvoice_exchange_documents SET updated_at = now() WHERE id = $1", [
      row.id,
    ]);
    expect(row.provider_document_id).toBe(remoteId);
  });

  it("sends a linked credit and the buyer receives it as a reviewable credit", async () => {
    const a = await linkedTenant();
    const b = await buyerTenant();
    const { inv, remoteId } = await sendInvoice(a);
    await deliverToBuyer(b, remoteId);

    const note = await a.as.post(`/api/companies/${a.company.id}/invoices/${inv.id}/credit-note`, {
      reason: "Service credit",
      lines: [{ description: "Consulting", quantity: 1, unitPrice: 200, vatRate: 5 }],
    });
    expect(note.status, note.text).toBe(201);
    expect((await a.as.post(`/api/invoices/${note.body.id}/einvoice/submit`, {})).status).toBe(202);
    await runEInvoiceRetries();
    const creditRemote = (await statusOf(a, note.body.id)).transmission
      .providerDocumentId as string;
    expect(fake.docs.get(creditRemote)!.kind).toBe("credit-notes");
    expect(fake.posts).toBe(2);

    const credit = (await exchangeRows(a.company.id, "outbound")).find(
      (r) => r.invoice_id === note.body.id
    )!;
    expect(credit).toMatchObject({
      referenced_document_number: inv.number,
      dispatch_state: "handed_over",
      provider_document_id: creditRemote,
    });

    await deliverToBuyer(b, creditRemote, "credit-notes");
    const inbound = await b.t.as.get(`/api/companies/${b.t.company.id}/einvoicing/inbound`);
    expect(inbound.body.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ status: "received", billId: null })])
    );
    const received = (await exchangeRows(b.t.company.id, "inbound")).find(
      (r) => r.referenced_document_number === inv.number
    );
    expect(received).toMatchObject({ document_type: "381", buyer_delivery_state: "received" });
    // Only the original invoice became a draft bill; the credit waits for a person.
    expect(
      await h.sql("SELECT bill_number FROM vendor_bills WHERE company_id = $1", [b.t.company.id])
    ).toEqual([{ bill_number: inv.number }]);
  });

  it("a received supplier bill is one draft that posts nothing until it is approved", async () => {
    const a = await linkedTenant();
    const b = await buyerTenant();
    const { remoteId } = await sendInvoice(a);
    await deliverToBuyer(b, remoteId);
    await deliverToBuyer(b, remoteId);
    const bills = await h.sql<{ id: string; status: string }>(
      "SELECT id, status FROM vendor_bills WHERE company_id = $1",
      [b.t.company.id]
    );
    expect(bills).toHaveLength(1);
    expect(bills[0].status).toBe("draft");
    const posted = () =>
      h.sql("SELECT id FROM journal_entries WHERE company_id = $1 AND source_id = $2", [
        b.t.company.id,
        bills[0].id,
      ]);
    expect(await posted()).toEqual([]);
    // The existing approval path starts here: the draft goes to pending approval, still unposted.
    const submitted = await b.t.as.post(`/api/bills/${bills[0].id}/submit`, {});
    expect(submitted.status, submitted.text).toBe(200);
    expect(await posted()).toEqual([]);
  });

  // PGlite has one pooled connection and fails bill approval, so the posting itself is asserted
  // only against a real Postgres (HARNESS_MODE=postgres).
  it.skipIf(process.env.HARNESS_MODE !== "postgres")(
    "posts exactly once, after approval, for a received supplier bill",
    async () => {
      const a = await linkedTenant();
      const b = await buyerTenant();
      const { remoteId } = await sendInvoice(a);
      await deliverToBuyer(b, remoteId);
      const [bill] = await h.sql<{ id: string }>(
        "SELECT id FROM vendor_bills WHERE company_id = $1",
        [b.t.company.id]
      );
      // A draft posts nothing.
      expect(
        await h.sql("SELECT id FROM journal_entries WHERE company_id = $1 AND source_id = $2", [
          b.t.company.id,
          bill.id,
        ])
      ).toEqual([]);
      // The existing approval path: a draft is submitted for approval, then approved.
      const submitted = await b.t.as.post(`/api/bills/${bill.id}/submit`, {});
      expect(submitted.status, submitted.text).toBe(200);
      const ap = await b.t.as.post(`/api/bills/${bill.id}/approve`, {});
      expect(ap.status, ap.text).toBe(200);
      const entries = await h.sql(
        "SELECT id FROM journal_entries WHERE company_id = $1 AND source_id = $2",
        [b.t.company.id, bill.id]
      );
      expect(entries).toHaveLength(1);
      // A repeat of the same delivery changes nothing.
      await deliverToBuyer(b, remoteId);
      expect(
        await h.sql("SELECT id FROM vendor_bills WHERE company_id = $1", [b.t.company.id])
      ).toHaveLength(1);
      expect(
        await h.sql("SELECT id FROM journal_entries WHERE company_id = $1 AND source_id = $2", [
          b.t.company.id,
          bill.id,
        ])
      ).toHaveLength(1);
    }
  );
});

describe("A2: receiving", () => {
  it("rejects an invalid sender participant without storing anything", async () => {
    const a = await linkedTenant();
    const b = await buyerTenant();
    const { remoteId } = await sendInvoice(a);
    const remote = fake.docs.get(remoteId)!;
    // A malformed scheme carrying a different 10 digit tax id: clearly another party.
    const broken = remote.xml.replace(
      `schemeID="0235">${TIN}</cbc:EndpointID>`,
      `schemeID="ABC">1999999999</cbc:EndpointID>`
    );
    expect(broken).not.toBe(remote.xml);
    remote.xml = broken;
    await deliverToBuyer(b, remoteId);
    expect(
      await h.sql("SELECT id FROM vendor_bills WHERE company_id = $1", [b.t.company.id])
    ).toEqual([]);
    expect(
      await h.sql("SELECT id FROM einvoice_inbound_documents WHERE company_id = $1", [
        b.t.company.id,
      ])
    ).toEqual([]);
    expect(await exchangeRows(b.t.company.id, "inbound")).toEqual([]);
    const [event] = await h.sql(
      "SELECT status, last_error FROM einvoice_provider_events WHERE company_id = $1 AND event_type = 'document.received'",
      [b.t.company.id]
    );
    expect(event).toEqual({
      status: "ignored",
      last_error: "inbound document has an invalid participant id",
    });
  });

  it("creates one draft when the same document arrives twice under different provider ids", async () => {
    const a = await linkedTenant();
    const b = await buyerTenant();
    const { remoteId } = await sendInvoice(a);
    await deliverToBuyer(b, remoteId);
    await deliverToBuyer(b, remoteId); // a second provider uuid for the same document
    expect(
      await h.sql("SELECT id FROM vendor_bills WHERE company_id = $1", [b.t.company.id])
    ).toHaveLength(1);
    expect(
      await h.sql("SELECT id FROM einvoice_inbound_documents WHERE company_id = $1", [
        b.t.company.id,
      ])
    ).toHaveLength(1);
    expect(await exchangeRows(b.t.company.id, "inbound")).toHaveLength(1);
  });

  it("refuses and audits an event that names another taxpayer, writing nothing across tenants", async () => {
    const a = await linkedTenant();
    const b = await buyerTenant();
    const { remoteId } = await sendInvoice(a);
    const remote = fake.docs.get(remoteId)!;
    const id = documentUuid();
    fake.incoming.push({ id, kind: "invoices", number: remote.number, xml: remote.xml });
    // A's document id, addressed to B's callback URL, claiming A as the owner.
    const res = await webhook(b.t, {
      eventId: crypto.randomUUID(),
      eventType: "invoice.inbound",
      invoiceUuid: id,
      ownerFiscalId: TIN,
    });
    expect(res.status, res.text).toBe(200);
    expect(res.body).toEqual({ received: true, ignored: true });
    await runProviderEvents();
    expect(
      await h.sql(
        "SELECT id FROM einvoice_provider_events WHERE company_id = $1 AND event_type = 'document.received'",
        [b.t.company.id]
      )
    ).toEqual([]);
    expect(
      await h.sql("SELECT id FROM vendor_bills WHERE company_id = $1", [b.t.company.id])
    ).toEqual([]);
    expect(await exchangeRows(b.t.company.id, "inbound")).toEqual([]);
    expect(await exchangeRows(a.company.id, "inbound")).toEqual([]);
    const audit = await h.sql(
      "SELECT company_id FROM audit_logs WHERE action = 'einvoice.callback_wrong_tenant'"
    );
    expect(audit).toEqual([{ company_id: b.t.company.id }]);
  });

  it("retries a provider outage with backoff, dead-letters it, and recovers on requeue", async () => {
    const a = await linkedTenant();
    const b = await buyerTenant();
    const { remoteId } = await sendInvoice(a);
    const remote = fake.docs.get(remoteId)!;
    const id = documentUuid();
    fake.incoming.push({
      id,
      kind: "invoices",
      number: remote.number,
      xml: remote.xml,
      ownerTin: B_TIN,
      leId: b.leB,
    });
    fake.sourceStatus = 503;
    const { MAX_SCOPED_ATTEMPTS, DEAD_LETTER } =
      await import("../../server/services/einvoice/provider-events");
    expect(
      (
        await webhook(b.t, {
          eventId: crypto.randomUUID(),
          eventType: "invoice.inbound",
          invoiceUuid: id,
        })
      ).status
    ).toBe(200);
    const due = () =>
      h.sql(
        "UPDATE einvoice_provider_events SET next_attempt_at = now() - interval '1 second' WHERE company_id = $1 AND status = 'pending'",
        [b.t.company.id]
      );
    const read = async () =>
      (
        await h.sql(
          "SELECT status, attempts, last_error, next_attempt_at FROM einvoice_provider_events WHERE company_id = $1 AND event_type = 'document.received'",
          [b.t.company.id]
        )
      )[0];
    for (let n = 1; n < MAX_SCOPED_ATTEMPTS; n++) {
      await due();
      await runProviderEvents({ companyId: b.t.company.id });
      const row = await read();
      expect(row.status).toBe("pending");
      expect(row.attempts).toBe(n);
      // Backoff: the next attempt is in the future, never immediate.
      expect(new Date(row.next_attempt_at).getTime()).toBeGreaterThan(Date.now());
    }
    await due();
    await runProviderEvents({ companyId: b.t.company.id });
    expect(await read()).toMatchObject({
      status: "dead",
      attempts: MAX_SCOPED_ATTEMPTS,
      last_error: DEAD_LETTER,
    });
    expect(
      await h.sql("SELECT id FROM vendor_bills WHERE company_id = $1", [b.t.company.id])
    ).toEqual([]);
    // A dead event is never picked up again by itself.
    expect(await runProviderEvents({ companyId: b.t.company.id })).toMatchObject({ claimed: 0 });

    const dead = await b.t.as.get(
      `/api/companies/${b.t.company.id}/einvoicing/exchange/events/dead`
    );
    expect(dead.body.events).toHaveLength(1);
    // The other tenant cannot see or requeue it.
    const foreign = await a.as.post(
      `/api/companies/${a.company.id}/einvoicing/exchange/events/${dead.body.events[0].id}/requeue`,
      {}
    );
    expect(foreign.status).toBe(404);
    fake.sourceStatus = 200;
    const requeue = await b.t.as.post(
      `/api/companies/${b.t.company.id}/einvoicing/exchange/events/${dead.body.events[0].id}/requeue`,
      {}
    );
    expect(requeue.status, requeue.text).toBe(200);
    await runProviderEvents({ companyId: b.t.company.id });
    expect(
      await h.sql("SELECT id FROM vendor_bills WHERE company_id = $1", [b.t.company.id])
    ).toHaveLength(1);
  });
});

describe("A2: ambiguous dispatch", () => {
  it("marks a lost response unknown and resolves it by lookup: exactly one remote document", async () => {
    const a = await linkedTenant();
    const inv = await issuedInvoice(a, B_TRN);
    fake.nextSubmit = ["network"]; // A-Cube created the document; the response was lost
    expect((await a.as.post(`/api/invoices/${inv.id}/einvoice/submit`, {})).status).toBe(202);
    await runEInvoiceRetries();
    expect(fake.posts).toBe(1);
    expect(fake.docs.size).toBe(1);
    const [unknown] = await exchangeRows(a.company.id, "outbound");
    expect(unknown).toMatchObject({ dispatch_state: "unknown", provider_document_id: null });

    const retry = await runEInvoiceRetries(new Date(Date.now() + 2 * 60_000));
    expect(retry).toEqual({ attempted: 1, submitted: 1 });
    expect(fake.posts).toBe(1); // found by a read-only lookup, never re-posted
    expect(fake.docs.size).toBe(1);
    const [resolved] = await exchangeRows(a.company.id, "outbound");
    expect(resolved).toMatchObject({
      dispatch_state: "handed_over",
      provider_document_id: [...fake.docs.keys()][0],
    });
    const log = await h.sql(
      "SELECT state, meaning FROM einvoice_exchange_observations WHERE exchange_document_id = $1 AND track = 'dispatch' ORDER BY recorded_at, id",
      [resolved.id]
    );
    expect(log.map((r) => r.state)).toEqual(expect.arrayContaining(["unknown", "handed_over"]));
  });

  it("a provider outage is never re-posted blind: dispatch stays unknown, one POST in all", async () => {
    const a = await linkedTenant();
    const inv = await issuedInvoice(a, B_TRN);
    fake.nextSubmit = ["503"];
    expect((await a.as.post(`/api/invoices/${inv.id}/einvoice/submit`, {})).status).toBe(202);
    await runEInvoiceRetries();
    expect(fake.docs.size).toBe(0);
    // Later attempts only look the document up (read-only); none exists, none is created.
    for (let minutes = 2; minutes <= 40; minutes += 6) {
      await runEInvoiceRetries(new Date(Date.now() + minutes * 60_000));
    }
    expect(fake.posts).toBe(1);
    expect(fake.docs.size).toBe(0);
    const [row] = await exchangeRows(a.company.id, "outbound");
    expect(row).toMatchObject({ dispatch_state: "unknown", provider_document_id: null });
    expect(row.buyer_delivery_state).toBe("pending");
  });
});

describe("A2: unmapped provider status words", () => {
  it("stores an unconfirmed word raw, shows it unmapped, and never hides a mapped state", async () => {
    const a = await linkedTenant();
    const { inv, remoteId } = await sendInvoice(a);
    const remote = fake.docs.get(remoteId)!;
    remote.status = "delivered";
    await a.as.post(`/api/invoices/${inv.id}/einvoice/refresh-status`, {});
    remote.status = "sending_failed"; // in adapter code only, no partner definition
    await a.as.post(`/api/invoices/${inv.id}/einvoice/refresh-status`, {});
    const [row] = await exchangeRows(a.company.id, "outbound");
    expect(row.buyer_delivery_state).toBe("received");
    const log = await h.sql(
      "SELECT raw_status, state, meaning, applied FROM einvoice_exchange_observations WHERE exchange_document_id = $1 AND track = 'buyer_delivery' ORDER BY recorded_at, id",
      [row.id]
    );
    expect(log).toEqual(
      expect.arrayContaining([
        {
          raw_status: "delivered",
          state: "received",
          meaning: "partner_documented",
          applied: true,
        },
        { raw_status: "sending_failed", state: "unmapped", meaning: "unconfirmed", applied: false },
      ])
    );
    // A buyer decision is never overwritten by a late receipt notification.
    remote.status = "accepted";
    await a.as.post(`/api/invoices/${inv.id}/einvoice/refresh-status`, {});
    remote.status = "delivered";
    await a.as.post(`/api/invoices/${inv.id}/einvoice/refresh-status`, {});
    expect((await exchangeRows(a.company.id, "outbound"))[0].buyer_delivery_state).toBe("accepted");
  });
});

describe("A2: entity lifecycle gates dispatch", () => {
  it("walks the states with evidence, keeps an append-only history and refuses invalid steps", async () => {
    const a = await linkedTenant();
    const path = `/api/companies/${a.company.id}/einvoicing/lifecycle`;
    const step = (to: string, reason = "approved by the operator") =>
      a.as.post(`${path}/transition`, { to, reason });
    expect((await a.as.get(path)).body).toMatchObject({
      state: null,
      allowed: ["onboarding_requested"],
    });
    expect((await step("identity_checked")).status).toBe(409); // cannot skip a step
    expect((await step("onboarding_requested")).status, "request").toBe(200);
    expect((await step("identity_checked")).status).toBe(200);
    expect((await step("partner_linked")).status).toBe(200); // the entity is active
    // No sandbox document has been handed over yet: the step needs evidence.
    const early = await step("sandbox_verified");
    expect(early.status).toBe(409);
    expect(early.body.code).toBe("EINVOICE_LIFECYCLE_EVIDENCE_MISSING");
    await sendInvoice(a);
    expect((await step("sandbox_verified")).status).toBe(200);
    const noAppointment = await h.sql(
      "UPDATE einvoice_asp_appointments SET revoked_at = now() WHERE company_id = $1 RETURNING id",
      [a.company.id]
    );
    expect((await step("production_enabled")).status).toBe(409);
    await h.sql("UPDATE einvoice_asp_appointments SET revoked_at = NULL WHERE company_id = $1", [
      a.company.id,
    ]);
    expect(noAppointment).toHaveLength(1);
    expect((await step("production_enabled")).status).toBe(200);
    expect((await step("suspended", "payment dispute")).status).toBe(200);
    expect((await a.as.get(path)).body).toMatchObject({
      state: "suspended",
      allowed: ["production_enabled"], // resumes only to where it was
    });
    const history = (await a.as.get(path)).body.history.map((e: any) => e.toState);
    expect(history).toEqual([
      "onboarding_requested",
      "identity_checked",
      "partner_linked",
      "sandbox_verified",
      "production_enabled",
      "suspended",
    ]);
    await expect(
      h.sql("UPDATE einvoice_lifecycle_events SET reason = 'x' WHERE company_id = $1", [
        a.company.id,
      ])
    ).rejects.toThrow(/append-only/);
    await expect(
      h.sql("DELETE FROM einvoice_lifecycle_events WHERE company_id = $1", [a.company.id])
    ).rejects.toThrow(/append-only/);
    // Every step was audited.
    expect(
      await h.sql(
        "SELECT id FROM audit_logs WHERE company_id = $1 AND action = 'einvoice.lifecycle_transition'",
        [a.company.id]
      )
    ).toHaveLength(6);
    // A viewer cannot change the lifecycle.
    await h.sql("UPDATE company_users SET role = 'viewer' WHERE company_id = $1 AND user_id = $2", [
      a.company.id,
      a.user.id,
    ]);
    expect((await step("production_enabled")).status).toBe(403);
  });

  it("refuses to dispatch while suspended and sends nothing", async () => {
    const a = await linkedTenant();
    const inv = await issuedInvoice(a, B_TRN);
    const { transitionLifecycle } =
      await import("../../server/services/einvoice/exchange/lifecycle");
    await transitionLifecycle({
      companyId: a.company.id,
      provider: "acube",
      environment: "sandbox",
      to: "onboarding_requested",
      reason: "test",
    });
    await transitionLifecycle({
      companyId: a.company.id,
      provider: "acube",
      environment: "sandbox",
      to: "suspended",
      reason: "test suspension",
    });
    const r = await a.as.post(`/api/invoices/${inv.id}/einvoice/submit`, {});
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("EINVOICE_LIFECYCLE_SUSPENDED");
    await runEInvoiceRetries();
    expect(fake.posts).toBe(0);
  });

  it("with enforcement on, refuses production dispatch before production_enabled", async () => {
    const { assertLifecycleAllowsDispatch, transitionLifecycle } =
      await import("../../server/services/einvoice/exchange/lifecycle");
    const { db } = await import("../../server/db");
    const a = await linkedTenant();
    await expect(
      assertLifecycleAllowsDispatch(a.company.id, "acube", "production", db, {
        EINVOICE_LIFECYCLE_ENFORCE: "true",
      } as unknown as NodeJS.ProcessEnv)
    ).rejects.toMatchObject({
      code: "EINVOICE_LIFECYCLE_NOT_PRODUCTION_ENABLED",
    });
    // The sandbox does not need the lifecycle.
    await assertLifecycleAllowsDispatch(a.company.id, "acube", "sandbox");
    for (const to of ["onboarding_requested", "identity_checked", "partner_linked"] as const) {
      await transitionLifecycle({
        companyId: a.company.id,
        provider: "acube",
        environment: "sandbox",
        to,
        reason: "test",
      });
    }
    await expect(
      assertLifecycleAllowsDispatch(a.company.id, "acube", "production", db, {
        EINVOICE_LIFECYCLE_ENFORCE: "true",
      } as unknown as NodeJS.ProcessEnv)
    ).rejects.toMatchObject({
      code: "EINVOICE_LIFECYCLE_NOT_PRODUCTION_ENABLED",
    });
  });
});

describe("A2: credential rotation", () => {
  it("accepts the retired webhook token only until its grace window ends", async () => {
    const a = await h.createTenant({
      companyColumns: { ...SELLER_COLUMNS, einvoice_partner: "acube" },
    });
    const until = (ms: number) => new Date(Date.now() + ms).toISOString();
    await useAcube(a, {
      webhookToken: "new-token",
      previous: { token: "old-token", until: until(60_000) },
    });
    const payload = {
      eventId: crypto.randomUUID(),
      eventType: "invoice.inbound",
      invoiceUuid: documentUuid(),
    };
    const ok = async (token: string) =>
      (await webhook(a, { ...payload, eventId: crypto.randomUUID() }, { token })).status;
    expect(await ok("new-token")).not.toBe(401);
    expect(await ok("old-token")).not.toBe(401);
    expect(await ok("guess")).toBe(401);
    await useAcube(a, {
      webhookToken: "new-token",
      previous: { token: "old-token", until: until(-1_000) },
    });
    expect(await ok("old-token")).toBe(401);
    expect(await ok("new-token")).not.toBe(401);
  });

  it("verifies a signature from the retired pinned key only while the grace window is open", async () => {
    const a = await h.createTenant({
      companyColumns: { ...SELLER_COLUMNS, einvoice_partner: "acube" },
    });
    await useAcube(a);
    const rotated = crypto.generateKeyPairSync("ed25519");
    process.env.ACUBE_SIGNATURE_PUBLIC_KEY = rotated.publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    process.env.ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS = keys.publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    process.env.ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS_UNTIL = new Date(
      Date.now() + 60_000
    ).toISOString();
    const body = () => ({
      eventId: crypto.randomUUID(),
      eventType: "invoice.inbound",
      invoiceUuid: documentUuid(),
    });
    // Signed with the new key: accepted. Signed with the retired key inside the window: accepted.
    expect((await webhook(a, body(), { key: rotated.privateKey })).status).toBe(200);
    expect((await webhook(a, body(), { key: keys.privateKey })).status).toBe(200);
    // A key that was never ours is refused.
    expect(
      (await webhook(a, body(), { key: crypto.generateKeyPairSync("ed25519").privateKey })).status
    ).toBe(401);
    // Past the window the retired key is refused.
    process.env.ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS_UNTIL = new Date(
      Date.now() - 1_000
    ).toISOString();
    expect((await webhook(a, body(), { key: keys.privateKey })).status).toBe(401);
    delete process.env.ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS;
    delete process.env.ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS_UNTIL;
  });
});

// ─── A2 review fixes ────────────────────────────────────────────────────

describe("A2: lifecycle enforcement is opt-in", () => {
  const noEnv = {} as NodeJS.ProcessEnv;
  const enforced = { EINVOICE_LIFECYCLE_ENFORCE: "true" } as unknown as NodeJS.ProcessEnv;

  it("flag off, no lifecycle row: production dispatch proceeds as before", async () => {
    const { assertLifecycleAllowsDispatch } =
      await import("../../server/services/einvoice/exchange/lifecycle");
    const { db } = await import("../../server/db");
    const a = await linkedTenant();
    await assertLifecycleAllowsDispatch(a.company.id, "acube", "production", db, noEnv);
    await assertLifecycleAllowsDispatch(a.company.id, "acube", "sandbox", db, noEnv);
    // The process default is off too.
    await assertLifecycleAllowsDispatch(a.company.id, "acube", "production");
  });

  it("flag off, a company with a row is still gated by its state", async () => {
    const { assertLifecycleAllowsDispatch, transitionLifecycle } =
      await import("../../server/services/einvoice/exchange/lifecycle");
    const { db } = await import("../../server/db");
    const a = await linkedTenant();
    const move = (to: "onboarding_requested" | "suspended") =>
      transitionLifecycle({
        companyId: a.company.id,
        provider: "acube",
        environment: "sandbox",
        to,
        reason: "test",
      });
    await move("onboarding_requested");
    // Started but not production_enabled: production is refused even with the flag off.
    await expect(
      assertLifecycleAllowsDispatch(a.company.id, "acube", "production", db, noEnv)
    ).rejects.toMatchObject({ code: "EINVOICE_LIFECYCLE_NOT_PRODUCTION_ENABLED" });
    await move("suspended");
    for (const environment of ["sandbox", "production"]) {
      await expect(
        assertLifecycleAllowsDispatch(a.company.id, "acube", environment, db, noEnv)
      ).rejects.toMatchObject({ code: "EINVOICE_LIFECYCLE_SUSPENDED" });
    }
  });

  it("the first lifecycle step of a company already dispatching in production needs an explicit confirmation", async () => {
    const { assertLifecycleAllowsDispatch } =
      await import("../../server/services/einvoice/exchange/lifecycle");
    const { db } = await import("../../server/db");
    const a = await linkedTenant();
    await sendInvoice(a);
    // Make the dispatch a production one (the fake provider only speaks sandbox).
    await h.sql(
      "UPDATE einvoice_documents SET validation = jsonb_set(coalesce(validation, '{}'::jsonb), '{submission}', '{\"environment\": \"production\"}'::jsonb) WHERE company_id = $1",
      [a.company.id]
    );
    const path = `/api/companies/${a.company.id}/einvoicing/lifecycle/transition`;
    const refused = await a.as.post(path, { to: "onboarding_requested", reason: "start setup" });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("EINVOICE_LIFECYCLE_PRODUCTION_GATE_UNCONFIRMED");
    // Nothing was written: production dispatch still proceeds (flag off, no row).
    expect(
      await h.sql("SELECT id FROM einvoice_lifecycle_events WHERE company_id = $1", [a.company.id])
    ).toEqual([]);
    await assertLifecycleAllowsDispatch(a.company.id, "acube", "production", db, noEnv);
    const confirmed = await a.as.post(path, {
      to: "onboarding_requested",
      reason: "start setup",
      confirmProductionGate: true,
    });
    expect(confirmed.status, confirmed.text).toBe(200);
    await expect(
      assertLifecycleAllowsDispatch(a.company.id, "acube", "production", db, noEnv)
    ).rejects.toMatchObject({ code: "EINVOICE_LIFECYCLE_NOT_PRODUCTION_ENABLED" });
  });

  it("flag on, no row: production is refused, the sandbox is not", async () => {
    const { assertLifecycleAllowsDispatch } =
      await import("../../server/services/einvoice/exchange/lifecycle");
    const { db } = await import("../../server/db");
    const a = await linkedTenant();
    await expect(
      assertLifecycleAllowsDispatch(a.company.id, "acube", "production", db, enforced)
    ).rejects.toMatchObject({ code: "EINVOICE_LIFECYCLE_NOT_PRODUCTION_ENABLED" });
    await assertLifecycleAllowsDispatch(a.company.id, "acube", "sandbox", db, enforced);
  });

  it("an administrator attests sandbox_verified (audited), then production_enabled, and resume keeps it", async () => {
    const a = await linkedTenant();
    const path = `/api/companies/${a.company.id}/einvoicing/lifecycle`;
    const step = (to: string, extra: Record<string, unknown> = {}) =>
      a.as.post(`${path}/transition`, {
        to,
        reason: "operator attested on this database",
        ...extra,
      });
    for (const to of ["onboarding_requested", "identity_checked", "partner_linked"]) {
      expect((await step(to)).status, to).toBe(200);
    }
    // No sandbox document was ever handed over on this database.
    expect((await step("sandbox_verified")).status).toBe(409);
    // Attestation applies only to the sandbox step.
    const wrong = await step("production_enabled", { attestSandbox: true });
    expect(wrong.status).toBe(409);
    expect((await step("sandbox_verified", { attestSandbox: true })).status).toBe(200);
    const view = await a.as.get(path);
    expect(view.body.history.at(-1)).toMatchObject({ toState: "sandbox_verified", attested: true });
    expect(
      await h.sql(
        "SELECT id FROM audit_logs WHERE company_id = $1 AND action = 'einvoice.lifecycle_attested'",
        [a.company.id]
      )
    ).toHaveLength(1);
    expect((await step("production_enabled")).status).toBe(200);
    // Suspend and resume: the attested step is not re-demanded as sandbox evidence...
    expect((await step("suspended")).status).toBe(200);
    expect((await step("production_enabled")).status).toBe(200);
    // ...but the evidence of the state resumed to is re-checked.
    expect((await step("suspended")).status).toBe(200);
    await h.sql("UPDATE einvoice_asp_appointments SET revoked_at = now() WHERE company_id = $1", [
      a.company.id,
    ]);
    const resumed = await step("production_enabled");
    expect(resumed.status).toBe(409);
    expect(resumed.body.code).toBe("EINVOICE_LIFECYCLE_EVIDENCE_MISSING");
    // A person who cannot change settings cannot attest.
    await h.sql(
      "UPDATE company_users SET role = 'accountant' WHERE company_id = $1 AND user_id = $2",
      [a.company.id, a.user.id]
    );
    expect((await step("sandbox_verified", { attestSandbox: true })).status).toBe(403);
  });
});

describe("A2: provider event retry accounting", () => {
  async function pendingInboundEvent() {
    const a = await linkedTenant();
    const b = await buyerTenant();
    const { remoteId } = await sendInvoice(a);
    const remote = fake.docs.get(remoteId)!;
    const id = documentUuid();
    fake.incoming.push({
      id,
      kind: "invoices",
      number: remote.number,
      xml: remote.xml,
      ownerTin: B_TIN,
      leId: b.leB,
    });
    expect(
      (
        await webhook(b.t, {
          eventId: crypto.randomUUID(),
          eventType: "invoice.inbound",
          invoiceUuid: id,
        })
      ).status
    ).toBe(200);
    const due = () =>
      h.sql(
        "UPDATE einvoice_provider_events SET next_attempt_at = now() - interval '1 second' WHERE company_id = $1 AND status = 'pending'",
        [b.t.company.id]
      );
    const read = async () =>
      (
        await h.sql(
          "SELECT id, status, attempts, failures, legacy_recheck, last_error FROM einvoice_provider_events WHERE company_id = $1 AND event_type = 'document.received'",
          [b.t.company.id]
        )
      )[0];
    return { a, b, due, read };
  }

  it("waits for configuration never spend the dead-letter budget", async () => {
    const { MAX_SCOPED_ATTEMPTS } = await import("../../server/services/einvoice/provider-events");
    const { b, due, read } = await pendingInboundEvent();
    const variable = companyCredentialVariable({
      companyId: b.t.company.id,
      provider: "acube",
      environment: "sandbox",
    });
    const sealed = process.env[variable];
    delete process.env[variable];
    for (let n = 0; n < MAX_SCOPED_ATTEMPTS + 3; n++) {
      await due();
      await runProviderEvents({ companyId: b.t.company.id });
    }
    const waiting = await read();
    expect(waiting.status).toBe("pending");
    expect(waiting.failures).toBe(0);
    expect(waiting.attempts).toBeGreaterThan(MAX_SCOPED_ATTEMPTS);
    // Configuration comes back and the provider then fails once: one failure, not a dead letter.
    process.env[variable] = sealed;
    fake.sourceStatus = 503;
    await due();
    await runProviderEvents({ companyId: b.t.company.id });
    expect(await read()).toMatchObject({ status: "pending", failures: 1 });
  });

  it("an event whose lease keeps expiring is dead-lettered at claim time, not reclaimed forever", async () => {
    const { MAX_SCOPED_ATTEMPTS, DEAD_LETTER } =
      await import("../../server/services/einvoice/provider-events");
    const { b, read } = await pendingInboundEvent();
    const row = await read();
    // A worker claimed it and then crashed: processing with an expired lease, one failure left.
    await h.sql(
      "UPDATE einvoice_provider_events SET status = 'processing', attempts = 30, failures = $2, locked_until = now() - interval '1 minute' WHERE id = $1",
      [row.id, MAX_SCOPED_ATTEMPTS - 2]
    );
    await runProviderEvents({ companyId: b.t.company.id });
    // Failure 19 of 20: reclaimed and retried, not dead yet.
    expect((await read()).failures).toBe(MAX_SCOPED_ATTEMPTS - 1);
    await h.sql(
      "UPDATE einvoice_provider_events SET status = 'processing', locked_until = now() - interval '1 minute' WHERE id = $1",
      [row.id]
    );
    const claimed = await runProviderEvents({ companyId: b.t.company.id });
    expect(claimed.claimed).toBe(0);
    expect(await read()).toMatchObject({
      status: "dead",
      failures: MAX_SCOPED_ATTEMPTS,
      last_error: DEAD_LETTER,
    });
    // It stays dead on the next runs.
    await runProviderEvents({ companyId: b.t.company.id });
    expect((await read()).status).toBe("dead");
  });

  it("a legacy recheck that dies and is requeued is still treated as legacy", async () => {
    const { DEAD_LETTER } = await import("../../server/services/einvoice/provider-events");
    const { b, read } = await pendingInboundEvent();
    const row = await read();
    // As the claim of a legacy processed receipt leaves it, then dead-lettered.
    await h.sql(
      "UPDATE einvoice_provider_events SET status = 'dead', legacy_recheck = true, last_error = $2 WHERE id = $1",
      [row.id, DEAD_LETTER]
    );
    const requeue = await b.t.as.post(
      `/api/companies/${b.t.company.id}/einvoicing/exchange/events/${row.id}/requeue`,
      {}
    );
    expect(requeue.status, requeue.text).toBe(200);
    expect(await read()).toMatchObject({
      status: "pending",
      legacy_recheck: true,
      last_error: null,
    });
    await runProviderEvents({ companyId: b.t.company.id });
    // Legacy: a receipt we never stored is not created as a fresh one.
    expect(
      await h.sql("SELECT id FROM vendor_bills WHERE company_id = $1", [b.t.company.id])
    ).toEqual([]);
    expect(
      await h.sql("SELECT id FROM einvoice_inbound_documents WHERE company_id = $1", [
        b.t.company.id,
      ])
    ).toEqual([]);
    expect(await read()).toMatchObject({
      status: "processed",
      last_error: "Legacy inbound receipt was checked",
      legacy_recheck: false,
    });
  });
});

describe("A2: the supplier participant check", () => {
  const SUPPLIER_ENDPOINT = `<cbc:EndpointID schemeID="0235">${TIN}</cbc:EndpointID>`;

  async function receiveWith(replacement: string) {
    const a = await linkedTenant();
    const b = await buyerTenant();
    const { remoteId } = await sendInvoice(a);
    const remote = fake.docs.get(remoteId)!;
    expect(remote.xml).toContain(SUPPLIER_ENDPOINT);
    remote.xml = remote.xml.replace(SUPPLIER_ENDPOINT, replacement);
    await deliverToBuyer(b, remoteId);
    const [event] = await h.sql(
      "SELECT status, last_error FROM einvoice_provider_events WHERE company_id = $1 AND event_type = 'document.received'",
      [b.t.company.id]
    );
    const inbound = await h.sql(
      "SELECT participant_flag FROM einvoice_inbound_documents WHERE company_id = $1",
      [b.t.company.id]
    );
    return { b, event, inbound };
  }

  it("stores a document with no supplier endpoint, flagged, never silently ignored", async () => {
    const { event, inbound } = await receiveWith("");
    expect(event.status).not.toBe("ignored");
    expect(inbound).toEqual([{ participant_flag: "supplier_endpoint_missing" }]);
  });

  it("stores a 0235 endpoint carrying a 15 digit TRN, flagged", async () => {
    const { event, inbound } = await receiveWith(
      `<cbc:EndpointID schemeID="0235">${TRN}</cbc:EndpointID>`
    );
    expect(event.status).not.toBe("ignored");
    expect(inbound).toEqual([{ participant_flag: "supplier_endpoint_trn_form" }]);
  });

  it("stores an unrecognised endpoint that does not clearly name another party, flagged", async () => {
    const { event, inbound } = await receiveWith(
      `<cbc:EndpointID schemeID="0235">NOT-A-TIN</cbc:EndpointID>`
    );
    expect(event.status).not.toBe("ignored");
    expect(inbound).toEqual([{ participant_flag: "supplier_endpoint_unrecognised" }]);
  });

  it("refuses an endpoint that clearly names another party", async () => {
    const { event, inbound } = await receiveWith(
      `<cbc:EndpointID schemeID="ABC">1999999999</cbc:EndpointID>`
    );
    expect(event).toEqual({
      status: "ignored",
      last_error: "inbound document has an invalid participant id",
    });
    expect(inbound).toEqual([]);
  });

  it("a legacy recheck never ends ignored because of the supplier endpoint", async () => {
    const a = await linkedTenant();
    const b = await buyerTenant();
    const { remoteId } = await sendInvoice(a);
    const remote = fake.docs.get(remoteId)!;
    remote.xml = remote.xml.replace(
      SUPPLIER_ENDPOINT,
      `<cbc:EndpointID schemeID="ABC">1999999999</cbc:EndpointID>`
    );
    const { processInboundEInvoice } = await import("../../server/services/einvoice/inbound");
    const { storage } = await import("../../server/storage");
    const real = await storage.getCompany(b.t.company.id);
    const result = await processInboundEInvoice({
      company: real!,
      xml: remote.xml,
      provider: "acube",
      providerMessageId: remoteId,
      legacyRecovery: true,
    });
    expect(result).toEqual({ status: 200, body: { status: "unmatched" } });
  });
});

describe("A2: exchange status ordering and missed observations", () => {
  const at = (iso: string) => new Date(iso);

  it("a buyer decision is sticky: a replayed rejection with an older or equal time does not flip it", async () => {
    const { recordObservation } =
      await import("../../server/services/einvoice/exchange/exchange-tracks");
    const a = await linkedTenant();
    await sendInvoice(a);
    const [row] = await exchangeRows(a.company.id, "outbound");
    const base = { exchangeId: row.id, companyId: a.company.id, track: "buyer_delivery" as const };
    const word = (raw: string, observedAt: Date | null, key: string) =>
      recordObservation({
        ...base,
        source: "poll",
        provider: "acube",
        raw,
        observedAt,
        dedupeKey: key,
      });
    const state = async () =>
      (await exchangeRows(a.company.id, "outbound"))[0].buyer_delivery_state;
    await word("accepted", at("2026-11-20T10:00:00Z"), "k1");
    expect(await state()).toBe("accepted");
    expect((await word("rejected", at("2026-11-20T09:00:00Z"), "k2")).applied).toBe(false);
    expect((await word("rejected", at("2026-11-20T10:00:00Z"), "k3")).applied).toBe(false);
    expect(await state()).toBe("accepted");
    // A strictly newer provider time may supersede the decision.
    expect((await word("rejected", at("2026-11-20T11:00:00Z"), "k5")).applied).toBe(true);
    expect(await state()).toBe("rejected");
    // Anything older than that still cannot bring accepted back.
    expect((await word("accepted", at("2026-11-20T10:30:00Z"), "k6")).applied).toBe(false);
    expect(await state()).toBe("rejected");
  });

  it("a different decision with no provider time applies when received later; an exact replay does not", async () => {
    const { recordObservation } =
      await import("../../server/services/einvoice/exchange/exchange-tracks");
    const a = await linkedTenant();
    await sendInvoice(a);
    const [row] = await exchangeRows(a.company.id, "outbound");
    const word = (raw: string, observedAt: Date | null, key: string) =>
      recordObservation({
        exchangeId: row.id,
        companyId: a.company.id,
        track: "buyer_delivery",
        source: "poll",
        provider: "acube",
        raw,
        observedAt,
        dedupeKey: key,
      });
    const state = async () =>
      (await exchangeRows(a.company.id, "outbound"))[0].buyer_delivery_state;
    await word("accepted", null, "n1");
    expect((await word("rejected", null, "n2")).applied).toBe(true);
    expect(await state()).toBe("rejected");
    // Stored time missing, incoming time present: also applies.
    expect((await word("accepted", at("2026-11-20T10:00:00Z"), "n3")).applied).toBe(true);
    expect(await state()).toBe("accepted");
    // Stored time present, incoming time missing: applies.
    expect((await word("rejected", null, "n4")).applied).toBe(true);
    expect(await state()).toBe("rejected");
    // The same observation again is a duplicate and changes nothing.
    const replay = await word("rejected", null, "n4");
    expect(replay.duplicate).toBe(true);
    expect(await state()).toBe("rejected");
  });

  it("a poll sequence accepted, rejected, accepted keeps every provider-timed decision", async () => {
    const { mirrorTracksToExchange } =
      await import("../../server/services/einvoice/exchange/exchange-tracks");
    const a = await linkedTenant();
    const { inv } = await sendInvoice(a);
    const poll = (status: string, iso: string) =>
      mirrorTracksToExchange(
        a.company.id,
        inv.id,
        { providerStatus: status },
        { source: "poll", observedAt: at(iso) }
      );
    const state = async () =>
      (await exchangeRows(a.company.id, "outbound"))[0].buyer_delivery_state;
    await poll("accepted", "2026-11-20T10:00:00Z");
    expect(await state()).toBe("accepted");
    await poll("rejected", "2026-11-20T11:00:00Z");
    expect(await state()).toBe("rejected");
    await poll("accepted", "2026-11-20T12:00:00Z");
    expect(await state()).toBe("accepted");
    // Polling the same state at the same time again is still a replay.
    await poll("accepted", "2026-11-20T12:00:00Z");
    const obs = await h.sql<Record<string, any>>(
      "SELECT 1 FROM einvoice_exchange_observations WHERE company_id = $1 AND track = 'buyer_delivery' AND raw_status = 'accepted'",
      [a.company.id]
    );
    expect(obs).toHaveLength(2);
  });

  it("the provider status time reaches the exchange track through applyTracks", async () => {
    const a = await linkedTenant();
    const { inv, remoteId } = await sendInvoice(a);
    const remote = fake.docs.get(remoteId)! as { status: string; updatedAt?: string };
    remote.status = "accepted";
    remote.updatedAt = "2026-11-20T10:00:00Z";
    await a.as.post(`/api/invoices/${inv.id}/einvoice/refresh-status`, {});
    const [row] = await exchangeRows(a.company.id, "outbound");
    expect(row.buyer_delivery_state).toBe("accepted");
    expect(new Date(row.buyer_delivery_observed_at).toISOString()).toBe("2026-11-20T10:00:00.000Z");
  });

  it("a resend answered by a new provider document id moves dispatch from queued to handed_over", async () => {
    const { mirrorTracksToExchange } =
      await import("../../server/services/einvoice/exchange/exchange-tracks");
    const a = await linkedTenant();
    const { inv } = await sendInvoice(a);
    const poll = () =>
      mirrorTracksToExchange(
        a.company.id,
        inv.id,
        { providerStatus: "processed" },
        { source: "poll" }
      );
    await poll(); // the first handover word is recorded under the first provider id
    // The invoice is resent: queued again, and the provider answers with a new document id.
    await h.sql(
      "UPDATE einvoice_exchange_documents SET dispatch_state = 'queued' WHERE company_id = $1",
      [a.company.id]
    );
    await h.sql("UPDATE einvoice_documents SET provider_message_id = $2 WHERE invoice_id = $1", [
      inv.id,
      documentUuid(),
    ]);
    await poll();
    expect((await exchangeRows(a.company.id, "outbound"))[0].dispatch_state).toBe("handed_over");
  });

  it("a failed evidence write is logged and leaves a missed-observation marker", async () => {
    const { mirrorTracksToExchange, exchangeWriteFailureCount } =
      await import("../../server/services/einvoice/exchange/exchange-tracks");
    const a = await linkedTenant();
    const { inv } = await sendInvoice(a);
    await h.sql(
      "CREATE OR REPLACE FUNCTION a2_inject_failure() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'injected failure'; END; $$ LANGUAGE plpgsql"
    );
    await h.sql(
      "CREATE TRIGGER a2_inject_failure BEFORE INSERT ON einvoice_exchange_observations FOR EACH ROW EXECUTE FUNCTION a2_inject_failure()"
    );
    const before = exchangeWriteFailureCount();
    try {
      await mirrorTracksToExchange(
        a.company.id,
        inv.id,
        { providerStatus: "delivered" },
        { source: "poll", observedAt: new Date("2026-11-20T10:00:00Z") }
      );
    } finally {
      await h.sql("DROP TRIGGER a2_inject_failure ON einvoice_exchange_observations");
    }
    expect(exchangeWriteFailureCount()).toBe(before + 1);
    const markers = await h.sql<Record<string, any>>(
      "SELECT * FROM einvoice_exchange_missed_observations WHERE company_id = $1",
      [a.company.id]
    );
    expect(markers).toHaveLength(1);
    expect(markers[0]).toMatchObject({
      invoice_id: inv.id,
      operation: "mirror_tracks",
      provider_status: "delivered",
      reconciled_at: null,
    });
    // The exchange row is unchanged: nothing half-written.
    expect((await exchangeRows(a.company.id, "outbound"))[0].buyer_delivery_state).toBe("pending");
  });

  it("refuses to delete an exchange document while its company exists", async () => {
    const a = await linkedTenant();
    await sendInvoice(a);
    await expect(
      h.sql("DELETE FROM einvoice_exchange_documents WHERE company_id = $1", [a.company.id])
    ).rejects.toThrow(/append-only/);
  });
});

describe("A2: rotation grace windows are bounded", () => {
  it("treats a far-future or loosely formatted window as no previous secret", async () => {
    const { previousPinnedSignatureKeys, parseGraceUntil } =
      await import("../../server/services/einvoice/exchange/credential-rotation");
    const old = crypto
      .generateKeyPairSync("ed25519")
      .publicKey.export({ type: "spki", format: "pem" })
      .toString();
    const now = new Date("2026-11-20T00:00:00Z");
    const env = (until: string) =>
      ({
        ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS: old,
        ACUBE_SIGNATURE_PUBLIC_KEY_PREVIOUS_UNTIL: until,
      }) as unknown as NodeJS.ProcessEnv;
    expect(previousPinnedSignatureKeys(env("2026-11-25T00:00:00Z"), now)).toHaveLength(1);
    expect(previousPinnedSignatureKeys(env("2026-11-25T00:00:00+04:00"), now)).toHaveLength(1);
    // Beyond 30 days, no zone, or a non-ISO form Date.parse would accept: refused.
    expect(previousPinnedSignatureKeys(env("2027-06-01T00:00:00Z"), now)).toEqual([]);
    expect(previousPinnedSignatureKeys(env("2026-11-25T00:00:00"), now)).toEqual([]);
    expect(previousPinnedSignatureKeys(env("Nov 25 2026"), now)).toEqual([]);
    expect(parseGraceUntil("2026-12-20T00:00:00Z", "x", now)).toBeInstanceOf(Date);
    expect(parseGraceUntil("2026-12-21T00:00:01Z", "x", now)).toBeNull();
  });
});
