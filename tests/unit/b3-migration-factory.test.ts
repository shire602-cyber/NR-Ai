/**
 * B3 migration factory (slice 1): the pure CSV parse / map / validate functions, import-key
 * determinism, control-total comparison, row state against the books, the checklist and its copy.
 * Database behaviour (post, reverse, tie-out, tenancy) is in tests/db/b3-migration-factory.test.ts.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolvePermission } from "../../server/middleware/companyRolePolicy";
import { roleHasPermission } from "../../shared/permissions";
import {
  MIGRATION_FILE_TYPES,
  MIGRATION_ROW_ERROR_CODES,
  MIGRATION_CHECKLIST_STEPS,
  MIGRATION_CONTROL_NAMES,
  buildMigrationChecklist,
  migrationTemplateCsv,
  scopeAcceptsFile,
} from "../../shared/migration-factory";
import {
  importKeyOf,
  normaliseRows,
  parseCsvTable,
  parseIsoDate,
  parseMoneyFils,
  resolveMapping,
} from "../../server/services/migration-factory/csv";
import {
  compareControls,
  computeTotals,
  type TotalsRow,
} from "../../server/services/migration-factory/controls";
import { firmStaffRoute } from "../../server/services/migration-factory/approver";
import {
  allowedResolutions,
  deriveRowStates,
  type RefContext,
  type WorkRow,
} from "../../server/services/migration-factory/context";

const CO = "00000000-0000-4000-8000-000000000001";

describe("money and dates", () => {
  it("parses AED decimal strings to fils and rejects everything else", () => {
    expect(parseMoneyFils("1250")).toEqual({ fils: 125000 });
    expect(parseMoneyFils("1,250.5")).toEqual({ fils: 125050 });
    expect(parseMoneyFils(" 0.07 ")).toEqual({ fils: 7 });
    expect(parseMoneyFils("1.234")).toEqual({ error: "INVALID_AMOUNT" });
    expect(parseMoneyFils("AED 10")).toEqual({ error: "INVALID_AMOUNT" });
    expect(parseMoneyFils("1e3")).toEqual({ error: "INVALID_AMOUNT" });
    expect(parseMoneyFils("-5.00")).toEqual({ error: "NEGATIVE_AMOUNT" });
    expect(parseMoneyFils("(5.00)")).toEqual({ error: "NEGATIVE_AMOUNT" });
    expect(parseMoneyFils("12,34.00")).toEqual({ error: "INVALID_AMOUNT" });
  });

  it("accepts only real YYYY-MM-DD dates", () => {
    expect(parseIsoDate("2026-02-28")).toBe("2026-02-28");
    expect(parseIsoDate("2026-02-30")).toBeNull();
    expect(parseIsoDate("28/02/2026")).toBeNull();
    expect(parseIsoDate("")).toBeNull();
  });
});

describe("parse and mapping", () => {
  it("reads quoted fields, a BOM and drops blank lines", () => {
    const t = parseCsvTable('﻿a,b\n"x, y",2\n\n3,4\n');
    expect(t.headers).toEqual(["a", "b"]);
    expect(t.rows).toEqual([
      ["x, y", "2"],
      ["3", "4"],
    ]);
  });

  it("matches headers by canonical name or alias, and reports what is missing", () => {
    const m = resolveMapping("open_invoices", [
      "Invoice No",
      "Customer",
      "Date",
      "Total",
      "Balance Due",
      "Extra",
    ]);
    expect(m.mapping).toMatchObject({
      invoice_number: "Invoice No",
      customer_name: "Customer",
      invoice_date: "Date",
      total: "Total",
      amount_outstanding: "Balance Due",
    });
    expect(m.missing).toEqual([]);
    expect(m.unmapped).toEqual(["Extra"]);
    expect(resolveMapping("open_invoices", ["Total"]).missing).toContain("invoice_number");
  });

  it("an explicit mapping wins and a header that is not in the file is invalid", () => {
    const m = resolveMapping("trial_balance", ["Konto", "Soll", "Haben"], {
      account_code: "Konto",
      debit: "Soll",
      credit: "Haben",
      account_name: "Missing",
    });
    expect(m.mapping).toEqual({ account_code: "Konto", debit: "Soll", credit: "Haben" });
    expect(m.invalid).toEqual(["account_name"]);
    expect(m.missing).toEqual([]);
  });

  it("every file type has a template that maps onto itself", () => {
    for (const type of MIGRATION_FILE_TYPES) {
      const t = parseCsvTable(migrationTemplateCsv(type));
      const m = resolveMapping(type, t.headers);
      expect(m.missing, type).toEqual([]);
      const rows = normaliseRows(type, t.headers, t.rows, m.mapping);
      expect(rows[0].errors, type).toEqual([]);
    }
  });
});

describe("row validation", () => {
  const run = (type: (typeof MIGRATION_FILE_TYPES)[number], csv: string) => {
    const t = parseCsvTable(csv);
    return normaliseRows(type, t.headers, t.rows, resolveMapping(type, t.headers).mapping);
  };

  it("trial balance: both sides is an error, a zero line is excluded, amounts become fils", () => {
    const rows = run(
      "trial_balance",
      "account_code,debit,credit\n1010,1000.00,\n2010,,400.50\n3000,5,5\n4000,0,0\n"
    );
    expect(rows[0].data).toMatchObject({ accountCode: "1010", debitFils: 100000, creditFils: 0 });
    expect(rows[1].data).toMatchObject({ debitFils: 0, creditFils: 40050 });
    expect(rows[2].errors.map((e) => e.code)).toEqual(["DEBIT_AND_CREDIT"]);
    expect(rows[3].autoExcluded).toBe("ZERO_BALANCE");
    expect(rows[0].rowNo).toBe(2);
  });

  it("invoices: outstanding above total, bad dates and bad amounts are named per field", () => {
    const rows = run(
      "open_invoices",
      "invoice_number,customer_name,invoice_date,total,amount_outstanding\n" +
        "A-1,Acme,2026-01-10,100.00,150.00\n" +
        "A-2,Acme,10/01/2026,abc,5\n"
    );
    expect(rows[0].errors.map((e) => e.code)).toEqual(["OUTSTANDING_EXCEEDS_TOTAL"]);
    expect(rows[1].errors.map((e) => `${e.field}:${e.code}`)).toEqual([
      "invoice_date:INVALID_DATE",
      "total:INVALID_AMOUNT",
    ]);
    expect(rows[0].errors.every((e) => e.stage === "parse")).toBe(true);
  });

  it("a fully paid invoice (nothing outstanding) is excluded automatically", () => {
    const [r] = run(
      "open_invoices",
      "invoice_number,customer_name,invoice_date,total,amount_outstanding\nA-1,Acme,2026-01-10,100,0\n"
    );
    expect(r.errors).toEqual([]);
    expect(r.autoExcluded).toBe("ZERO_BALANCE");
  });

  it("stock: whole quantities only and the value is quantity times unit cost", () => {
    const rows = run(
      "opening_stock",
      "item_sku,item_name,quantity,unit_cost\nW-1,Widget,40,25.50\nW-2,Gadget,2.5,1\n"
    );
    expect(rows[0].data).toMatchObject({ quantity: 40, unitCostFils: 2550, valueFils: 102000 });
    expect(rows[1].errors.map((e) => e.code)).toEqual(["INVALID_QUANTITY"]);
  });

  it("a repeated natural key marks the later row, ignoring case and spacing", () => {
    const rows = run(
      "open_bills",
      "bill_number,vendor_name,bill_date,total,amount_outstanding\n" +
        "B-1,V,2026-01-01,10,10\n" +
        " b-1 ,V,2026-01-02,10,10\n"
    );
    expect(rows[0].errors).toEqual([]);
    expect(rows[1].errors.map((e) => e.code)).toEqual(["DUPLICATE_KEY"]);
    // A parse-stage error survives the context re-derivation: the repeated row stays unresolved.
    expect(rows[1].errors[0].stage).toBe("parse");
  });

  it("payments: the natural key includes invoice, date, amount and reference", () => {
    const rows = run(
      "invoice_payments",
      "invoice_number,payment_date,amount,reference\nA-1,2026-02-01,40,R1\nA-1,2026-02-01,40,R2\n"
    );
    expect(rows[0].naturalKey).not.toBe(rows[1].naturalKey);
    expect(rows.every((r) => r.errors.length === 0)).toBe(true);
  });
});

describe("import keys", () => {
  it("are deterministic and depend on company, file type and normalised natural key", () => {
    const k = importKeyOf(CO, "open_invoices", "inv-1");
    expect(k).toMatch(/^[0-9a-f]{64}$/);
    expect(importKeyOf(CO, "open_invoices", "inv-1")).toBe(k);
    expect(importKeyOf(CO, "open_bills", "inv-1")).not.toBe(k);
    expect(importKeyOf("00000000-0000-4000-8000-000000000002", "open_invoices", "inv-1")).not.toBe(
      k
    );
    expect(importKeyOf(CO, "open_invoices", "inv-2")).not.toBe(k);
  });
});

describe("control totals", () => {
  const rows: TotalsRow[] = [
    {
      fileType: "trial_balance",
      status: "valid",
      data: { accountCode: "1010", debitFils: 1000, creditFils: 0 },
    },
    {
      fileType: "trial_balance",
      status: "valid",
      data: { accountCode: "1040", debitFils: 500, creditFils: 0 },
    },
    {
      fileType: "trial_balance",
      status: "valid",
      data: { accountCode: "2010", debitFils: 0, creditFils: 300 },
    },
    {
      fileType: "trial_balance",
      status: "valid",
      data: { accountCode: "1070", debitFils: 200, creditFils: 0 },
    },
    {
      fileType: "trial_balance",
      status: "valid",
      data: { accountCode: "3000", debitFils: 0, creditFils: 1400 },
    },
    { fileType: "open_invoices", status: "valid", data: { outstandingFils: 500 } },
    { fileType: "open_bills", status: "valid", data: { outstandingFils: 300 } },
    { fileType: "opening_stock", status: "valid", data: { valueFils: 200 } },
    { fileType: "open_invoices", status: "excluded", data: { outstandingFils: 99999 } },
    {
      fileType: "invoice_payments",
      status: "valid",
      data: { paymentDate: "2026-02-01", amountFils: 120 },
    },
    {
      fileType: "invoice_payments",
      status: "valid",
      data: { paymentDate: "2025-12-01", amountFils: 80 },
    },
  ];
  const kind = (code: string) =>
    ({ "1040": "receivables", "2010": "payables", "1070": "inventory" })[code] as never;
  const totals = computeTotals(rows, (c) => kind(c) ?? null, "2025-12-31");
  const present = new Set([
    "trial_balance",
    "open_invoices",
    "open_bills",
    "opening_stock",
  ] as const);
  const signed = {
    tbDebitFils: 1700,
    tbCreditFils: 1700,
    arFils: 500,
    apFils: 300,
    stockValueFils: 200,
    signedBy: "Owner",
    signedOn: "2025-12-31",
  };

  it("computes the batch's own totals and ignores excluded rows", () => {
    expect(totals).toMatchObject({
      tbDebitFils: 1700,
      tbCreditFils: 1700,
      tbArFils: 500,
      tbApFils: 300,
      tbInventoryFils: 200,
      arFils: 500,
      apFils: 300,
      stockValueFils: 200,
      paymentsAfterCutOverFils: 120,
    });
  });

  it("is clean when everything ties", () => {
    expect(compareControls(signed, totals, present)).toEqual([]);
  });

  it("names the control, expected, actual and the difference for a bad AR total", () => {
    const d = compareControls({ ...signed, arFils: 450 }, totals, present);
    expect(d).toEqual([
      { control: "ar_total", expectedFils: 450, actualFils: 500, differenceFils: 50 },
    ]);
  });

  it("blocks an unbalanced trial balance even when the signed figures match it", () => {
    const skewed = { ...totals, tbCreditFils: 1600 };
    const d = compareControls({ ...signed, tbCreditFils: 1600 }, skewed, present);
    expect(d[0]).toEqual({
      control: "tb_balanced",
      expectedFils: 1700,
      actualFils: 1600,
      differenceFils: -100,
    });
  });

  it("asks for a signature for every file present, and checks the trial balance against documents", () => {
    const missing = compareControls(null, totals, present).map((d) => d.missing);
    expect(missing).toEqual(["tbDebitFils", "tbCreditFils", "arFils", "apFils", "stockValueFils"]);
    const off = compareControls(signed, { ...totals, tbArFils: 400 }, present);
    expect(off.map((d) => d.control)).toEqual(["tb_ar_vs_documents"]);
    expect(MIGRATION_CONTROL_NAMES).toContain("tb_ar_vs_documents");
  });
});

describe("row state against the books", () => {
  const ctx = (over: Partial<RefContext> = {}): RefContext => ({
    companyId: CO,
    cutOverDate: "2025-12-31",
    today: "2026-03-01",
    accounts: new Map([
      ["1010", { id: "a1", active: true, subType: "bank" }],
      ["1040", { id: "a2", active: true, subType: "receivable" }],
      ["9999", { id: "a3", active: false, subType: null }],
    ]),
    customers: new Set(["acme"]),
    vendors: new Set(["desert supplies"]),
    invoiceNumbers: new Set(["old-1"]),
    billNumbers: new Set(),
    products: new Map([["w-9", { id: "p1", stocked: true, hasStock: true }]]),
    postedKeys: new Set(),
    kindOfCode: new Map(),
    ...over,
  });
  const row = (
    id: string,
    fileType: string,
    data: Record<string, unknown>,
    extra: Partial<WorkRow> = {}
  ): WorkRow => ({
    id,
    fileType,
    rowNo: 2,
    importKey: importKeyOf(CO, fileType as never, id),
    naturalKey: id,
    status: "valid",
    data,
    errors: [],
    resolution: null,
    ...extra,
  });
  const inv = (id: string, number: string, over: Record<string, unknown> = {}) =>
    row(id, "open_invoices", {
      invoiceNumber: number,
      customerName: "Acme",
      invoiceDate: "2025-11-01",
      totalFils: 100000,
      outstandingFils: 100000,
      ...over,
    });
  const state = (rows: WorkRow[], c = ctx()) =>
    Object.fromEntries(deriveRowStates(c, rows).map((d) => [d.id, d]));

  it("an unknown account and an unknown customer are unresolved with the offered actions", () => {
    const s = state([
      row("t1", "trial_balance", { accountCode: "7777", debitFils: 1, creditFils: 0 }),
      inv("i1", "A-1", { customerName: "Nobody Ltd" }),
    ]);
    expect(s.t1.status).toBe("unresolved");
    expect(s.t1.errors[0].code).toBe("UNKNOWN_ACCOUNT");
    expect(allowedResolutions(s.t1.errors)).toEqual(["map_account", "exclude"]);
    expect(s.i1.errors[0].code).toBe("UNKNOWN_CUSTOMER");
    expect(allowedResolutions(s.i1.errors)).toEqual(["create_party", "exclude"]);
  });

  it("a resolution clears the row: create the party, map the account, or exclude", () => {
    const s = state([
      row(
        "t1",
        "trial_balance",
        { accountCode: "7777", debitFils: 1, creditFils: 0 },
        {
          resolution: { choice: "map_account", accountCode: "1010" },
        }
      ),
      {
        ...inv("i1", "A-1", { customerName: "Nobody Ltd" }),
        resolution: { choice: "create_party" },
      },
      { ...inv("i2", "A-2", { customerName: "Nobody Ltd" }), resolution: { choice: "exclude" } },
    ]);
    expect(s.t1.status).toBe("valid");
    expect(s.i1.status).toBe("valid");
    expect(s.i2.status).toBe("excluded");
  });

  it("an inactive account, an existing document number and a date after the cut-over are errors", () => {
    const s = state([
      row("t1", "trial_balance", { accountCode: "9999", debitFils: 1, creditFils: 0 }),
      inv("i1", "OLD-1"),
      inv("i2", "A-2", { invoiceDate: "2026-01-05" }),
    ]);
    expect(s.t1.errors[0].code).toBe("ACCOUNT_NOT_POSTABLE");
    expect(s.i1.errors[0].code).toBe("DOCUMENT_EXISTS");
    expect(s.i2.errors[0].code).toBe("DOCUMENT_AFTER_CUT_OVER");
  });

  it("a key an earlier batch posted is a duplicate, not an error", () => {
    const a = inv("i1", "A-1");
    const s = state([a], ctx({ postedKeys: new Set([a.importKey]) }));
    expect(s.i1).toMatchObject({ status: "duplicate", errors: [] });
  });

  it("payments: unknown invoice, overpayment, and pre-cut-over payments must reconcile the total", () => {
    const pay = (id: string, number: string, date: string, amountFils: number) =>
      row(id, "invoice_payments", { invoiceNumber: number, paymentDate: date, amountFils });
    const s = state([
      inv("i1", "A-1", { totalFils: 100000, outstandingFils: 100000 }),
      inv("i2", "A-2", { totalFils: 100000, outstandingFils: 60000 }),
      pay("p1", "A-1", "2026-01-10", 40000),
      pay("p2", "A-1", "2026-01-11", 70000),
      pay("p3", "A-9", "2026-01-10", 1),
      pay("p4", "A-2", "2025-12-01", 40000),
    ]);
    // A-1: 40000 + 70000 after the cut-over exceeds the 100000 outstanding.
    expect(s.p1.errors.map((e) => e.code)).toEqual(["PAYMENT_EXCEEDS_OUTSTANDING"]);
    expect(s.p2.errors.map((e) => e.code)).toEqual(["PAYMENT_EXCEEDS_OUTSTANDING"]);
    expect(s.p3.errors.map((e) => e.code)).toEqual(["UNKNOWN_INVOICE"]);
    // A-2: total 100000 - 40000 received before the cut-over = 60000 outstanding: ties.
    expect(s.i2.status).toBe("valid");
    expect(s.p4.status).toBe("valid");
    const bad = state([
      inv("i2", "A-2", { totalFils: 100000, outstandingFils: 50000 }),
      pay("p4", "A-2", "2025-12-01", 40000),
    ]);
    expect(bad.i2.errors.map((e) => e.code)).toEqual(["PAYMENTS_DO_NOT_MATCH_TOTAL"]);
  });

  it("opening stock for an item that already has stock is refused", () => {
    const s = state([
      row("s1", "opening_stock", {
        sku: "W-9",
        name: "W",
        quantity: 1,
        unitCostFils: 1,
        valueFils: 1,
      }),
      row("s2", "opening_stock", {
        sku: "NEW",
        name: "N",
        quantity: 1,
        unitCostFils: 1,
        valueFils: 1,
      }),
    ]);
    expect(s.s1.errors[0].code).toBe("PRODUCT_HAS_STOCK");
    expect(s.s2.status).toBe("valid");
  });

  it("is a pure function: the same input gives the same answer", () => {
    const rows = [inv("i1", "A-1"), inv("i2", "OLD-1")];
    expect(deriveRowStates(ctx(), rows)).toEqual(deriveRowStates(ctx(), rows));
  });
});

describe("scope, checklist and copy", () => {
  it("historical accepts no file; opening balances accept the trial balance and stock", () => {
    expect(scopeAcceptsFile("historical", "trial_balance")).toBe(false);
    expect(scopeAcceptsFile("opening_balances", "trial_balance")).toBe(true);
    expect(scopeAcceptsFile("opening_balances", "open_invoices")).toBe(false);
    expect(scopeAcceptsFile("balances_ar_ap", "invoice_payments")).toBe(true);
  });

  it("the checklist follows the batch's state and carries copy keys", () => {
    const fresh = buildMigrationChecklist({
      scope: "balances_ar_ap",
      status: "intake",
      uploaded: [],
      filesWithIssues: 0,
      unresolvedRows: 0,
      controlsSigned: false,
      discrepancyCount: 0,
      tieOutOk: null,
      completed: false,
    });
    expect(fresh.map((i) => i.key)).toEqual([...MIGRATION_CHECKLIST_STEPS]);
    expect(fresh.filter((i) => i.done).map((i) => i.key)).toEqual(["intake"]);
    expect(fresh[0].titleKey).toBe("migrationFactory.checklist.intake.title");
    const posted = buildMigrationChecklist({
      scope: "balances_ar_ap",
      status: "posted",
      uploaded: ["trial_balance", "open_invoices"],
      filesWithIssues: 0,
      unresolvedRows: 0,
      controlsSigned: true,
      discrepancyCount: 0,
      tieOutOk: true,
      completed: true,
    });
    expect(posted.every((i) => i.done)).toBe(true);
    const reversed = buildMigrationChecklist({
      scope: "balances_ar_ap",
      status: "reversed",
      uploaded: ["trial_balance"],
      filesWithIssues: 0,
      unresolvedRows: 0,
      controlsSigned: true,
      discrepancyCount: 0,
      tieOutOk: true,
      completed: true,
    });
    expect(reversed.find((i) => i.key === "post")!.done).toBe(false);
  });

  const catalog = (locale: "en" | "ar") =>
    JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, `../../client/src/locales/${locale}/migrationFactory.json`),
        "utf8"
      )
    ) as Record<string, string>;

  it("English and Arabic carry every checklist step, row error, control and file type", () => {
    const en = catalog("en");
    const ar = catalog("ar");
    expect(Object.keys(ar).sort()).toEqual(Object.keys(en).sort());
    const keys = [
      ...MIGRATION_CHECKLIST_STEPS.flatMap((s) => [
        `migrationFactory.checklist.${s}.title`,
        `migrationFactory.checklist.${s}.body`,
      ]),
      ...MIGRATION_ROW_ERROR_CODES.map((c) => `migrationFactory.rowError.${c}`),
      ...MIGRATION_CONTROL_NAMES.map((c) => `migrationFactory.control.${c}`),
      ...MIGRATION_FILE_TYPES.map((t) => `migrationFactory.fileType.${t}`),
    ];
    const missing = keys.filter((k) => !en[k] || !ar[k]);
    expect(missing).toEqual([]);
    for (const [k, v] of Object.entries(ar)) expect(v, k).toMatch(/[؀-ۿ]/);
    for (const [k, v] of Object.entries(en)) expect(v, k).not.toMatch(/[؀-ۿ]/);
  });
});

describe("access rules", () => {
  it("approval is owner-only; building, posting and reversing need ledger.post; reads need reports.read", () => {
    const c = "/companies/c1/migrations";
    expect(resolvePermission("POST", `${c}/b1/approve`)).toEqual(["migration.approve"]);
    for (const [method, path] of [
      ["POST", c],
      ["POST", `${c}/preview`],
      ["PUT", `${c}/b1/files/trial_balance`],
      ["PUT", `${c}/b1/controls`],
      ["POST", `${c}/b1/draft`],
      ["DELETE", `${c}/b1/draft`],
      ["POST", `${c}/b1/post`],
      ["POST", `${c}/b1/reverse`],
      ["POST", `${c}/b1/complete`],
      ["PUT", "/companies/c1/migration-templates"],
      ["DELETE", "/companies/c1/migration-templates/t1"],
    ] as const) {
      expect(resolvePermission(method, path), `${method} ${path}`).toEqual(["ledger.post"]);
    }
    expect(resolvePermission("GET", `${c}/b1`)).toEqual(["reports.read"]);
    expect(resolvePermission("GET", `${c}/b1/files/trial_balance/evidence`)).toEqual([
      "reports.read",
    ]);
    expect(roleHasPermission("owner", "migration.approve")).toBe(true);
    for (const role of ["admin", "accountant", "bookkeeper", "approver", "employee", "viewer"]) {
      expect(roleHasPermission(role, "migration.approve"), role).toBe(false);
    }
  });
});

describe("B3 migration approver: firm staff route", () => {
  const none = {
    hasFirmRole: false,
    isPlatformAdmin: false,
    isFirmMember: false,
    hasAssignment: false,
    hasFirmGrant: false,
  };
  it("a client user has no firm route", () => {
    expect(firmStaffRoute(none)).toBeNull();
  });
  it.each([
    ["hasFirmRole", "firm_role"],
    ["isPlatformAdmin", "platform_admin"],
    ["isFirmMember", "firm_member"],
    ["hasAssignment", "staff_assignment"],
    ["hasFirmGrant", "firm_grant"],
  ] as const)("%s marks the user as firm staff", (flag, route) => {
    expect(firmStaffRoute({ ...none, [flag]: true })).toBe(route);
  });
});
