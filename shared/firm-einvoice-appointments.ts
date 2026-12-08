/**
 * The firm's e-invoicing appointment tracker: the stage vocabulary, the row the endpoint returns
 * and the pure helpers the page and its CSV export share. Plain data and functions only (no
 * drizzle, no zod), so the browser can import it.
 *
 * Every NR client company has to appoint an accredited service provider on EmaraTax before the
 * deadline below. The tracker never carries a TRN or TIN value: only whether one is stored.
 */

/** Last day on which a company may still appoint its provider (UAE e-invoicing, 2027-03-31). */
export const EINVOICE_APPOINTMENT_DEADLINE = "2027-03-31";

/**
 * Display and sort order, earliest first.
 *
 * The stage is the furthest milestone the company has reached; the first four fields are the
 * only inputs (see `deriveAppointmentStage`, also written up in docs/einvoicing-providers.md):
 *   verified          the chosen partner reports the company's legal entity active
 *   client_confirmed  the client confirmed the appointment (own confirmation with its audit
 *                     evidence, or the approver ticked Done on the link)
 *   link_sent         an approver link was sent and is still open or has expired unused
 *   identity_missing  nothing sent yet and the seller identity is incomplete (no link can be
 *                     created without a TIN, so this blocks the first step)
 *   not_started       nothing sent yet and the identity is complete
 */
export const APPOINTMENT_STAGES = [
  "not_started",
  "identity_missing",
  "link_sent",
  "client_confirmed",
  "verified",
] as const;
export type AppointmentStage = (typeof APPOINTMENT_STAGES)[number];

export type ApproverLinkSummaryState = "none" | "active" | "expired" | "done";

/** The legal-entity status a partner reports (einvoice_legal_entities.status), or none. */
export type PartnerEntityStatus = "reserved" | "pending" | "active" | "inactive" | null;

export interface AppointmentStageInput {
  /** The partner reports the company's current legal entity as active. */
  partnerVerified: boolean;
  /** The client confirmed (own confirmation with evidence, or the approver link was completed). */
  clientConfirmed: boolean;
  linkState: ApproverLinkSummaryState;
  /** The partner holds a reserved or pending legal entity for the company (onboarding began). */
  partnerOnboarding: boolean;
  identityComplete: boolean;
}

export function deriveAppointmentStage(input: AppointmentStageInput): AppointmentStage {
  if (input.partnerVerified) return "verified";
  if (input.clientConfirmed || input.linkState === "done") return "client_confirmed";
  if (input.linkState === "active" || input.linkState === "expired" || input.partnerOnboarding)
    return "link_sent";
  return input.identityComplete ? "not_started" : "identity_missing";
}

export interface EInvoiceAppointmentRow {
  companyId: string;
  name: string;
  /** Whether a VAT TRN is stored. The number itself never leaves the server. */
  hasVatTrn: boolean;
  identityComplete: boolean;
  /** Keys of the identity fields still missing (the tax-ready field keys). */
  identityMissing: string[];
  /** The stored partner id, or null. */
  partner: string | null;
  partnerName: string | null;
  linkState: ApproverLinkSummaryState;
  /** Expiry of the open (or expired) link, ISO. */
  linkExpiresAt: string | null;
  /** When the client confirmed the appointment (own confirmation, else the link completion). */
  clientConfirmedAt: string | null;
  partnerStatus: PartnerEntityStatus;
  /** When the partner activated the legal entity, ISO (only when verified). */
  partnerVerifiedAt: string | null;
  stage: AppointmentStage;
  /** Sales invoices issued (not draft or void) in the last 12 months. */
  invoices12m: number;
  /** Supplier bills received (not draft, rejected or void) in the last 12 months. */
  bills12m: number;
  /** E-invoice documents in the current subscription year; null without the e-invoicing package. */
  einvoiceDocsThisYear: number | null;
}

export interface EInvoiceAppointmentsResponse {
  deadline: string;
  generatedAt: string;
  rows: EInvoiceAppointmentRow[];
}

/** Whole days from `now` to the deadline day (negative once it has passed). */
export function daysToAppointmentDeadline(now: Date = new Date()): number {
  const [y, m, d] = EINVOICE_APPOINTMENT_DEADLINE.split("-").map(Number);
  const end = Date.UTC(y, m - 1, d);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((end - today) / 86_400_000);
}

export function stageCounts(
  rows: ReadonlyArray<Pick<EInvoiceAppointmentRow, "stage">>
): Record<AppointmentStage, number> {
  const out = Object.fromEntries(APPOINTMENT_STAGES.map((s) => [s, 0])) as Record<
    AppointmentStage,
    number
  >;
  for (const r of rows) out[r.stage] += 1;
  return out;
}

export function compareAppointmentRows(
  a: Pick<EInvoiceAppointmentRow, "stage" | "name">,
  b: Pick<EInvoiceAppointmentRow, "stage" | "name">,
  direction: "asc" | "desc" = "asc"
): number {
  const byStage = APPOINTMENT_STAGES.indexOf(a.stage) - APPOINTMENT_STAGES.indexOf(b.stage);
  const byName = a.name.localeCompare(b.name);
  const order = byStage !== 0 ? byStage : byName;
  return direction === "asc" ? order : -order;
}

function csvCell(value: string | number | boolean | null): string {
  if (value === null) return "";
  let text = String(value);
  // Spreadsheet formula injection: a client name may start with = + - or @.
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export interface AppointmentCsvLabels {
  headers: readonly string[];
  stage: Record<AppointmentStage, string>;
  yes: string;
  no: string;
}

/** CSV of the given rows: booleans for the TRN and identity, never a TRN or TIN value. */
export function appointmentsCsv(
  rows: readonly EInvoiceAppointmentRow[],
  labels: AppointmentCsvLabels
): string {
  const yn = (v: boolean) => (v ? labels.yes : labels.no);
  const lines = [labels.headers.map(csvCell).join(",")];
  for (const r of rows) {
    lines.push(
      [
        r.name,
        yn(r.hasVatTrn),
        yn(r.identityComplete),
        r.identityMissing.join(" "),
        r.partnerName ?? r.partner,
        labels.stage[r.stage],
        r.linkState,
        r.linkExpiresAt?.slice(0, 10) ?? null,
        r.clientConfirmedAt?.slice(0, 10) ?? null,
        r.partnerVerifiedAt?.slice(0, 10) ?? null,
        r.invoices12m,
        r.bills12m,
        r.einvoiceDocsThisYear,
      ]
        .map(csvCell)
        .join(",")
    );
  }
  return lines.join("\r\n");
}

/** Rows matching the stage filter ("all" keeps every stage) and a name search, in stage order. */
export function filterAppointmentRows(
  rows: readonly EInvoiceAppointmentRow[],
  filter: { stage: AppointmentStage | "all"; search: string },
  direction: "asc" | "desc" = "asc"
): EInvoiceAppointmentRow[] {
  const needle = filter.search.trim().toLowerCase();
  return rows
    .filter(
      (r) =>
        (filter.stage === "all" || r.stage === filter.stage) &&
        (!needle || r.name.toLowerCase().includes(needle))
    )
    .sort((a, b) => compareAppointmentRows(a, b, direction));
}
