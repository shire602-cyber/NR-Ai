import { randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  AcubeEInvoiceProvider,
  resetAcubeTokenCache,
} from "../../server/services/einvoice/providers/acube";
import { generateEInvoiceXML } from "../../server/services/einvoice.service";
import acubeContract from "../fixtures/pint-ae/asp/acube/acube-sandbox.json";
import { fixtureCompany, PINT_AE_FIXTURES } from "../fixtures/pint-ae/fixtures";

interface Exchange {
  method: string;
  path: string;
  status: number;
  body?: unknown;
  text?: string;
  contentType?: string;
  headers?: Record<string, string>;
  stall?: boolean;
}

function fixture(provider: "acube", name: string): Exchange {
  const data = acubeContract.interactions.find((entry) => entry.name === name);
  if (!data?.request.path) throw new Error(`No mock exchange for ${name}`);
  return { method: data.request.method, path: data.request.path, ...data.response };
}

let server: Server | undefined;
afterEach(async () => {
  resetAcubeTokenCache();
  if (!server) return;
  const current = server;
  server = undefined;
  await new Promise<void>((resolve, reject) => {
    current.close((error) => (error ? reject(error) : resolve()));
    current.closeAllConnections();
  });
});

/** Serve only scripted responses, using a real listening socket and native fetch. */
async function loopback(exchanges: Exchange[]) {
  const seen: { method: string; path: string; headers: IncomingHttpHeaders; body: string }[] = [];
  const fixtureServer = createServer(async (req, res) => {
    const body: Buffer[] = [];
    for await (const chunk of req) body.push(chunk as Buffer);
    const next = exchanges[seen.length];
    seen.push({
      method: req.method ?? "",
      path: req.url ?? "",
      headers: req.headers,
      body: Buffer.concat(body).toString(),
    });
    if (!next || req.method !== next.method || req.url !== next.path) {
      res.writeHead(500).end("Unexpected mock request");
      return;
    }
    res.writeHead(next.status, {
      "content-type": next.contentType ?? "application/json",
      ...next.headers,
    });
    if (next.stall) {
      res.write("{");
      return;
    }
    res.end(next.text ?? (next.body === undefined ? undefined : JSON.stringify(next.body)));
  });
  server = fixtureServer;
  await new Promise<void>((resolve, reject) => {
    fixtureServer.once("error", reject);
    fixtureServer.listen(0, "127.0.0.1", resolve);
  });
  const address = fixtureServer.address();
  if (!address || typeof address === "string") throw new Error("Loopback server did not bind");
  return { url: `http://127.0.0.1:${address.port}`, seen };
}

function acube(url: string, overrides: NodeJS.ProcessEnv = {}) {
  return new AcubeEInvoiceProvider({
    ACUBE_EMAIL: "loopback@example.test",
    ACUBE_PASSWORD: randomUUID(),
    ACUBE_LOGIN_URL: `${url}/login`,
    ACUBE_BASE_URL: url,
    ...overrides,
  });
}

const standard = PINT_AE_FIXTURES[0];
const built = generateEInvoiceXML(
  standard.invoice,
  standard.lines,
  fixtureCompany,
  standard.customer,
  standard.opts
);
const submission = {
  invoiceId: "local-invoice",
  companyId: "local-company",
  invoiceNumber: standard.invoice.number,
  uuid: built.uuid,
  xml: built.xml,
  documentType: built.documentType ?? undefined,
};
/** Test deadline for tests that wait out a real 500 ms provider timeout under CI load. */
const STALL_TEST_TIMEOUT_MS = 30_000;
const ACUBE_ID = "01a0ab23-24d8-7787-bd01-883b1b089b00";

