/**
 * The firm's e-invoicing appointment tracker: the state vocabulary, the row the endpoint returns
 * and the pure helpers the page and its CSV export share. Plain data and functions only (no
 * drizzle, no zod), so the browser can import it.
 *
 * Every NR client company has to appoint an accredited service provider on EmaraTax before the
 * deadline below. The tracker never carries a TRN or TIN value: only whether one is stored.
 */

/** Last day on which a company may still appoint its provider (UAE e-invoicing, 2027-03-31). */
export const EINVOICE_APPOINTMENT_DEADLINE = "2027-03-31";

/**
 * The state a client is in, exactly as the firm console's e-invoicing column reports it
 * (`firmEInvoicingStates` in server/services/einvoice/identity.ts is the only rule; this file
 * never re-derives it). Display and sort order, furthest from appointed first.
 */
export const APPOINTMENT_STATES = [
  "identity_missing",
  "partner_not_chosen",
  "appoint_partner",
  "awaiting_approval",
  "approver_done",
  "self_confirmed",
  "connected",
] as const;
export type AppointmentState = (typeof APPOINTMENT_STATES)[number];

export interface EInvoiceAppointmentRow {
  companyId: string;
  name: string;
  /** Whether a VAT TRN is stored. The number itself never leaves the server. */
  hasVatTrn: boolean;
  /** Seller identity fields still missing (0 = complete). */
  identityMissingCount: number;
  /** The stored partner id, or null. */
  partner: string | null;
  partnerName: string | null;
  state: AppointmentState;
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

export function stateCounts(
  rows: ReadonlyArray<Pick<EInvoiceAppointmentRow, "state">>
): Record<AppointmentState, number> {
  const out = Object.fromEntries(APPOINTMENT_STATES.map((s) => [s, 0])) as Record<
    AppointmentState,
    number
  >;
  for (const r of rows) out[r.state] += 1;
  return out;
}

export function compareAppointmentRows(
  a: Pick<EInvoiceAppointmentRow, "state" | "name">,
  b: Pick<EInvoiceAppointmentRow, "state" | "name">,
  direction: "asc" | "desc" = "asc"
): number {
  const byState = APPOINTMENT_STATES.indexOf(a.state) - APPOINTMENT_STATES.indexOf(b.state);
  const byName = a.name.localeCompare(b.name);
  const order = byState !== 0 ? byState : byName;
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
  state: Record<AppointmentState, string>;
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
        yn(r.identityMissingCount === 0),
        r.identityMissingCount,
        r.partnerName ?? r.partner,
        labels.state[r.state],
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

/** Rows matching the state filter ("all" keeps every state) and a name search, in state order. */
export function filterAppointmentRows(
  rows: readonly EInvoiceAppointmentRow[],
  filter: { state: AppointmentState | "all"; search: string },
  direction: "asc" | "desc" = "asc"
): EInvoiceAppointmentRow[] {
  const needle = filter.search.trim().toLowerCase();
  return rows
    .filter(
      (r) =>
        (filter.state === "all" || r.state === filter.state) &&
        (!needle || r.name.toLowerCase().includes(needle))
    )
    .sort((a, b) => compareAppointmentRows(a, b, direction));
}
