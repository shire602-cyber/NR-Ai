# PINT AE 1.0.5 release delta (T-195a)

Docs only. Nothing from the release is vendored yet; the bundle in
`server/assets/einvoice/schematron/2026.5/` is still PINT AE Billing 1.0.4
(`PINT_AE_SCHEMATRON_VERSION = "2026.5"` in `server/services/einvoice/validate.ts`, and
`server/assets/einvoice/NOTICE`).

## Release facts (what was read)

| Item                   | Value                                                                                                                                                                                                                 |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Release                | PINT AE Billing 1.0.5, status Final, released 2026-11-17, built on PINT General 1.1.4 (release notes)                                                                                                                 |
| Mandatory date         | 03/12/2026 (3 December 2026) for PINT BIS Billing AE, PINT BIS Self-Billing AE and TDD AE 1.0.5; publishing date 17/11/2026 (OpenPeppol post-award page). The release notes page states no mandatory date.            |
| Release folder         | `2026.11` (phive-rules `pint-ae` holds `2026.3`, `2026.5`, `2026.11`; `2026.11` has `billing` and `selfbilling`)                                                                                                      |
| Source repository      | `phax/phive-rules`, path `phive-rules-peppol-pint/src/main/resources/external/schematron/pint-ae/2026.11/billing`                                                                                                     |
| Commit                 | `0b0a45a5b6d42a517c9c10f7970bd49407280b2f` (2026-11-17, "Updated to PINT AE 1.0.5 rules"), the latest commit touching the `2026.11` folder. Repository head when checked: `1916fda95793dbf464315aac748a722b4015c021`. |
| Folder = 1.0.5 mapping | Inferred from the commit message and its date matching the release date; the folder itself was not seen labelled 1.0.5.                                                                                               |

Sources: <https://docs.peppol.eu/poac/ae/v1.0.5/pint-ae/specialized-release-notes/>,
<https://peppol.org/documentation/technical-documentation/post-award-documentation>, and the
GitHub contents API for `phax/phive-rules`. Spec home: <https://docs.peppol.eu/poac/ae/v1.0.5/>.
The official OpenPEPPOL repository was not searched.

## Artefact URLs (not downloaded; vendor only after the code changes below are scoped)

Pinned to the commit above:

- <https://raw.githubusercontent.com/phax/phive-rules/0b0a45a5b6d42a517c9c10f7970bd49407280b2f/phive-rules-peppol-pint/src/main/resources/external/schematron/pint-ae/2026.11/billing/PINT-UBL-validation-preprocessed.xslt> (222759 bytes)
- <https://raw.githubusercontent.com/phax/phive-rules/0b0a45a5b6d42a517c9c10f7970bd49407280b2f/phive-rules-peppol-pint/src/main/resources/external/schematron/pint-ae/2026.11/billing/PINT-jurisdiction-aligned-rules.xslt> (178737 bytes)

The `billing` folder lists only these two `.xslt` files; the `.sef.json` files are built
locally (`node scripts/validate-ubl.mjs --compile`, see the NOTICE update procedure).

## Rule delta (from the 1.0.5 release notes; "Change n" is the notes' own numbering)

"Our file" is checked against `server/services/einvoice/pint-ae-rules.ts` (TS preflight rules),
`pint-ae-codes.ts` (code lists) and the UBL generator in `server/services/einvoice.service.ts`.
Replacing the vendored schematron picks up rule logic; only the TS preflight, code lists and
generator can need edits.

