# UAE PDPL and data residency statement (DRAFT, W5-E / R17-25)

Status: **draft for legal review — not published, not a compliance claim.**

## Scope

Federal Decree-Law No. 45 of 2021 on the Protection of Personal Data (PDPL) and, for
financial records, the FTA record-keeping rules (five-year retention).

## What the product does today

- Personal data categories and processors: see `data-map.md`.
- Access control: company-scoped roles (`shared/permissions.ts`), optional TOTP MFA with
  company policy, step-up for sensitive actions.
- Security of processing: TLS in production, AES-256-GCM for stored secrets and backups,
  bcrypt passwords, hash-chained append-only audit log (`audit-log.md`).
- Retention: financial records are retained for five years (FTA); companies are soft
  deleted.
- Breach handling: `incident-response.md`.

## AI processors (OpenAI, Anthropic)

- Processors: OpenAI and Anthropic (both US-based; transfer basis to be recorded, see open item 1).
  Chat-style features use OpenAI unless `AI_PROVIDER=anthropic` is set or only `ANTHROPIC_API_KEY`
  is configured, in which case Anthropic serves them. OCR prefers Anthropic (PDFs require it) and
  falls back to OpenAI.
- Sent: text prompts for the assistant, categorisation, anomaly review, AI GL queue, receipt
  classifier and OCR text; and receipt/bill images and PDFs for vision OCR.
- Masking: customer and vendor names, UAE TRNs, IBANs, email addresses, phone numbers and
  card-like numbers are replaced with placeholders in text before it leaves the server and are
  restored in the reply. **Masking is on by default**; only `AI_REDACT_PII=false` turns it off
  and the server then logs a boot warning.
- Limit: images and PDFs cannot be text-masked, so uploaded documents sent to OCR are disclosed
  to the configured OCR provider in full.

## Open items before this statement can be published (EXTERNAL)

1. Confirm the hosting, database and object-storage regions per environment and whether
   data leaves the UAE; record the transfer basis for each processor outside the UAE.
2. Data processing agreements with each processor in `data-map.md`.
3. Data-subject request procedure (access, correction, erasure where FTA retention allows)
   with an owner and response times.
4. Records of processing activities and a DPO / privacy contact.
5. Counsel review of this draft.
