import { beforeEach, describe, expect, it, vi } from "vitest";

const companyId = "11111111-1111-4111-8111-111111111111";
const settingId = "22222222-2222-4222-8222-222222222222";
const invoiceId = "33333333-3333-4333-8333-333333333333";
const otherInvoiceId = "44444444-4444-4444-8444-444444444444";
const contactId = "55555555-5555-4555-8555-555555555555";

// UAE date is 2026-06-20; invoice due 2026-06-10 (10 days overdue).
// With daysAfterDue=1, repeatIntervalDays=7, maxReminders=3:
//   level 1 -> 2026-06-11 (due), level 2 -> 2026-06-18 (due, highest), level 3 -> 2026-06-25.
const NOW = new Date("2026-06-20T06:00:00.000Z");
const DUE_ISO = "2026-06-10";

interface MockLogRow {
  reminder_setting_id: string;
  related_entity_id: string;
  channel: string;
  level: number;
}

const { poolQueryMock, dbUpdateWhereMock, sendEmailMock, state } = vi.hoisted(() => ({
  poolQueryMock: vi.fn(),
  dbUpdateWhereMock: vi.fn(async () => []),
  sendEmailMock: vi.fn(async () => ({
    sent: true,
    queued: true,
    status: "sent" as const,
    id: "outbox-1",
  })),
  state: {
    reminderLogs: [] as MockLogRow[],
    logSeq: 0,
  },
}));

vi.mock("../../server/db", () => ({
  pool: { query: poolQueryMock },
  db: {
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: dbUpdateWhereMock,
      })),
    })),
  },
  rowsFromResult: vi.fn(() => []),
}));

vi.mock("../../server/storage", () => ({
  storage: {
    getReminderSettingsByCompanyId: vi.fn(async () => [
      {
        id: settingId,
        companyId,
        reminderType: "invoice_overdue",
        isEnabled: true,
        daysBeforeDue: null,
        daysAfterDue: 1,
        repeatIntervalDays: 7,
        maxReminders: 3,
        sendEmail: true,
        sendSms: false,
        sendInApp: false,
        attachPdf: false,
        includePayLink: false,
        language: "en",
        emailSubject: null,
        emailTemplate: null,
      },
    ]),
    getCompany: vi.fn(async () => ({
      id: companyId,
      name: "Demo LLC",
      businessAddress: null,
      contactEmail: "billing@demo.test",
    })),
    getCustomerContact: vi.fn(async () => ({
      id: contactId,
      name: "Acme Customer LLC",
      nameAr: null,
      email: "customer@acme.test",
      phone: null,
      preferredLanguage: "en",
    })),
    getInvoice: vi.fn(async () => ({
      id: invoiceId,
      companyId,
      number: "INV-1001",
      currency: "AED",
      total: "1000.00",
      status: "sent",
      invoiceType: "standard",
      date: new Date("2026-06-01T00:00:00.000Z"),
      dueDate: new Date(`${DUE_ISO}T00:00:00.000Z`),
      shareToken: "share-tok-1",
      shareTokenExpiresAt: null,
    })),
    ensureInvoiceShareToken: vi.fn(async () => "share-tok-1"),
    getCompanyOwnerUserIds: vi.fn(async () => []),
    resolveCompanySendGateUserId: vi.fn(async () => null),
  },
}));

vi.mock("../../server/platform/company-automations", () => ({
  automationWritesAllowed: vi.fn(async () => true),
  companiesWithAutomationOff: vi.fn(async () => new Set<string>()),
  recordAutomationRun: vi.fn(async () => undefined),
  runForCompany: vi.fn(async (_key: string, _companyId: string, fn: () => Promise<void>) => fn()),
}));

vi.mock("../../server/services/email.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/services/email.service")>();
  return {
    ...actual,
    sendEmail: sendEmailMock,
  };
});

vi.mock("../../server/services/payments", () => ({
  publicBaseUrl: () => "https://app.example.test",
  sharedInvoicePayment: () => ({ available: false, status: "requires_external", provider: null }),
}));

// The scheduler module graph is large; allow time for the first import.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

import { runDunningScan } from "../../server/services/scheduler.service";