| Rule id                                  | Change                                                                                                                                                              | Our affected file                                                                                                                                                                                                                                                    |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| aligned-ibrp-ae-06 (doc-level allowance) | Change 8: test `= 0` becomes `> 0`; message "MUST be zero" becomes "MUST be greater than zero" for Reverse charge allowances. Examples change the rate from 0 to 5. | Generator: document-level `cac:AllowanceCharge` uses `taxCategory(..., g.category, g.rate)`, and for AE the group rate is forced to 0 (percent `0.00`). Likely needs a code change; confirm the tested element in the 2026.11 XSLT first. Not in `pint-ae-rules.ts`. |
| aligned-ibrp-ae-07 (doc-level charge)    | Change 8: same as ae-06 for charges.                                                                                                                                | Generator emits no document-level charge (allowances only, `ChargeIndicator=false`); none today.                                                                                                                                                                     |
| aligned-ibrp-ae-09-ae                    | Category tax amount stays zero (notes, under Change 8).                                                                                                             | Already in `pint-ae-rules.ts`; none.                                                                                                                                                                                                                                 |
| ibr-128-ae, ibr-143-ae, ibr-144-ae       | Change 2: merged into one rule, context `cac:PostalAddress \| cac:Delivery/cac:DeliveryLocation/cac:Address`; subdivision checked on all four addresses.            | `pint-ae-rules.ts` checks seller and buyer PostalAddress, and ibr-152 covers deliver-to. Review: add the delivery-location address subdivision check.                                                                                                                |
| ibr-149-ae                               | Change 3: tests `cac:PartyLegalEntity/cbc:CompanyID` instead of `cac:PartyTaxScheme/cbc:CompanyID`; exemption regex `^[19][0-9]{9}$`.                               | Not in `pint-ae-rules.ts`. Generator emits PartyTaxScheme from the TRN and PartyLegalEntity CompanyID only when `legalId` is set; a party with a TRN but no `legalId` may now fail. Review.                                                                          |
| ibr-122-ae                               | Change 5: "Z" removed from accepted categories for codes 480 and 81.                                                                                                | Not in `pint-ae-rules.ts`; none unless a 480/81 document carries Z lines.                                                                                                                                                                                            |
| ibr-186-ae                               | Change 6: no longer requires BTAE-17.                                                                                                                               | Not in `pint-ae-rules.ts`; none.                                                                                                                                                                                                                                     |
| ibr-185-ae                               | Change 6: removed.                                                                                                                                                  | Not in `pint-ae-rules.ts`; none.                                                                                                                                                                                                                                     |
| ibr-006-ae                               | Change 7: accepts `DL8.48.8.3` (AE-GoodsType, "Metal Scrap Trading").                                                                                               | `RCM_GOODS_TYPE_CODES` in `pint-ae-codes.ts` lacks `DL8.48.8.3`; used by `pint-ae-rules.ts` and `einvoice.service.ts`. Code change needed. Mirrors: `shared/vat-classification.ts` (~L212), `shared/schema/inventory.ts` L54.                                        |
| AETaxCat code list                       | Change 4: Standard rate additional VAT identifier changes from Greek capital Nu (U+039D) to Latin capital N (U+004E).                                               | Repo uses Latin `"N"` (`UblCategory`, ibr-139-ae list); a grep for U+039D in `server`, `shared`, `client/src` found nothing. None.                                                                                                                                   |
| ibr-108-ae                               | Change 32: category 'N' added to the required tax category list.                                                                                                    | Not in `pint-ae-rules.ts`; none.                                                                                                                                                                                                                                     |
| ibr-123-ae                               | Change 14: exactly one Line VAT information for every type code except 480 and 81.                                                                                  | `pint-ae-rules.ts` requires exactly one ClassifiedTaxCategory on every line with no 480/81 exception. Review for type 480/81.                                                                                                                                        |
| ibr-145-ae                               | Change 14: checks `cac:Item/cac:ClassifiedTaxCategory/cbc:ID`.                                                                                                      | `pint-ae-rules.ts` uses `lineCategory(l)`; confirm it reads that path. Likely none.                                                                                                                                                                                  |
| ibr-132-ae                               | Change 15: context adds `cac:TaxRepresentativeParty` and `cac:SellerSupplierParty/cac:Party/cac:PartyIdentification/cbc:ID`; message tweak (Change 31).             | `pint-ae-rules.ts` checks seller and buyer PartyTaxScheme only. Low risk; generator emits neither extra party.                                                                                                                                                       |
| ibr-168-ae, ibr-169-ae                   | Change 13: test uses `cac:TaxCategory/cbc:TaxExemptionReasonCode`.                                                                                                  | Not in `pint-ae-rules.ts`; generator emits the reason code in `taxCategory` for E, O, AE. None expected.                                                                                                                                                             |
| aligned-ibrp-s-08, ibr-102-ae            | Change 16: adds `../cbc:TaxableAmount castable as xs:decimal`.                                                                                                      | Not in `pint-ae-rules.ts`; generator always emits a decimal TaxableAmount. None.                                                                                                                                                                                     |
| ibr-198-ae                               | Change 17: added, `count(cac:DiscrepancyResponse/cbc:ResponseCode) <= 1`.                                                                                           | Not in `pint-ae-rules.ts`; verify the generator emits at most one response code. None expected.                                                                                                                                                                      |
| ibr-183-ae                               | Changes 18, 20: removes `CL`; exemption now covers `9900000098` and `9900000099`.                                                                                   | `LEGAL_ID_TYPES` in `pint-ae-codes.ts` is TL, EID, PAS, CD (no CL). None.                                                                                                                                                                                            |
| ibr-177-ae                               | Change 19: applies to every document, not only Disclosed agent billing.                                                                                             | Not in `pint-ae-rules.ts`; rule content not read, impact unknown. Check after vendoring.                                                                                                                                                                             |
| ibr-180-ae, ibr-101-ae                   | Change 20: exempt `9900000098` and `9900000099`.                                                                                                                    | Not in `pint-ae-rules.ts`; none.                                                                                                                                                                                                                                     |
| ibr-147-ae, ibr-131-ae, ibr-146-ae       | Change 24: exact decimal arithmetic with 0.02 tolerance via `u:slack`.                                                                                              | ibr-147-ae is in `pint-ae-rules.ts` (integer fils arithmetic); review tolerance. ibr-131/146 absent.                                                                                                                                                                 |
| ibr-010-ae, ibr-012-ae                   | Change 25: uses `every $id ... satisfies`.                                                                                                                          | Generator enforces the passport issuing country (`einvoice.service.ts` ~L1052, L1064); none.                                                                                                                                                                         |
| Message-only rules                       | Changes 1, 12, 29, 30, 31 (ibr-005, 160, 152, 127, 191, 178 and many more; full list in Change 31 of the notes): wording only.                                      | Messages in `pint-ae-rules.ts` for ibr-127, 152, 191 etc. may differ in wording; no logic change.                                                                                                                                                                    |
| Text fixes                               | Change 32: "Certain financial services", AE-TransType description, code 480 description sentence removed.                                                           | None.                                                                                                                                                                                                                                                                |

