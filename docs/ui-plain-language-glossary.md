# UI Plain-Language Glossary (English + Arabic)

Use this glossary for small-business, owner, and freelancer UI copy in **Ticked** (never rename the
product brand). Accountant-facing screens (Journal, Trial Balance, General Ledger, Chart of Accounts,
Month-End Close, and `/firm/*`) may retain formal accounting terms as noted in the last column.

## Term mapping

| Accounting / jargon term      | Plain English (SME UI)                                                 | Plain Arabic (SME UI)                                                 | Keep for accountants?                                                                                                          |
| ----------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Ledger / GL                   | Your books                                                             | دفاترك (أو «الدفاتر»)                                                 | Yes — keep _General ledger_ / _دفتر الأستاذ العام_ on GL, Trial Balance, and accountant pack exports.                          |
| Ties to GL                    | Matches your books _(neg: Does not match your books)_                  | يطابق دفاترك _(شارة: مطابق لدفاترك / لا يطابق دفاترك)_                | Yes — keep GL account code reconciliation (e.g. 1040 / 2010) in tooltips, drill-downs, and close workpapers.                   |
| Vendor vs Supplier            | **Supplier** _(Supplier bill, Supplier credit)_                        | **المورد** _(فاتورة مورد، رصيد مورد)_                                 | No — use _Supplier_ / _المورد_ everywhere (see note below).                                                                    |
| DPO _(e.g. `DPO N days`)_     | You pay suppliers in about N days                                      | تدفع للموردين خلال N يومًا تقريبًا                                    | Yes — _DPO_ may stay in accountant ratio tables or tooltips alongside the plain wording.                                       |
| NBV                           | Net book value                                                         | صافي القيمة الدفترية                                                  | Yes — spell out _Net book value_ / _صافي القيمة الدفترية_ everywhere; bare _NBV_ only in tight export columns.                 |
| A/R _(AR, Receivables)_       | Owed to you _(or: Customers owe you)_                                  | مستحق لك _(أو: مستحق لك من العملاء)_                                  | Yes — keep _Accounts receivable_ / _الذمم المدينة_ on Balance Sheet, CoA, aging reports, and firm screens.                     |
| A/P _(AP, Payables)_          | You owe _(or: Owed to suppliers)_                                      | مستحق عليك _(أو: مستحق عليك للموردين)_                                | Yes — keep _Accounts payable_ / _الذمم الدائنة_ on Balance Sheet, CoA, aging reports, and firm screens.                        |
| Double-entry                  | _(Drop it)_ — describe the outcome (e.g. _your books_, _manual entry_) | _(احذفها)_ — استخدم _دفاترك_ أو _قيد يدوي_                            | Optional — omit in SME UI; acceptable only in accountant-facing product specs if needed.                                       |
| Contra account                | Account                                                                | الحساب                                                                | No in bank-matching forms (_Account_ / _الحساب_). Keep _Contra account_ / _حساب مقابل_ only for CoA contra-asset/revenue docs. |
| Variance                      | Over / under _(or: Difference)_                                        | أعلى / أقل _(أو: الفرق؛ وللبنود: أعلى من الموازنة / أقل من الموازنة)_ | Yes — _Variance_ / _الانحراف_ may stay in accountant budget analysis and firm trial-balance variance views.                    |
| Dr/Cr                         | Show accounting entry _(hide debit/credit behind a toggle)_            | عرض القيد المحاسبي _(تُخفى أعمدة مدين/دائن خلف هذا الخيار)_           | Yes — keep _Debit / Credit_ (_مدين / دائن_) on Journal Entries, Trial Balance, CoA, GL, and bank CSV column mapping.           |
| Journal entry _(on SME docs)_ | Accounting entry                                                       | قيد محاسبي                                                            | Yes — keep _Journal entry_ / _قيد يومية_ on the Accounting → Journal screen and audit/GL reports.                              |
| Control account               | System account _(updated automatically by its module)_                 | حساب نظامي _(يُحدَّث تلقائيًا من وحدته)_                              | Yes — keep _Control account_ / _حساب مراقبة_ in CoA locks, close checks, and accountant errors.                                |
| Unreconciled _(bank lines)_   | Unmatched                                                              | غير مطابق                                                             | Yes — keep _Reconciled_ / _التسوية البنكية_ on the formal reconciliation statement and month-end close.                        |
| Net AR less AP                | Owed to you minus what you owe                                         | المستحق لك ناقص ما عليك                                               | Yes — keep the formula in accountant working papers; SME cards use the plain wording.                                          |
| Gross expense debits          | Expenses before credits and refunds                                    | المصروفات قبل الخصومات والمستردات                                     | Yes — keep on Reports comparison rows; label stays as the basis caption, not a total.                                          |
| Cash leg at this rate         | Amount in bank currency                                                | المبلغ بعملة البنك                                                    | No — use the plain wording in bank reconciliation dialogs; keep every FX figure shown.                                         |

## Conventions

- **Supplier over Vendor:** Across `client/src/locales/en/*.json`, _Supplier_ is already the dominant
  term (~115+ occurrences vs ~45–55 for _Vendor_), used in main navigation (`shell.nav.suppliers`),
  purchases (`purchases.json`), contacts (`forms.contact.roleSupplier`), customer portal
  (`portal.json`), e-invoicing (`einvoicing.json`), and `serverErrors.json`. Standardise UI copy on
  **Supplier** (leaving _vendor_ only when referring to third-party software vendors in marketing
  comparisons). Arabic catalogs already use a single term: **المورد / مورد** (pl. **الموردون / الموردين**).
- **Arabic consistency:** Ground new copy in existing `client/src/locales/ar/*.json` terms
  (`دفاترك`, `صافي القيمة الدفترية`, `المورد`, `الفرق`, `غير مطابق`, `قيد محاسبي`). Use standard
  tanween order (fathatan before alif: `يومًا`, `تقريبًا`, not `يوماً`).
- **Progressive disclosure:** Keep SME cards, buttons, and empty states jargon-free; reveal
  accountant details (Dr/Cr lines, GL account codes, control-account tie-outs) behind an explicit
  toggle or drill-down.
- **Brand:** Always refer to the product as **Ticked** (via `[[brand]]` in catalogs where supported).
