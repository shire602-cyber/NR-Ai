import { describe, expect, it, vi } from "vitest";

const pdfOptions = { language: "ar", template: { brand: "x" } };
const generateInvoicePDF = vi.fn(async () => Buffer.from("pdf"));
const invoicePdfOptions = vi.fn(async () => pdfOptions);
const sendInvoiceEmail = vi.fn(async () => ({ sent: true, status: "sent" }));

vi.mock("../../server/db", () => ({ db: {}, pool: {} }));
vi.mock("../../server/storage", () => ({
  storage: {
    getCompanyUsersByCompanyId: vi.fn(async () => [{ userId: "u1", role: "owner" }]),
    getCompany: vi.fn(async () => ({ id: "c1", name: "Co" })),
    getInvoice: vi.fn(async () => ({ id: "i1", number: "INV-1", contactId: null })),
    getInvoiceLinesByInvoiceId: vi.fn(async () => []),
    getCustomerContact: vi.fn(async () => null),
  },
}));
vi.mock("../../server/services/invoice-posting.service", () => ({
  issueInvoice: vi.fn(async () => ({ invoice: { status: "sent" } })),
  resolveCustomerHeader: vi.fn(),
}));
vi.mock("../../server/services/pdf-invoice.service", () => ({ generateInvoicePDF }));
vi.mock("../../server/routes/invoices.routes", () => ({ invoicePdfOptions }));
vi.mock("../../server/services/email.service", () => ({
  buildReminderEmail: vi.fn(),
  sendEmail: vi.fn(),
  sendInvoiceEmail,
}));
vi.mock("../../server/services/security/scheduled-send-gate", () => ({
  canCompanySendExternalEmail: vi.fn(async () => ({ allowed: true })),
  auditScheduledSendBlocked: vi.fn(),
}));
vi.mock("../../server/services/audit.service", () => ({ recordAudit: vi.fn() }));

describe("T-595 recurring auto-send PDF", () => {
  it("passes invoicePdfOptions to generateInvoicePDF", async () => {
    const { finishGeneratedInvoice } = await import("../../server/services/scheduler.service");
    const res = await finishGeneratedInvoice(
      { id: "t1", companyId: "c1", autoIssue: true, autoSend: true, sendToEmail: "a@b.co" } as any,
      { id: "i1", number: "INV-1", status: "draft" } as any
    );
    expect(res.status).toBe("sent");
    expect(invoicePdfOptions).toHaveBeenCalled();
    expect(generateInvoicePDF).toHaveBeenCalledTimes(1);
    expect((generateInvoicePDF.mock.calls[0] as any[])[3]).toBe(pdfOptions);
  }, 60_000);
});
