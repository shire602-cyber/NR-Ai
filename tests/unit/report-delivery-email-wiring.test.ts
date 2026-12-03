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
  db: { update: () => updateChain },
  pool: {},
}));
vi.mock("../../server/outbox", () => ({
  activeProviderName: vi.fn(() => "resend"),
  deliverOutboxMessage: vi.fn(async () => ({ status: "sent" })),
  enqueueEmail: vi.fn(async () => ({ id: "outbox-1", status: "queued" })),
}));
vi.mock("../../server/services/report-render/pack", () => ({
  buildDeliveryPack: vi.fn(),
  deliveryPeriod: vi.fn(() => ({ from: "2026-05-01", to: "2026-05-31" })),
}));

import { enqueueEmail } from "../../server/outbox";
import { buildDeliveryPack } from "../../server/services/report-render/pack";
import {
  deliveryReportName,
  executeReportDeliveryRun,
} from "../../server/services/report-render/delivery";

const plan = {
  title: "حزمة المالك",
  persona: "owner",
  recipients: "owner@example.com",
  cadence: "monthly",
  channel: "Email",
  reports: [{ id: "ar-aging" }],
} as any;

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
    pack("ar", "ar-aging", "AR aging");
    await executeReportDeliveryRun({ companyId: "c1", runId: "r1", plan });
    expect(enqueueEmail).toHaveBeenCalledTimes(1);
    const sent = vi.mocked(enqueueEmail).mock.calls[0][0] as any;
    expect(sent.category).toBe("report_delivery");
    expect(sent.subject).toContain("للفترة");
    for (const part of [sent.html, sent.text]) {
      expect(part).toContain("أعمار الذمم المدينة");
      expect(part).not.toContain("AR aging");
    }
    expect(sent.text).toContain("المرفقات (ملف PDF ومصنف Excel):");
  });

  it("keeps the English label for an English company and for an id without an Arabic name", async () => {
    pack("en", "ar-aging", "AR aging");
    await executeReportDeliveryRun({ companyId: "c1", runId: "r1", plan });
    expect((vi.mocked(enqueueEmail).mock.calls[0][0] as any).text).toContain("- AR aging");
    expect(deliveryReportName("ar", "no-such-report", "Some label")).toBe("Some label");
  });
});
