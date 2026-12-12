/**
 * T-299: the delivery executor queues the Arabic email through the durable outbox, and an Arabic
 * company's email names reports from the ar-catalog overlay (no English report label).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const updateChain = {
  set: () => updateChain,
  where: () => updateChain,
  returning: async () => [{ status: "sent" }],
};
vi.mock("../../server/db", () => ({
  db: {
    update: () => updateChain,
    // T-1055: the ownership check and the queueing run in one transaction (real one: tests/db).
    transaction: async (fn: (tx: unknown) => unknown) => fn({ update: () => updateChain }),
    // T-361: the subscription creator lookup (none here: the gate is mocked below).
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
  },
  pool: {},
}));
vi.mock("../../server/outbox", () => ({
  activeProviderName: vi.fn(() => "resend"),
  deliverOutboxMessage: vi.fn(async () => ({ status: "sent" })),
  enqueueEmail: vi.fn(async () => ({ id: "outbox-1", status: "queued" })),
}));
// T-361: this suite is about email wiring, not the sender-verification gate (covered in tests/db).
vi.mock("../../server/services/security/scheduled-send-gate", () => ({
  canCompanySendExternalEmail: vi.fn(async () => ({ allowed: true, userId: null })),
  auditScheduledSendBlocked: vi.fn(async () => undefined),
}));
// The send-time recipient access check needs the database; it is covered in tests/db.
vi.mock("../../server/services/report-render/recipient-access", () => ({
  filterRecipientsWithAccess: vi.fn(async (_companyId: string, emails: string[]) => emails),
  recipientMayReceiveReports: vi.fn(async () => true),
}));
vi.mock("../../server/services/report-render/pack", () => ({
  buildDeliveryPack: vi.fn(),
  deliveryPeriod: vi.fn(() => ({ from: "2026-05-01", to: "2026-05-31" })),
}));

import { reportCatalog, reportDeliverySubscriptions } from "../../client/src/lib/reportCatalog";
import arCatalog from "../../client/src/locales/ar-catalog/reportCatalog.json";
import { buildReportDeliveryPlan } from "../../server/services/report-delivery.service";
import { enqueueEmail } from "../../server/outbox";
import { buildDeliveryPack } from "../../server/services/report-render/pack";
import {
  deliveryReportName,
  executeReportDeliveryRun,
} from "../../server/services/report-render/delivery";

const subscription = reportDeliverySubscriptions[0];
const plan = { ...buildReportDeliveryPlan(subscription), recipients: "owner@example.com" } as any;
const arTitle = (arCatalog as Record<string, string>)[
  `reportCatalog.delivery.${subscription.id}.title`
];
const REPORT_ID = "invoice-status";

function pack(locale: string, reportId: string, name: string) {
  vi.mocked(buildDeliveryPack).mockResolvedValue({
    company: { locale, name: "شركة الخليج" },
    statementKinds: ["profit-loss"],
    coverage: [{ reportId, name, status: "open_in_app", basis: "", link: null }],
    files: [],
    reports: [],
  } as any);
}

describe("report delivery email wiring (T-299)", () => {
  beforeEach(() => vi.mocked(enqueueEmail).mockClear());

  it("enqueues an Arabic email through the outbox with the Arabic report name", async () => {
    pack("ar", REPORT_ID, "Invoice status");
    await executeReportDeliveryRun({ companyId: "c1", runId: "r1", plan });
    expect(enqueueEmail).toHaveBeenCalledTimes(1);
    const sent = vi.mocked(enqueueEmail).mock.calls[0][0] as any;
    expect(sent.category).toBe("report_delivery");
    expect(sent.subject).toContain("للفترة");
    expect(sent.subject).toContain(arTitle);
    expect(sent.subject).not.toContain(subscription.title);
    for (const part of [sent.html, sent.text]) {
      expect(part).toContain("حالة الفواتير");
      expect(part).not.toContain("Invoice status");
      expect(part).toContain(arTitle);
      expect(part).not.toContain(subscription.title);
    }
    expect(sent.text).toContain("المرفقات (ملف PDF ومصنف Excel):");
  });

  it("keeps the English label for an English company and for an id without an Arabic name", async () => {
    pack("en", REPORT_ID, "Invoice status");
    await executeReportDeliveryRun({ companyId: "c1", runId: "r1", plan });
    expect((vi.mocked(enqueueEmail).mock.calls[0][0] as any).text).toContain("- Invoice status");
    expect(deliveryReportName("ar", "no-such-report", "Some label")).toBe("Some label");
  });

  it("has an Arabic overlay name for every report and title for every delivery subscription", () => {
    const ar = arCatalog as Record<string, string>;
    for (const r of reportCatalog)
      expect(ar[`reportCatalog.report.${r.id}.name`], r.id).toBeTruthy();
    for (const d of reportDeliverySubscriptions)
      expect(ar[`reportCatalog.delivery.${d.id}.title`], d.id).toBeTruthy();
  });
});