describe("dunning reminder_logs scan", () => {
  beforeEach(() => {
    state.reminderLogs = [];
    state.logSeq = 0;
    sendEmailMock.mockClear();
    dbUpdateWhereMock.mockClear();
    poolQueryMock.mockReset();
    poolQueryMock.mockImplementation(async (sqlText: string, params?: unknown[]) => {
      if (sqlText.includes("FROM invoices")) {
        return {
          rows: [
            {
              id: invoiceId,
              company_id: companyId,
              contact_id: contactId,
              number: "INV-1001",
              due: DUE_ISO,
              open_fils: "100000",
            },
          ],
        };
      }
      if (sqlText.includes("FROM reminder_logs")) {
        const invoiceIds = Array.isArray(params?.[1]) ? (params[1] as string[]) : null;
        const settingIds = Array.isArray(params?.[2]) ? (params[2] as string[]) : null;
        const rows = state.reminderLogs.filter(
          (row) =>
            (!invoiceIds || invoiceIds.includes(row.related_entity_id)) &&
            (!settingIds || settingIds.includes(row.reminder_setting_id))
        );
        return { rows };
      }
      if (sqlText.includes("INSERT INTO reminder_logs")) {
        state.logSeq += 1;
        return { rows: [{ id: `log-${state.logSeq}` }] };
      }
      return { rows: [] };
    });
  });

  it("narrows the reminder_logs SELECT to the eligible invoice ids and setting ids", async () => {
    const summary = await runDunningScan(NOW, { companyId });

    const selectCalls = poolQueryMock.mock.calls.filter(
      ([sqlText]) => typeof sqlText === "string" && sqlText.includes("FROM reminder_logs")
    );
    expect(selectCalls).toHaveLength(1);
    const [sqlText, params] = selectCalls[0];
    expect(sqlText).toContain("related_entity_id = ANY($2::uuid[])");
    expect(sqlText).toContain("reminder_setting_id = ANY($3::uuid[])");
    expect(params).toEqual([companyId, [invoiceId], [settingId]]);
    expect(summary).toMatchObject({ sent: 1, skipped: 1, failed: 0 });
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(sendEmailMock).toHaveBeenCalledWith(
      "customer@acme.test",
      expect.any(String),
      expect.any(String),
      expect.objectContaining({
        idempotencyKey: `dunning:${settingId}:${invoiceId}:2`,
      })
    );
  });

  it("does not insert into reminder_logs or send email when the due level is already logged", async () => {
    state.reminderLogs = [
      {
        reminder_setting_id: settingId,
        related_entity_id: invoiceId,
        channel: "email",
        level: 2,
      },
    ];

    const summary = await runDunningScan(NOW, { companyId });

    const insertCalls = poolQueryMock.mock.calls.filter(
      ([sqlText]) => typeof sqlText === "string" && sqlText.includes("INSERT INTO reminder_logs")
    );
    expect(insertCalls).toHaveLength(0);
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ considered: 0, sent: 0, skipped: 0, failed: 0 });
  });

  it("sends the still-due level once when logs exist only for another invoice and a lower level", async () => {
    state.reminderLogs = [
      {
        reminder_setting_id: settingId,
        related_entity_id: otherInvoiceId,
        channel: "email",
        level: 2,
      },
      {
        reminder_setting_id: settingId,
        related_entity_id: invoiceId,
        channel: "email",
        level: 1,
      },
    ];

    const summary = await runDunningScan(NOW, { companyId });

    const insertCalls = poolQueryMock.mock.calls.filter(
      ([sqlText]) => typeof sqlText === "string" && sqlText.includes("INSERT INTO reminder_logs")
    );
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0][1]).toEqual(
      expect.arrayContaining([companyId, settingId, "invoice_overdue", invoiceId, "email", 2])
    );
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(sendEmailMock).toHaveBeenCalledWith(
      "customer@acme.test",
      expect.any(String),
      expect.any(String),
      expect.objectContaining({
        idempotencyKey: `dunning:${settingId}:${invoiceId}:2`,
        relatedEntityId: invoiceId,
      })
    );
    expect(summary).toMatchObject({ considered: 1, sent: 1, skipped: 0, failed: 0 });
  });
});