describe("A-Cube over loopback HTTP", () => {
  it("submits UBL, confirms recipient receipt and acceptance separately, and records rejection", async () => {
    const loginToken = randomUUID();
    const { url, seen } = await loopback([
      { method: "POST", path: "/login", status: 200, body: { token: loginToken } },
      fixture("acube", "submit-invoice-201"),
      fixture("acube", "status-delivered"),
      fixture("acube", "status-accepted"),
      fixture("acube", "submit-invoice-422"),
    ]);
    const provider = acube(url);
    const handedOver = await provider.submit(submission);
    expect(handedOver).toMatchObject({
      status: "submitted",
      delivery: "sending",
      providerMessageId: ACUBE_ID,
    });
    expect(await provider.getStatus(ACUBE_ID)).toMatchObject({
      status: "submitted",
      delivery: "delivered",
    });
    expect(await provider.getStatus(ACUBE_ID)).toMatchObject({
      status: "accepted",
      delivery: "delivered",
      reporting: "pending",
    });
    expect(await provider.submit(submission)).toMatchObject({
      status: "rejected",
      errorCode: "ACUBE_VALIDATION",
      reasons: [expect.objectContaining({ code: "ibr-138-ae" })],
    });
    expect(seen).toHaveLength(5);
    expect(seen[1].headers.authorization === `Bearer ${loginToken}`).toBe(true);
    expect(seen[1].headers["content-type"]).toBe("application/xml");
    expect(seen[1].body).toBe(submission.xml);
  });

  it("reconciles across Hydra pages using exact UTF-8 XML including BOM, spaces and email text", async () => {
    const alternate = randomUUID();
    const email = "loopback@example.test";
    const xml = `\uFEFF<?xml version="1.0" encoding="UTF-8"?>\r\n<Invoice><Contact>${email}</Contact></Invoice>\r\n`;
    const outgoing = fixture("acube", "list-outgoing");
    const pageTwo = outgoing.path.replace("page=1", "page=2");
    const record = (uuid: string) => ({
      uuid,
      status: "processed",
      invoiceNumber: submission.invoiceNumber,
      direction: "outgoing",
    });
    const { url, seen } = await loopback([
      { method: "POST", path: "/login", status: 200, body: { token: randomUUID() } },
      { ...outgoing, body: { member: [record(alternate)], view: { next: pageTwo } } },
      {
        method: "GET",
        path: `/invoices/${alternate}/source`,
        status: 200,
        text: `${xml} `,
        contentType: "application/xml",
      },
      {
        ...outgoing,
        path: pageTwo,
        body: { "hydra:member": [record(ACUBE_ID)], "hydra:view": {} },
      },
      {
        method: "GET",
        path: `/invoices/${ACUBE_ID}/source`,
        status: 200,
        text: xml,
        contentType: "application/xml",
      },
      {
        method: "GET",
        path: `/invoices/${ACUBE_ID}/source`,
        status: 200,
        text: xml,
        contentType: "application/xml",
      },
    ]);
    const provider = acube(url, { ACUBE_EMAIL: email });
    expect(await provider.lookupSubmission({ ...submission, xml })).toMatchObject({
      providerMessageId: ACUBE_ID,
      status: "submitted",
    });
    expect(await provider.fetchSource(ACUBE_ID)).toBe(xml);
    expect(seen[1].headers.accept).toBe("application/ld+json");
    expect(seen.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "POST /login",
      `GET ${outgoing.path}`,
      `GET /invoices/${alternate}/source`,
      `GET ${pageTwo}`,
      `GET /invoices/${ACUBE_ID}/source`,
      `GET /invoices/${ACUBE_ID}/source`,
    ]);
  });

  it("reads plain inbound pages and retains the credit-note resource from a Hydra collection", async () => {
    const first = Array.from({ length: 30 }, () => ({ uuid: randomUUID(), direction: "incoming" }));
    const later = randomUUID();
    const credit = randomUUID();
    const invoices = fixture("acube", "list-incoming-invoices");
    const creditNotes = fixture("acube", "list-incoming-credit-notes");
    const { url } = await loopback([
      { method: "POST", path: "/login", status: 200, body: { token: randomUUID() } },
      { ...invoices, body: first },
      {
        ...invoices,
        path: invoices.path.replace("page=1", "page=2"),
        body: [first[29], { uuid: later, direction: "incoming" }],
      },
      {
        ...creditNotes,
        body: { member: [{ uuid: credit, direction: "incoming", documentTypeCode: 261 }] },
      },
      {
        method: "GET",
        path: `/credit-notes/${credit}/source`,
        status: 200,
        text: "<CreditNote/>",
        contentType: "application/xml",
      },
    ]);
    const provider = acube(url);
    const rows = await provider.listInbound();
    expect(rows).toHaveLength(32);
    expect(rows[30]).toMatchObject({ providerMessageId: later, documentCollection: "invoice" });
    expect(rows[31]).toMatchObject({
      providerMessageId: credit,
      documentCollection: "credit-note",
      documentType: "261",
    });
    expect(await provider.fetchSource(credit, rows[31])).toBe("<CreditNote/>");
  });

  it("fails closed if an outgoing collection repeats a page during reconciliation", async () => {
    const outgoing = fixture("acube", "list-outgoing");
    const next = outgoing.path.replace("page=1", "page=2");
    const item = {
      uuid: ACUBE_ID,
      status: "processed",
      direction: "outgoing",
      invoiceNumber: submission.invoiceNumber,
    };
    const { url } = await loopback([
      { method: "POST", path: "/login", status: 200, body: { token: randomUUID() } },
      { ...outgoing, body: { member: [item], view: { next } } },
      { method: "GET", path: `/invoices/${ACUBE_ID}/source`, status: 200, text: submission.xml },
      { ...outgoing, path: next, body: { member: [item], view: {} } },
    ]);
    await expect(acube(url).lookupSubmission(submission)).rejects.toMatchObject({
      code: "ACUBE_UNAVAILABLE",
    });
  });

  // The stall is real: the client aborts after ACUBE_TIMEOUT_MS (500 ms here, ~0.5 s locally), over a
  // real socket, so fake timers cannot drive it. Under the loaded CI unit-test run (jsdom suites in
  // parallel) the abort was starved past vitest's 5 s default (run 48137805638). The bound stays at
  // 500 ms; only the test's own deadline is raised, well above the worst case.
  it(
    "bounds a stalled login body and does not send an invoice without authenticating",
    async () => {
      const { url, seen } = await loopback([
        { method: "POST", path: "/login", status: 200, stall: true },
      ]);
      const result = await acube(url, { ACUBE_TIMEOUT_MS: "500" }).submit(submission);
      expect(result).toMatchObject({ status: "failed", errorCode: "ACUBE_AUTH_FAILED" });
      expect(seen.map(({ path }) => path)).toEqual(["/login"]);
    },
    STALL_TEST_TIMEOUT_MS
  );

  it(
    "reconciles a timed-out submit against the exact source instead of matching duplicate numbers",
    async () => {
      const otherId = randomUUID();
      const outgoing = fixture("acube", "list-outgoing");
      const { url, seen } = await loopback([
        { method: "POST", path: "/login", status: 200, body: { token: randomUUID() } },
        { ...fixture("acube", "submit-invoice-201"), stall: true },
        { ...outgoing, status: 503, body: { detail: "Outage" } },
        { ...outgoing, body: { "hydra:member": {} } },
        {
          ...outgoing,
          body: [
            {
              uuid: otherId,
              status: "delivered",
              invoiceNumber: submission.invoiceNumber,
              direction: "outgoing",
            },
            {
              uuid: ACUBE_ID,
              status: "valid",
              invoiceNumber: submission.invoiceNumber,
              direction: "outgoing",
            },
          ],
        },
        {
          method: "GET",
          path: `/invoices/${otherId}/source`,
          status: 200,
          text: "<Invoice/>",
          contentType: "application/xml",
        },
        {
          method: "GET",
          path: `/invoices/${ACUBE_ID}/source`,
          status: 200,
          text: submission.xml,
          contentType: "application/xml",
        },
      ]);
      const provider = acube(url, { ACUBE_TIMEOUT_MS: "500" });
      expect(await provider.submit(submission)).toMatchObject({
        status: "failed",
        errorCode: "TRANSPORT_ERROR",
      });
      await expect(provider.lookupSubmission(submission)).rejects.toMatchObject({
        code: "ACUBE_UNAVAILABLE",
      });
      await expect(provider.lookupSubmission(submission)).rejects.toMatchObject({
        code: "ACUBE_UNAVAILABLE",
      });
      expect(await provider.lookupSubmission(submission)).toMatchObject({
        providerMessageId: ACUBE_ID,
        status: "submitted",
      });
      expect(
        seen.filter(({ method, path }) => method === "POST" && path === "/invoices")
      ).toHaveLength(1);
    },
    STALL_TEST_TIMEOUT_MS
  );

  it("keeps A-Cube login sessions apart across companies and password rotations", async () => {
    const tokens = [randomUUID(), randomUUID(), randomUUID()];
    const { url, seen } = await loopback(
      tokens.map((token) => ({
        method: "POST",
        path: "/login",
        status: 200,
        body: { token },
      }))
    );
    const password = randomUUID();
    const first = acube(url, { ACUBE_CREDENTIAL_SCOPE: "company-1", ACUBE_PASSWORD: password });
    const other = acube(url, { ACUBE_CREDENTIAL_SCOPE: "company-2", ACUBE_PASSWORD: password });
    const rotated = acube(url, { ACUBE_CREDENTIAL_SCOPE: "company-1" });
    expect(await first.token()).toBe(tokens[0]);
    expect(await first.token()).toBe(tokens[0]);
    expect(await other.token()).toBe(tokens[1]);
    expect(await rotated.token()).toBe(tokens[2]);
    expect(seen).toHaveLength(3);
  });

  it("pins scope to the A-Cube account, environment and configured routing", async () => {
    const url = "http://127.0.0.1";
    const auth = { ACUBE_PASSWORD: randomUUID() };
    const company = submission.companyId;
    const scope = await acube(url, auth).getSubmissionScope(company);
    expect(scope).toMatch(/^[0-9a-f]{64}$/);
    expect(await acube(url, auth).getSubmissionScope(company)).toBe(scope);
    expect(await acube(url, auth).getSubmissionScope("another-company")).not.toBe(scope);
    expect(
      await acube(url, { ...auth, ACUBE_ENV: "production" }).getSubmissionScope(company)
    ).not.toBe(scope);
    expect(
      await acube(url, { ...auth, ACUBE_INVOICE_SUBMIT_PATH: "/custom" }).getSubmissionScope(
        company
      )
    ).not.toBe(scope);
    expect(await acube(url).getSubmissionScope(company)).not.toBe(scope);
  });

  it("repairs a masked webhook credential on a later destination page without creating another destination", async () => {
    const destinationId = randomUUID();
    const token = randomUUID();
    const event = "invoice.outbound";
    const target = "https://example.test/api/webhooks/einvoice/acube/sandbox/fake-company";
    const { url, seen } = await loopback([
      { method: "POST", path: "/login", status: 200, body: { token: randomUUID() } },
      {
        method: "GET",
        path: "/event-destinations?itemsPerPage=30&page=1",
        status: 200,
        body: {
          member: [{ eventId: randomUUID(), event, target: "https://other-company.example.test" }],
          view: { next: "/event-destinations?itemsPerPage=30&page=2" },
        },
      },
      {
        method: "GET",
        path: "/event-destinations?itemsPerPage=30&page=2",
        status: 200,
        body: {
          member: [
            {
              eventId: destinationId,
              event,
              target,
              delivery: "webhook",
              authType: "header",
              authKey: "X-Old-Token",
              authToken: "****",
            },
          ],
          view: {},
        },
      },
      {
        method: "PUT",
        path: `/event-destinations/${destinationId}`,
        status: 200,
        body: { eventId: destinationId },
      },
    ]);
    expect(
      await acube(url).ensureEventDestinations({
        target,
        events: [event, event],
        authKey: "X-Acube-Token",
        authToken: token,
      })
    ).toEqual({ created: [], existing: [event] });
    expect(seen).toHaveLength(4);
    const update = JSON.parse(seen[3].body);
    expect(update).toMatchObject({ authType: "header", authKey: "X-Acube-Token" });
    expect(update.authToken === token).toBe(true);
  });

  it("makes no destination changes when the authenticated listing is unavailable", async () => {
    const { url, seen } = await loopback([
      { method: "POST", path: "/login", status: 200, body: { token: randomUUID() } },
      {
        method: "GET",
        path: "/event-destinations?itemsPerPage=30&page=1",
        status: 503,
        body: { detail: "Unavailable" },
      },
    ]);
    await expect(
      acube(url).ensureEventDestinations({
        target: "https://example.test/webhook",
        events: ["invoice.outbound"],
      })
    ).rejects.toMatchObject({ code: "ACUBE_UNAVAILABLE", status: 503 });
    expect(seen.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "POST /login",
      "GET /event-destinations?itemsPerPage=30&page=1",
    ]);
  });
});