## Code changes needed (to ticket separately; none made here)

1. Add `DL8.48.8.3` to `RCM_GOODS_TYPE_CODES` (`server/services/einvoice/pint-ae-codes.ts`), with
   the `shared/vat-classification.ts` mirror and its alignment test.
2. Reverse-charge (AE) document-level allowance: aligned-ibrp-ae-06 now wants a value `> 0` (the
   notes' examples use rate 5); the generator writes rate 0. Confirm the tested element in the
   XSLT, then adjust the generator.
3. Review ibr-149-ae (PartyLegalEntity CompanyID), ibr-123-ae (480/81 exception) and the
   delivery-address subdivision check against the 2026.11 XSLT.
4. Vendor the two XSLT files into a new `schematron/2026.11/` folder, compile the `.sef.json`,
   update `PINT_AE_SCHEMATRON_VERSION` and `server/assets/einvoice/NOTICE`, and run
   `npx vitest run tests/unit/einvoice-pint-ae.test.ts`. Mandatory date: 3 December 2026.

## Not verified

- The release notes were read through a summarising fetch; only the rule ids and changes listed
  above were relied on. Rule text inside the XSLT files was not read.
- The official OpenPEPPOL repository was not checked, and neither the release notes nor the
  post-award page links to schematron files.
- The `selfbilling` folder was not compared; it is a separate bundle.
