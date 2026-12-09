import { describe, expect, it } from "vitest";
import {
  IMPORT_RECOVERY_MIRROR_OFF_CODE,
  assertImportRecoveryWithinImportVat,
  calculateVatWorkpaperTotals,
  importRecoveryMirrorWarning,
  mapVatWorkpaperRowToBox,
} from "../../server/services/firm-vat-workspace.service";

const base = {
  vat201Box: null,
  emirate: null,
  taxableAmount: "0",
  vatAmount: "0",
  adjustmentAmount: "0",
  status: "approved",
};
const doc = "11111111-1111-4111-8111-111111111111";
const pulledImport = (over: Record<string, unknown> = {}) => ({
  ...base,
  rowCategory: "import",
  taxableAmount: "10000",
  vatAmount: "500",
  sourceMethod: "generated",
  sourceDocumentId: doc,
  ...over,
});
const partner = (over: Record<string, unknown> = {}) => ({
  ...base,
  rowCategory: "reverse_charge_input",
  taxableAmount: "10000",
  vatAmount: "500",
  sourceMethod: "generated",
  sourceDocumentId: doc,
  ...over,
});

describe("T-2012 pulled import pair", () => {
  it("both approved: Box 6 and Box 10 count once, no mirror", () => {
    const t = calculateVatWorkpaperTotals([pulledImport(), partner()] as never);
    expect(t.box6ImportsVat).toBe(500);
    expect(t.box10ReverseChargeVat).toBe(500);
    expect(t.box13RecoverableTax).toBe(500);
  });

  it("import excluded, recovery approved: the recovery is not counted", () => {
    const t = calculateVatWorkpaperTotals([
      pulledImport({ status: "excluded" }),
      partner(),
    ] as never);
    expect(t.box6ImportsVat).toBe(0);
    expect(t.box10ReverseChargeVat).toBe(0);
    expect(t.box13RecoverableTax).toBe(0);
  });

  it("recovery excluded, import approved: Box 6 counts, nothing recovered, no mirror", () => {
    const t = calculateVatWorkpaperTotals([
      pulledImport(),
      partner({ status: "excluded" }),
    ] as never);
    expect(t.box6ImportsVat).toBe(500);
    expect(t.box10ReverseChargeVat).toBe(0);
    expect(t.box13RecoverableTax).toBe(0);
  });

  it("a generated reverse-charge bill with no import partner still counts", () => {
    const t = calculateVatWorkpaperTotals([partner({ sourceDocumentId: "other" })] as never);
    expect(t.box10ReverseChargeVat).toBe(500);
  });

  describe("explicit recovery row keeps the T-2010 rule (mirror off)", () => {
    const imp = (vat: string) => ({
      ...base,
      rowCategory: "import",
      taxableAmount: "10000",
      vatAmount: vat,
    });
    const rec = (vat: string) => ({
      ...base,
      rowCategory: "import_recovery",
      taxableAmount: "6000",
      vatAmount: vat,
    });

    it("nil recovery row: import 500 + recovery 0 gives Box 13 of 0", () => {
      expect(calculateVatWorkpaperTotals([imp("500"), rec("0")] as never).box13RecoverableTax).toBe(
        0
      );
    });

    it("one pro-rata row 600 over imports 500 + 400 + 300 gives Box 13 of 600", () => {
      const rows = [imp("500"), imp("400"), imp("300"), rec("600")];
      expect(calculateVatWorkpaperTotals(rows as never).box13RecoverableTax).toBe(600);
    });

    it("single import 500 + recovery 300 gives 300", () => {
      expect(
        calculateVatWorkpaperTotals([imp("500"), rec("300")] as never).box13RecoverableTax
      ).toBe(300);
    });

    it("no explicit row: the mirror still covers every manual import", () => {
      expect(
        calculateVatWorkpaperTotals([imp("500"), imp("400")] as never).box13RecoverableTax
      ).toBe(900);
    });

    it("warns only with an approved explicit row and more than one manual import", () => {
      expect(importRecoveryMirrorWarning([imp("500"), imp("400"), rec("600")] as never)?.code).toBe(
        "IMPORT_RECOVERY_MIRROR_OFF"
      );
      expect(importRecoveryMirrorWarning([imp("500"), rec("300")] as never)).toBeNull();
      expect(importRecoveryMirrorWarning([imp("500"), imp("400")] as never)).toBeNull();
      expect(
        importRecoveryMirrorWarning([
          imp("500"),
          imp("400"),
          { ...rec("600"), status: "draft" },
        ] as never)
      ).toBeNull();
    });
  });
});