describe("A-Cube outage and malformed responses", () => {
  it("does not forward a credential-bearing request to a redirect target", async () => {
    const path = "/login";
    const { url, seen } = await loopback([
      { method: "POST", path, status: 307, headers: { location: "/redirect-target" } },
    ]);
    const provider = acube(url);
    expect(await provider.submit(submission)).toMatchObject({ status: "failed" });
    expect(seen.map((request) => request.path)).toEqual([path]);
  });

  it("never claims acceptance and redacts a credential echoed by the provider", async () => {
    const credential = randomUUID();
    const submit = fixture("acube", "submit-invoice-201");
    const poll = fixture("acube", "status-delivered");
    const login: Exchange = {
      method: "POST",
      path: "/login",
      status: 200,
      body: { token: randomUUID() },
    };
    const { url, seen } = await loopback([
      login,
      { ...submit, status: 429, body: { detail: "Rate limit" } },
      { ...submit, status: 503, body: { description: `Echoed ${credential}` } },
      { ...submit, body: { uuid: {}, status: "valid" } },
      {
        ...submit,
        status: 422,
        body: { detail: `Echoed ${credential}`, message: `Echoed ${credential}` },
      },
      { ...poll, text: "not JSON" },
    ]);
    const provider = acube(url, { ACUBE_PASSWORD: credential });
    expect(await provider.submit(submission)).toMatchObject({
      status: "failed",
      errorCode: "ACUBE_RATE_LIMITED",
    });
    const unavailable = await provider.submit(submission);
    expect(unavailable).toMatchObject({ status: "failed", errorCode: "ACUBE_UNAVAILABLE" });
    expect(JSON.stringify(unavailable).includes(credential)).toBe(false);
    expect(await provider.submit(submission)).toMatchObject({
      status: "failed",
      errorCode: "ACUBE_NO_DOCUMENT_ID",
      providerMessageId: "",
    });
    const rejected = await provider.submit(submission);
    expect(rejected.status).toBe("rejected");
    expect(rejected.detail).toContain("[REDACTED]");
    expect(JSON.stringify(rejected).includes(credential)).toBe(false);
    expect(await provider.getStatus(ACUBE_ID)).toMatchObject({
      status: "failed",
      errorCode: "ACUBE_UNAVAILABLE",
    });
    expect(seen).toHaveLength(6);
  });
});
