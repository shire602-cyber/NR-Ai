/**
 * T-293: the inbound-email webhook's status code tells the provider whether to retry.
 *   failed   (transient error)            -> 500, retry
 *   deferred (document held by a live run) -> 503 + Retry-After, retry after the claim lease
 *   rejected (permanent input error)       -> 2xx, never retried
 * The ingest itself is covered by tests/db/t293-email-intake-resume.test.ts; here it is stubbed
 * so only the route's mapping from summary to HTTP status is under test.
 */
import crypto from "node:crypto";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMAIL_INTAKE_LIMIT } from "../../server/http/body-limits";

const ingest = vi.hoisted(() => vi.fn());

vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/db", () => ({ pool: { query: vi.fn(async () => ({ rows: [] })) } }));
vi.mock("../../server/services/email-intake-poller.service", () => ({
  ingestRawMessages: ingest,
}));
vi.mock("../../server/services/email-intake-mapping.service", async () => {
  const actual = await vi.importActual<
    typeof import("../../server/services/email-intake-mapping.service")
  >("../../server/services/email-intake-mapping.service");
  return { ...actual, listFirmActiveSourceRefs: vi.fn(async () => []) };
});
vi.mock("../../server/services/firm/email-tasks.service", async () => {
  const actual = await vi.importActual<
    typeof import("../../server/services/firm/email-tasks.service")
  >("../../server/services/firm/email-tasks.service");
  return { ...actual, createTasksForUntriagedMessages: vi.fn(async () => ({ created: 0 })) };
});
vi.mock("../../server/middleware/rbac", () => ({
  requireFirmRole: () => (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../../server/middleware/auth", () => ({
  authMiddleware: (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../../server/services/firm-command-center.service", () => ({
  resolveAccessibleClientIds: vi.fn(async () => []),
}));

import { registerEmailIntakeRoutes } from "../../server/routes/email-intake.routes";

const SECRET = "whsec_t293_secret";
const body = JSON.stringify({
  messageId: "m-1",
  from: "billing@acme.ae",
  subject: "Docs",
  timestamp: "2026-11-10T09:00:00Z",
});
const sign = (b: string) =>
  crypto.createHmac("sha256", SECRET).update(Buffer.from(b)).digest("hex");

const summary = (over: Record<string, number>) => ({
  ran: true,
  messagesFetched: 1,
  messagesIngested: 0,
  messagesIgnored: 0,
  messagesFailed: 0,
  messagesRejected: 0,
  messagesDeferred: 0,
  documentsStored: 0,
  duplicatesSkipped: 0,
  receiptsCreated: 0,
  autoPosted: 0,
  queuedForReview: 0,
  ...over,
});

async function post() {
  const app = express();
  app.use("/api/webhooks/email-intake", express.raw({ type: "*/*", limit: EMAIL_INTAKE_LIMIT }));
  app.use(express.json());
  registerEmailIntakeRoutes(app);
  const server = app.listen(0);
  try {
    const addr = server.address();
    if (typeof addr === "string" || !addr) throw new Error("no address");
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/webhooks/email-intake`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-email-intake-signature": sign(body) },
      body,
    });
    return { status: res.status, retryAfter: res.headers.get("retry-after") };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

beforeEach(() => {
  ingest.mockReset();
  vi.stubEnv("EMAIL_INTAKE_ENABLED", "true");
  vi.stubEnv("EMAIL_INTAKE_WEBHOOK_SECRET", SECRET);
});
afterEach(() => vi.unstubAllEnvs());

describe("[T-293] webhook status codes drive provider retries", () => {
  it("a failed message answers 500 so the provider retries", async () => {
    ingest.mockResolvedValue(summary({ messagesFailed: 1 }));
    expect((await post()).status).toBe(500);
  });

  it("a deferred message answers 503 with Retry-After", async () => {
    ingest.mockResolvedValue(summary({ messagesDeferred: 1 }));
    const res = await post();
    expect(res.status).toBe(503);
    expect(Number(res.retryAfter)).toBeGreaterThan(0);
  });

  it("a rejected (permanent) message answers 2xx", async () => {
    ingest.mockResolvedValue(summary({ messagesRejected: 1 }));
    const res = await post();
    expect(res.status).toBe(200);
  });

  it("a clean ingest answers 200", async () => {
    ingest.mockResolvedValue(summary({ messagesIngested: 1 }));
    expect((await post()).status).toBe(200);
  });
});