describe("T-2012 cap", () => {
  it("an excluded generated partner leaves the import's headroom to a manual recovery", () => {
    const manual = { ...base, rowCategory: "import_recovery", vatAmount: "300" };
    expect(() =>
      assertImportRecoveryWithinImportVat([
        pulledImport(),
        partner({ status: "excluded" }),
        manual,
      ] as never)
    ).not.toThrow();
    expect(() =>
      assertImportRecoveryWithinImportVat([pulledImport(), partner(), manual] as never)
    ).toThrow();
  });

  it("a generated partner above its own import VAT is refused; RC bills without import are not", () => {
    expect(() =>
      assertImportRecoveryWithinImportVat([pulledImport(), partner({ vatAmount: "600" })] as never)
    ).toThrow();
    expect(() =>
      assertImportRecoveryWithinImportVat([
        pulledImport({ status: "excluded" }),
        partner({ vatAmount: "600" }),
      ] as never)
    ).not.toThrow();
    expect(() =>
      assertImportRecoveryWithinImportVat([
        partner({ sourceDocumentId: "svc", vatAmount: "600" }),
      ] as never)
    ).not.toThrow();
  });
});

describe("T-2022 mirror warning", () => {
  const recoveryRow = {
    ...base,
    rowCategory: "import_recovery",
    sourceMethod: "manual",
    taxableAmount: "2000",
    vatAmount: "100",
  };
  const manualImport = {
    ...base,
    rowCategory: "import",
    taxableAmount: "10000",
    vatAmount: "500",
  };
  const importAdjustment = (over: Record<string, unknown> = {}) => ({
    ...base,
    rowCategory: "import_adjustment",
    vatAmount: "50",
    ...over,
  });

  it("warns when an approved import and an approved import_adjustment both feed the mirror", () => {
    const rows = [recoveryRow, manualImport, importAdjustment()];

    const warning = importRecoveryMirrorWarning(rows as never);

    expect(warning).not.toBeNull();
    expect(warning?.code).toBe(IMPORT_RECOVERY_MIRROR_OFF_CODE);
    expect(calculateVatWorkpaperTotals(rows as never).box13RecoverableTax).toBe(100);
  });

  it("warns for an approved import plus a manual_adjustment to box6ImportsVat", () => {
    const rows = [
      recoveryRow,
      manualImport,
      {
        ...base,
        rowCategory: "manual_adjustment",
        vat201Box: "box6ImportsVat",
        adjustmentAmount: "50",
        auditReason: "test",
      },
    ];

    const warning = importRecoveryMirrorWarning(rows as never);

    expect(warning).not.toBeNull();
    expect(warning?.code).toBe(IMPORT_RECOVERY_MIRROR_OFF_CODE);
  });

  it("warns for an approved import plus a manual_adjustment to box7ImportsAdjVat", () => {
    const rows = [
      recoveryRow,
      manualImport,
      {
        ...base,
        rowCategory: "manual_adjustment",
        vat201Box: "box7ImportsAdjVat",
        adjustmentAmount: "50",
        auditReason: "test",
      },
    ];

    const warning = importRecoveryMirrorWarning(rows as never);

    expect(warning).not.toBeNull();
    expect(warning?.code).toBe(IMPORT_RECOVERY_MIRROR_OFF_CODE);
  });

  it("returns null when only one approved import feeds the mirror", () => {
    const rows = [recoveryRow, manualImport];

    const warning = importRecoveryMirrorWarning(rows as never);

    expect(warning).toBeNull();
  });

  it("returns null when only one approved import_adjustment feeds the mirror", () => {
    const rows = [recoveryRow, importAdjustment()];

    const warning = importRecoveryMirrorWarning(rows as never);

    expect(warning).toBeNull();
  });

  it("returns null when the second mirror contribution is still draft", () => {
    const rows = [recoveryRow, manualImport, importAdjustment({ status: "draft" })];

    const warning = importRecoveryMirrorWarning(rows as never);

    expect(warning).toBeNull();
  });

  it("skips a paired pulled import so one remaining import_adjustment returns null", () => {
    const rows = [recoveryRow, pulledImport(), partner(), importAdjustment()];

    const warning = importRecoveryMirrorWarning(rows as never);

    expect(warning).toBeNull();
  });

  it("returns null when no approved recovery row is present", () => {
    const rows = [manualImport, importAdjustment()];

    const warning = importRecoveryMirrorWarning(rows as never);

    expect(warning).toBeNull();
  });
});

describe("T-2022 mirror warning drift matrix", () => {
  const recovery = {
    ...base,
    rowCategory: "import_recovery",
    sourceMethod: "manual",
    taxableAmount: "2000",
    vatAmount: "100",
  };
  const manualImport = {
    ...base,
    rowCategory: "import",
    sourceMethod: "manual",
    taxableAmount: "10000",
    vatAmount: "500",
  };
  const generatedImportRecovery = {
    ...base,
    rowCategory: "import_recovery",
    sourceMethod: "generated",
    sourceDocumentId: doc,
    taxableAmount: "10000",
    vatAmount: "500",
  };

  const cases: Array<{
    name: string;
    extra: Array<Record<string, unknown>>;
    counts: boolean;
  }> = [
    {
      name: "approved import_adjustment with vatAmount 50 and vat201Box null counts",
      extra: [
        {
          ...base,
          rowCategory: "import_adjustment",
          status: "approved",
          vatAmount: "50",
          vat201Box: null,
        },
      ],
      counts: true,
    },
    {
      name: "approved manual_adjustment targeting box6ImportsVat counts",
      extra: [
        {
          ...base,
          rowCategory: "manual_adjustment",
          status: "approved",
          vat201Box: "box6ImportsVat",
          adjustmentAmount: "50",
          auditReason: "test",
        },
      ],
      counts: true,
    },
    {
      name: "approved manual_adjustment targeting box7ImportsAdjVat counts",
      extra: [
        {
          ...base,
          rowCategory: "manual_adjustment",
          status: "approved",
          vat201Box: "box7ImportsAdjVat",
          adjustmentAmount: "50",
          auditReason: "test",
        },
      ],
      counts: true,
    },
    {
      // mapVatWorkpaperRowToBox accepts "box6ImportsAmount" (does not throw), but
      // importRecoveryMirrorWarning only counts the VAT boxes (box6ImportsVat / box7ImportsAdjVat).
      name: "approved manual_adjustment targeting box6ImportsAmount does not count",
      extra: [
        {
          ...base,
          rowCategory: "manual_adjustment",
          status: "approved",
          vat201Box: "box6ImportsAmount",
          adjustmentAmount: "50",
          auditReason: "test",
        },
      ],
      counts: false,
    },
    {
      // mapVatWorkpaperRowToBox throws ValidationError when vat201Box is null, so it is not counted.
      name: "approved manual_adjustment with vat201Box null does not count",
      extra: [
        {
          ...base,
          rowCategory: "manual_adjustment",
          status: "approved",
          vat201Box: null,
          adjustmentAmount: "50",
          auditReason: "test",
        },
      ],
      counts: false,
    },
    {
      name: "draft import_adjustment does not count",
      extra: [
        {
          ...base,
          rowCategory: "import_adjustment",
          status: "draft",
          vatAmount: "50",
          vat201Box: null,
        },
      ],
      counts: false,
    },
    {
      name: "paired generated import with approved generated import_recovery does not count",
      extra: [pulledImport(), generatedImportRecovery],
      counts: false,
    },
    {
      name: "generated import_adjustment sharing a paired doc still counts (never paired)",
      extra: [
        pulledImport(),
        generatedImportRecovery,
        {
          ...base,
          rowCategory: "import_adjustment",
          status: "approved",
          vatAmount: "50",
          vat201Box: null,
          sourceMethod: "generated",
          sourceDocumentId: doc,
        },
      ],
      counts: true,
    },
  ];

  it.each(cases)("$name", ({ extra, counts }) => {
    const warning = importRecoveryMirrorWarning([recovery, manualImport, ...extra] as never);
    if (counts) {
      expect(warning).not.toBeNull();
      expect(warning?.code).toBe(IMPORT_RECOVERY_MIRROR_OFF_CODE);
    } else {
      expect(warning).toBeNull();
    }
  });

  it("paired import with generated import_recovery and explicit recovery gives null", () => {
    expect(
      importRecoveryMirrorWarning([recovery, pulledImport(), generatedImportRecovery] as never)
    ).toBeNull();
  });

  it("mapVatWorkpaperRowToBox accepts box6ImportsAmount and throws on null vat201Box", () => {
    // Confirms why the two negative manual_adjustment matrix cases above do not count:
    // box6ImportsAmount maps cleanly (non-VAT box), while null throws in mapping.
    expect(
      mapVatWorkpaperRowToBox({
        rowCategory: "manual_adjustment",
        vat201Box: "box6ImportsAmount",
      })
    ).toBe("box6ImportsAmount");
    expect(() =>
      mapVatWorkpaperRowToBox({
        rowCategory: "manual_adjustment",
        vat201Box: null,
      })
    ).toThrow();
  });
});
