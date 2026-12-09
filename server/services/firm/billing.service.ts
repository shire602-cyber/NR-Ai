/**
 * Engagement letters, proposals, time tracking, WIP / realisation and
 * recurring engagement billing (W5-D, R15-11).
 *
 * - Engagement letters and proposals are rendered from firm templates. The
 *   client accepts in the client file / portal by typing their name; we record
 *   the typed name, timestamp, IP and user agent. That is a click-accept
 *   record, not a qualified e-signature: the e-signature provider adapter is
 *   `requires_external` until a provider contract and keys exist.
 * - Time entries (timer or manual) roll into WIP per client; billing WIP or a
 *   recurring engagement fee produces a service invoice (fils-exact, 5% VAT).
 */
import { todayDubai } from "@shared/accounting-date";
import { and, desc, eq, inArray, lte, ne, notInArray, or, sql } from "drizzle-orm";
import { db } from "../../db";
import { DomainError } from "../../errors";
import { fromFils, mulRate, sumFils, toFils } from "../../../shared/money";
import {
  companies,
  companyUsers,
  engagements,
  firmEngagementLetters,
  firmEngagementTemplates,
  firmTasks,
  firmTimeEntries,
  firms,
  serviceInvoiceLines,
  serviceInvoices,
  type FirmEngagementLetter,
  type FirmTimeEntry,
  type ServiceInvoice,
} from "../../../shared/schema";
import { normalizeCompanyRole } from "../../../shared/permissions";
import { firmRoleHasPermission } from "../../../shared/access";
import {
  accessibleClientCondition,
  accessibleClientsQuery,
  canAccessFirmClient,
  isUuid,
  lockFirmClientAccess,
  lockClientCompany,
  lockFirmTimerUser,
  resolveFirmContext,
  writeOffRunningFirmTimers,
  type FirmContext,
} from "./scope";
import { uaeToday } from "@shared/uae-date";
import { advanceRunDate } from "@shared/recurrence-date";
import { cycleFrequency } from "./billing-cycle";

export const SERVICE_VAT_RATE = "0.05";

// ─── E-signature adapter boundary ────────────────────────────────────────────

export interface EsignAdapter {
  name: string;
  capability: "live" | "requires_external";
  requestSignature(letter: FirmEngagementLetter): Promise<{ status: string; providerRef?: string }>;
}

/**
 * No e-signature provider is contracted. The adapter reports
 * `requires_external` and never claims a signature was requested.
 */
export const unconfiguredEsignAdapter: EsignAdapter = {
  name: "none",
  capability: "requires_external",
  async requestSignature() {
    return { status: "requires_external" };
  },
};

export function getEsignAdapter(): EsignAdapter {
  return unconfiguredEsignAdapter;
}

// ─── Templates and letters ───────────────────────────────────────────────────

export const DEFAULT_ENGAGEMENT_BODY = `Engagement letter between {{firm_name}} and {{client_name}}

Services: {{services}}
Fee: AED {{fee}} ({{billing_cycle}})
Date: {{date}}

The client agrees that {{firm_name}} will provide the services above. Either party may end the engagement with 30 days' notice.`;

export function renderLetter(body: string, vars: Record<string, string>): string {
  return body.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_m, key: string) => vars[key] ?? "");
}

export async function createEngagementTemplate(
  ctx: FirmContext,
  input: { name: string; kind: "engagement" | "proposal"; body: string }
) {
  const [row] = await db
    .insert(firmEngagementTemplates)
    .values({ firmId: ctx.firmId, ...input, createdBy: ctx.userId })
    .returning();
  return row;
}

export async function listEngagementTemplates(ctx: FirmContext) {
  return db
    .select()
    .from(firmEngagementTemplates)
    .where(eq(firmEngagementTemplates.firmId, ctx.firmId))
    .orderBy(desc(firmEngagementTemplates.createdAt));
}

export async function createLetter(
  ctx: FirmContext,
  companyId: string,
  input: {
    templateId?: string;
    kind: "engagement" | "proposal";
    title: string;
    body?: string;
    feeAmount?: number;
    billingCycle?: "monthly" | "quarterly" | "annually";
    services?: string;
  }
) {
  let body = input.body;
  if (input.templateId) {
    const [t] = await db
      .select()
      .from(firmEngagementTemplates)
      .where(
        and(
          eq(firmEngagementTemplates.id, input.templateId),
          eq(firmEngagementTemplates.firmId, ctx.firmId)
        )
      )
      .limit(1);
    if (!t) throw new DomainError("TEMPLATE_NOT_FOUND", 404);
    body = t.body;
  }
  const [firm] = await db.select({ name: firms.name }).from(firms).where(eq(firms.id, ctx.firmId));
  const [company] = await db
    .select({ name: companies.name })
    .from(companies)
    .where(eq(companies.id, companyId));
  const rendered = renderLetter(body ?? DEFAULT_ENGAGEMENT_BODY, {
    firm_name: firm?.name ?? "",
    client_name: company?.name ?? "",
    fee: input.feeAmount != null ? fromFils(toFils(input.feeAmount)) : "",
    billing_cycle: input.billingCycle ?? "monthly",
    services: input.services ?? "",
    date: todayDubai(),
  });
  const [row] = await db
    .insert(firmEngagementLetters)
    .values({
      firmId: ctx.firmId,
      companyId,
      templateId: input.templateId ?? null,
      kind: input.kind,
      title: input.title,
      body: rendered,
      feeAmount: input.feeAmount ?? null,
      billingCycle: input.billingCycle ?? null,
      status: "draft",
      esignStatus: getEsignAdapter().capability,
      createdBy: ctx.userId,
    })
    .returning();
  return row;
}

export async function listLettersForFirm(ctx: FirmContext, companyId: string) {
  return db
    .select()
    .from(firmEngagementLetters)
    .where(
      and(
        eq(firmEngagementLetters.firmId, ctx.firmId),
        eq(firmEngagementLetters.companyId, companyId)
      )
    )
    .orderBy(desc(firmEngagementLetters.createdAt));
}

function firmLetterScope(ctx: FirmContext, letterId: string) {
  return and(
    eq(firmEngagementLetters.id, letterId),
    eq(firmEngagementLetters.firmId, ctx.firmId),
    inArray(firmEngagementLetters.companyId, accessibleClientsQuery(ctx))
  );
}

async function letterForFirm(ctx: FirmContext, letterId: string) {
  const [row] = await db
    .select()
    .from(firmEngagementLetters)
    .where(firmLetterScope(ctx, letterId))
    .limit(1);
  if (!row) throw new DomainError("LETTER_NOT_FOUND", 404);
  return row;
}

/** Make the letter visible to the client. No e-mail or e-signature is claimed. */
export async function sendLetter(ctx: FirmContext, letterId: string) {
  const letter = await letterForFirm(ctx, letterId);
  if (letter.status !== "draft") throw new DomainError("LETTER_NOT_DRAFT", 409);
  const esign = await getEsignAdapter().requestSignature(letter);
  const [row] = await db
    .update(firmEngagementLetters)
    .set({ status: "sent", sentAt: new Date(), esignStatus: esign.status, updatedAt: new Date() })
    .where(and(firmLetterScope(ctx, letterId), eq(firmEngagementLetters.status, "draft")))
    .returning();
  if (!row) throw new DomainError("LETTER_NOT_DRAFT", 409);
  return { letter: row, delivery: "client_portal_only" as const, esign: esign.status };
}

export async function withdrawLetter(ctx: FirmContext, letterId: string) {
  const letter = await letterForFirm(ctx, letterId);
  if (letter.status === "accepted") throw new DomainError("LETTER_ALREADY_ACCEPTED", 409);
  const [row] = await db
    .update(firmEngagementLetters)
    .set({ status: "withdrawn", updatedAt: new Date() })
    .where(and(firmLetterScope(ctx, letterId), eq(firmEngagementLetters.status, letter.status)))
    .returning();
  if (!row) throw new DomainError("TRANSACTION_CONFLICT", 409);
  return row;
}

async function assertClientSigner(userId: string, companyId: string) {
  const [m] = await db
    .select({ role: companyUsers.role })
    .from(companyUsers)
    .where(and(eq(companyUsers.companyId, companyId), eq(companyUsers.userId, userId)))
    .limit(1);
  const role = m ? normalizeCompanyRole(m.role) : null;
  if (role !== "owner" && role !== "admin") {
    throw new DomainError("COMPANY_OWNER_REQUIRED", 403);
  }
}

/** Letters the client sees (sent or decided; drafts stay internal). */
export async function listLettersForClient(userId: string, companyId: string) {
  const [m] = await db
    .select({ id: companyUsers.id })
    .from(companyUsers)
    .where(and(eq(companyUsers.companyId, companyId), eq(companyUsers.userId, userId)))
    .limit(1);
  if (!m) throw new DomainError("COMPANY_ACCESS_DENIED", 403);
  return db
    .select({
      id: firmEngagementLetters.id,
      firmName: firms.name,
      kind: firmEngagementLetters.kind,
      title: firmEngagementLetters.title,
      body: firmEngagementLetters.body,
      feeAmount: firmEngagementLetters.feeAmount,
      billingCycle: firmEngagementLetters.billingCycle,
      status: firmEngagementLetters.status,
      sentAt: firmEngagementLetters.sentAt,
      respondedAt: firmEngagementLetters.respondedAt,
      acceptedName: firmEngagementLetters.acceptedName,
      esignStatus: firmEngagementLetters.esignStatus,
    })
    .from(firmEngagementLetters)
    .innerJoin(firms, eq(firms.id, firmEngagementLetters.firmId))
    .where(
      and(
        eq(firmEngagementLetters.companyId, companyId),
        inArray(firmEngagementLetters.status, ["sent", "accepted", "declined"])
      )
    )
    .orderBy(desc(firmEngagementLetters.createdAt));
}

/**
 * Client acceptance: typed name, timestamp, IP and user agent are recorded.
 * An accepted engagement (or proposal) with a fee creates / updates the
 * engagement that recurring billing invoices.
 */
export async function respondToLetter(
  user: { id: string },
  companyId: string,
  letterId: string,
  input: { decision: "accept" | "decline"; typedName?: string; ip?: string; userAgent?: string }
) {
  await assertClientSigner(user.id, companyId);
  const scope = and(
    eq(firmEngagementLetters.id, letterId),
    eq(firmEngagementLetters.companyId, companyId)
  );
  const [letter] = await db.select().from(firmEngagementLetters).where(scope).limit(1);
  if (!letter || letter.status === "draft" || letter.status === "withdrawn") {
    throw new DomainError("LETTER_NOT_FOUND", 404);
  }
  if (letter.status !== "sent") throw new DomainError("LETTER_ALREADY_DECIDED", 409);
  const typedName = (input.typedName ?? "").trim();
  if (input.decision === "accept" && typedName.length < 2) {
    throw new DomainError("TYPED_NAME_REQUIRED", 400);
  }
  return db.transaction(async (tx: typeof db) => {
    // T-793: an accept writes the engagement, so take the company row lock FIRST (company, then
    // letter, then engagement rows: the same order as the service-scope upsert and
    // ensureEngagement). That serializes the select-then-insert below with every other engagement
    // writer for this company, so two active rows for one firm cannot appear.
    if (input.decision === "accept") await lockClientCompany(companyId, tx);
    const [sent] = await tx
      .select()
      .from(firmEngagementLetters)
      .where(and(scope, eq(firmEngagementLetters.status, "sent")))
      .for("update");
    if (!sent) throw new DomainError("TRANSACTION_CONFLICT", 409);
    const now = new Date();
    if (input.decision === "decline") {
      const [row] = await tx
        .update(firmEngagementLetters)
        .set({ status: "declined", respondedAt: now, updatedAt: now })
        .where(scope)
        .returning();
      return row;
    }
    let engagementId = sent.engagementId;
    if (sent.feeAmount != null && Number(sent.feeAmount) > 0) {
      const [existing] = await tx
        .select({ id: engagements.id })
        .from(engagements)
        .where(
          and(
            eq(engagements.companyId, companyId),
            eq(engagements.firmId, sent.firmId),
            // T-439: status is active | on_hold | terminated. A paused (on_hold) engagement is
            // still the client's engagement; only a terminated one is closed for good.
            inArray(engagements.status, ["active", "on_hold"])
          )
        )
        // Deterministic when duplicate rows exist: active before on_hold, newest, then id.
        .orderBy(
          sql`CASE WHEN ${engagements.status} = 'active' THEN 0 ELSE 1 END`,
          desc(engagements.createdAt),
          desc(engagements.id)
        )
        .limit(1);
      const values = {
        monthlyFee: Number(sent.feeAmount),
        billingCycle: sent.billingCycle ?? "monthly",
        updatedAt: now,
      };
      if (existing) {
        // T-395: an existing schedule is never reset by a new or renewed letter (a reset to today
        // double-bills or skips a cycle in runRecurringBilling). Only an engagement with no date
        // gets the initial one. A cycle change keeps the date; the next run advances by the new cycle.
        await tx
          .update(engagements)
          .set({
            ...values,
            // T-439: accepting a fee letter resumes a paused engagement (recurring billing only
            // runs for active engagements, so keeping it on_hold would silently ignore the letter).
            status: "active",
            // A resumed (on_hold) engagement restarts from today: keeping its old date would bill
            // every held period at the new fee. SET expressions read the old row, so this is race-safe.
            nextBillingDate: sql`CASE WHEN ${engagements.status} = 'on_hold' THEN GREATEST(COALESCE(${engagements.nextBillingDate}, ${uaeToday(now)}::date), ${uaeToday(now)}::date) ELSE COALESCE(${engagements.nextBillingDate}, ${uaeToday(now)}::date) END`,
          })
          .where(eq(engagements.id, existing.id));
        engagementId = existing.id;
      } else {
        const [eng] = await tx
          .insert(engagements)
          .values({
            companyId,
            firmId: sent.firmId,
            engagementType: "full_service",
            status: "active",
            startDate: now,
            nextBillingDate: uaeToday(now),
            ...values,
          })
          .returning({ id: engagements.id });
        engagementId = eng.id;
      }
    }
    const [row] = await tx
      .update(firmEngagementLetters)
      .set({
        status: "accepted",
        respondedAt: now,
        acceptedByUserId: user.id,
        acceptedName: typedName,
        acceptedIp: input.ip ?? null,
        acceptedUserAgent: input.userAgent?.slice(0, 500) ?? null,
        engagementId,
        updatedAt: now,
      })
      .where(scope)
      .returning();
    return row;
  });
}

// ─── Time tracking ───────────────────────────────────────────────────────────

type TimeEntryInput = {
  companyId: string;
  taskId?: string;
  entryDate: string;
  minutes: number;
  description?: string;
  billable?: boolean;
  hourlyRate?: number;
};

function timeEntryTaskScope(ctx: FirmContext, companyId: string, taskId: string) {
  return and(
    eq(firmTasks.id, taskId),
    eq(firmTasks.firmId, ctx.firmId),
    eq(firmTasks.companyId, companyId)
  );
}

async function insertScopedTimeEntry(
  tx: Pick<typeof db, "execute" | "select">,
  ctx: FirmContext,
  input: TimeEntryInput,
  startedAt: Date | null
): Promise<FirmTimeEntry | undefined> {
  const status = startedAt ? "running" : "logged";
  // Resolve client and task access in the write statement's snapshot. The task lock keeps
  // a concurrent deletion from invalidating the foreign key before the insert.
  const taskScope = input.taskId
    ? sql`AND EXISTS (
          SELECT 1 FROM ${firmTasks}
           WHERE ${timeEntryTaskScope(ctx, input.companyId, input.taskId)} FOR KEY SHARE
        )`
    : sql``;
  const { rows } = await tx.execute<{ id: string }>(sql`
      INSERT INTO firm_time_entries
        (firm_id, company_id, task_id, user_id, entry_date, minutes, description,
         billable, hourly_rate, status, started_at)
      SELECT ${ctx.firmId}, ${companies.id}, ${input.taskId ?? null}, ${ctx.userId},
             ${input.entryDate}, ${input.minutes}, ${input.description ?? null},
             ${input.billable ?? true}, COALESCE(${input.hourlyRate ?? null}::numeric, (
               SELECT ${engagements.hourlyRate} FROM ${engagements}
                WHERE ${engagements.firmId} = ${ctx.firmId}
                  AND ${engagements.companyId} = ${companies.id}
                  AND ${engagements.status} = 'active'
                LIMIT 1
             ), 0), ${status}, ${startedAt?.toISOString() ?? null}
        FROM ${companies}
       WHERE ${companies.id} = ${input.companyId} AND ${accessibleClientCondition(ctx)}
             ${taskScope}
      ON CONFLICT (user_id) WHERE status = 'running' DO NOTHING
      RETURNING id
    `);
  if (!rows[0]) return undefined;
  const [entry] = await tx.select().from(firmTimeEntries).where(eq(firmTimeEntries.id, rows[0].id));
  return entry;
}

async function throwIfTimeEntryTargetUnavailable(
  ctx: FirmContext,
  input: TimeEntryInput,
  exec: Pick<typeof db, "select"> = db
) {
  if (!(await canAccessFirmClient(ctx, input.companyId, exec))) {
    throw new DomainError("CLIENT_NOT_FOUND", 404);
  }
  if (!input.taskId) return;
  const [task] = await exec
    .select({ id: firmTasks.id })
    .from(firmTasks)
    .where(timeEntryTaskScope(ctx, input.companyId, input.taskId))
    .limit(1);
  if (!task) throw new DomainError("TASK_NOT_FOUND", 404);
}

export async function logTime(ctx: FirmContext, input: TimeEntryInput) {
  const entry = await db.transaction((tx) => insertScopedTimeEntry(tx, ctx, input, null));
  if (entry) return entry;
  await throwIfTimeEntryTargetUnavailable(ctx, input);
  throw new DomainError("CONFLICT", 409);
}

export async function startTimer(
  ctx: FirmContext,
  input: { companyId: string; taskId?: string; description?: string; hourlyRate?: number }
) {
  return db.transaction(async (tx) => {
    await lockFirmTimerUser(tx, ctx.userId);
    await lockFirmClientAccess(tx, input.companyId);
    const current = await resolveFirmContext({ id: ctx.userId }, tx, ctx.firmId);
    if (
      !current ||
      current.firmId !== ctx.firmId ||
      (!current.platformAdmin && !firmRoleHasPermission(current.role, "firm.time.track"))
    ) {
      throw new DomainError("FIRM_PERMISSION_DENIED", 403);
    }
    const now = new Date();
    const entry = { ...input, entryDate: uaeToday(now), minutes: 0 };
    const row = await insertScopedTimeEntry(tx, current, entry, now);
    if (row) return row;

    await throwIfTimeEntryTargetUnavailable(current, entry, tx);
    const ownRunning = and(
      eq(firmTimeEntries.userId, ctx.userId),
      eq(firmTimeEntries.status, "running")
    );
    const accessible = accessibleClientsQuery(current);
    // An older stranded timer lacks a trustworthy access-loss timestamp. Release the slot
    // without inventing work hours or disclosing the previous client to the caller.
    await writeOffRunningFirmTimers(
      tx,
      and(
        ownRunning,
        or(
          ne(firmTimeEntries.firmId, current.firmId),
          notInArray(firmTimeEntries.companyId, accessible)
        )
      ),
      now
    );
    const [running] = await tx
      .select({ id: firmTimeEntries.id })
      .from(firmTimeEntries)
      .where(
        and(
          ownRunning,
          eq(firmTimeEntries.firmId, current.firmId),
          inArray(firmTimeEntries.companyId, accessible)
        )
      )
      .limit(1);
    if (running) throw new DomainError("TIMER_ALREADY_RUNNING", 409, { entryId: running.id });
    // Recovery or a concurrent stop can free the slot after the initial insert attempt.
    const started = await insertScopedTimeEntry(tx, current, entry, now);
    if (started) return started;
    throw new DomainError("TRANSACTION_CONFLICT", 409);
  });
}

export async function stopTimer(ctx: FirmContext, entryId: string, now: Date = new Date()) {
  return db.transaction(async (tx) => {
    await lockFirmTimerUser(tx, ctx.userId);
    const scope = and(
      eq(firmTimeEntries.id, entryId),
      eq(firmTimeEntries.firmId, ctx.firmId),
      eq(firmTimeEntries.userId, ctx.userId)
    );
    const [entry] = await tx.select().from(firmTimeEntries).where(scope).limit(1);
    if (!entry) throw new DomainError("TIME_ENTRY_NOT_FOUND", 404);
    await lockFirmClientAccess(tx, entry.companyId);
    const current = await resolveFirmContext({ id: ctx.userId }, tx, ctx.firmId);
    if (
      current?.firmId !== ctx.firmId ||
      !firmRoleHasPermission(current.role, "firm.time.track") ||
      !(await canAccessFirmClient(current, entry.companyId, tx))
    ) {
      throw new DomainError("TIME_ENTRY_NOT_FOUND", 404);
    }
    if (entry.status !== "running" || !entry.startedAt)
      throw new DomainError("TIMER_NOT_RUNNING", 409);
    const minutes = Math.min(
      1440,
      Math.max(1, Math.ceil((now.getTime() - entry.startedAt.getTime()) / 60000))
    );
    const [row] = await tx
      .update(firmTimeEntries)
      .set({ status: "logged", stoppedAt: now, minutes, updatedAt: now })
      .where(and(scope, eq(firmTimeEntries.status, "running")))
      .returning();
    if (!row) throw new DomainError("TIMER_NOT_RUNNING", 409);
    return row;
  });
}

export async function listTimeEntries(ctx: FirmContext, companyIds: string[]) {
  if (companyIds.length === 0) return [];
  return db
    .select()
    .from(firmTimeEntries)
    .where(
      and(eq(firmTimeEntries.firmId, ctx.firmId), inArray(firmTimeEntries.companyId, companyIds))
    )
    .orderBy(desc(firmTimeEntries.entryDate));
}

/** Standard value of an entry in fils: minutes / 60 × hourly rate, half-up. */
export function entryValueFils(minutes: number, hourlyRate: number | string): number {
  const rateFils = toFils(hourlyRate);
  if (minutes <= 0 || rateFils <= 0) return 0;
  // Exact integer half-up of rateFils * minutes / 60.
  return Math.floor((2 * rateFils * minutes + 60) / 120);
}

type TimeEntryValueInput = Pick<FirmTimeEntry, "status" | "billable" | "minutes" | "hourlyRate">;

/**
 * T-432: the one definition of open (unbilled) billable time. Only a logged, billable entry has
 * WIP value; its value is minutes / 60 x rate in integer fils, 0 when it has no rate. billWip,
 * the WIP report and the unrated count all read this, so they cannot drift apart.
 */
export function billableTimeValueFils(e: TimeEntryValueInput): number {
  if (e.status !== "logged" || !e.billable) return 0;
  return entryValueFils(e.minutes, e.hourlyRate);
}

/** Open billable time that can be put on an invoice (value > 0). */
export function isBillableTimeEntry(e: TimeEntryValueInput): boolean {
  return billableTimeValueFils(e) > 0;
}

/** Open billable time that cannot be billed yet because it has no rate. */
export function isUnratedTimeEntry(e: TimeEntryValueInput): boolean {
  return e.status === "logged" && e.billable && billableTimeValueFils(e) === 0;
}

export interface WipRow {
  companyId: string;
  companyName: string;
  unbilledMinutes: number;
  /** Logged billable minutes with no rate (0/null): they stay unbilled until a rate is set. */
  unratedMinutes: number;
  wipValue: string;
  billedMinutes: number;
  billedStandardValue: string;
  billedAmount: string;
  writtenOffValue: string;
  /** billed amount / standard value of billed + written-off time, or null with no billed time. */
  realisationRate: number | null;
}

/** WIP and realisation per client (R15-11). */
export async function wipReport(ctx: FirmContext, companyIds: string[]): Promise<WipRow[]> {
  if (companyIds.length === 0) return [];
  const entries = await db
    .select({ entry: firmTimeEntries, companyName: companies.name })
    .from(firmTimeEntries)
    .innerJoin(companies, eq(companies.id, firmTimeEntries.companyId))
    .where(
      and(
        eq(firmTimeEntries.firmId, ctx.firmId),
        inArray(firmTimeEntries.companyId, companyIds),
        // Written-off rows are no longer billable but stay in the realisation denominator.
        or(eq(firmTimeEntries.billable, true), eq(firmTimeEntries.status, "written_off"))
      )
    );
  const byCompany = new Map<string, { name: string; rows: FirmTimeEntry[] }>();
  for (const e of entries as Array<{ entry: FirmTimeEntry; companyName: string }>) {
    const bucket = byCompany.get(e.entry.companyId) ?? { name: e.companyName, rows: [] };
    bucket.rows.push(e.entry);
    byCompany.set(e.entry.companyId, bucket);
  }
  const out: WipRow[] = [];
  for (const [companyId, { name, rows }] of byCompany) {
    const logged = rows.filter((r) => r.status === "logged");
    const billed = rows.filter((r) => r.status === "billed");
    const written = rows.filter((r) => r.status === "written_off");
    const wip = sumFils(logged.map(billableTimeValueFils));
    const billedStd = sumFils(billed.map((r) => entryValueFils(r.minutes, r.hourlyRate)));
    const writtenStd = sumFils(written.map((r) => entryValueFils(r.minutes, r.hourlyRate)));
    const billedAmt = sumFils(billed.map((r) => toFils(r.billedAmount ?? 0)));
    // A client whose only rows are zero-value write-offs (unrated entries written off) has
    // nothing to report: leave it out rather than show an all-zero row.
    if (logged.length === 0 && billed.length === 0 && writtenStd === 0) continue;
    const denom = billedStd + writtenStd;
    out.push({
      companyId,
      companyName: name,
      unbilledMinutes: logged.filter((r) => r.billable).reduce((a, r) => a + r.minutes, 0),
      unratedMinutes: logged.filter(isUnratedTimeEntry).reduce((a, r) => a + r.minutes, 0),
      wipValue: fromFils(wip),
      billedMinutes: billed.reduce((a, r) => a + r.minutes, 0),
      billedStandardValue: fromFils(billedStd),
      billedAmount: fromFils(billedAmt),
      writtenOffValue: fromFils(writtenStd),
      realisationRate: denom > 0 ? Math.round((billedAmt / denom) * 10000) / 10000 : null,
    });
  }
  return out.sort((a, b) => a.companyName.localeCompare(b.companyName));
}

// ─── Service invoices ────────────────────────────────────────────────────────

async function nextServiceInvoiceNumber(tx: typeof db, firmId: string): Promise<string> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('service_invoice_no'), hashtext(${firmId}))`
  );
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(serviceInvoices)
    .where(eq(serviceInvoices.firmId, firmId));
  return `SI-${String(Number(row?.n ?? 0) + 1).padStart(6, "0")}`;
}

async function ensureEngagement(tx: typeof db, firmId: string, companyId: string): Promise<string> {
  // T-793: callers have already taken lockClientCompany (company row first), so this read sees
  // any engagement a concurrent accept-letter / service-scope upsert just committed.
  const [eng] = await tx
    .select({ id: engagements.id })
    .from(engagements)
    .where(and(eq(engagements.companyId, companyId), eq(engagements.firmId, firmId)))
    .orderBy(desc(engagements.createdAt))
    .limit(1);
  if (eng) return eng.id;
  const [created] = await tx
    .insert(engagements)
    .values({
      companyId,
      firmId,
      engagementType: "advisory",
      status: "active",
      startDate: new Date(),
    })
    .returning({ id: engagements.id });
  return created.id;
}

async function insertServiceInvoice(
  tx: typeof db,
  input: {
    firmId: string;
    companyId: string;
    engagementId: string;
    actorId: string | null;
    source: string;
    sourceKey: string | null;
    description: string;
    periodStart?: Date | null;
    periodEnd?: Date | null;
    lines: Array<{
      description: string;
      quantity: number;
      unitPriceFils: number;
      amountFils: number;
    }>;
    invoiceDate: Date;
    paymentTermsDays: number;
  }
): Promise<ServiceInvoice> {
  const subtotal = sumFils(input.lines.map((l) => l.amountFils));
  const vat = mulRate(subtotal, SERVICE_VAT_RATE);
  const due = new Date(input.invoiceDate);
  due.setUTCDate(due.getUTCDate() + input.paymentTermsDays);
  const [invoice] = await tx
    .insert(serviceInvoices)
    .values({
      firmId: input.firmId,
      companyId: input.companyId,
      engagementId: input.engagementId,
      invoiceNumber: await nextServiceInvoiceNumber(tx, input.firmId),
      invoiceDate: input.invoiceDate,
      dueDate: due,
      subtotal: Number(fromFils(subtotal)),
      vatAmount: Number(fromFils(vat)),
      total: Number(fromFils(subtotal + vat)),
      status: "draft",
      periodStart: input.periodStart ?? null,
      periodEnd: input.periodEnd ?? null,
      description: input.description,
      source: input.source,
      sourceKey: input.sourceKey,
      createdBy: input.actorId,
    })
    .returning();
  for (const l of input.lines) {
    await tx.insert(serviceInvoiceLines).values({
      serviceInvoiceId: invoice.id,
      description: l.description,
      quantity: l.quantity,
      unitPrice: Number(fromFils(l.unitPriceFils)),
      vatRate: 0.05,
      amount: Number(fromFils(l.amountFils)),
    });
  }
  return invoice;
}

const EDITABLE_STATUS_ERRORS: Record<string, string> = {
  billed: "TIME_ENTRY_ALREADY_BILLED",
  written_off: "TIME_ENTRY_WRITTEN_OFF",
  running: "TIME_ENTRY_RUNNING",
};

/**
 * T-432: load a time entry of the caller's firm and client for correction, row-locked. A missing
 * entry, another firm's entry or a client the caller cannot reach is a 404; an entry that is not
 * open (billed, written off, running) is a 409. Practice-side only: no journal entries.
 */
async function lockEditableTimeEntry(
  tx: typeof db,
  ctx: FirmContext,
  entryId: string,
  opts: { ownEntryOnlyWithoutBilling?: boolean } = {}
): Promise<FirmTimeEntry> {
  if (!isUuid(entryId)) throw new DomainError("TIME_ENTRY_NOT_FOUND", 404);
  const [entry] = await tx
    .select()
    .from(firmTimeEntries)
    .where(and(eq(firmTimeEntries.id, entryId), eq(firmTimeEntries.firmId, ctx.firmId)))
    .for("update")
    .limit(1);
  if (!entry || !(await canAccessFirmClient(ctx, entry.companyId, tx))) {
    throw new DomainError("TIME_ENTRY_NOT_FOUND", 404);
  }
  // Staff with only firm.time.track may correct their own entries; billing managers any entry
  // they can reach. Checked under the row lock; a colleague's entry is a 404.
  if (
    opts.ownEntryOnlyWithoutBilling &&
    !ctx.platformAdmin &&
    !firmRoleHasPermission(ctx.role, "firm.billing.manage") &&
    entry.userId !== ctx.userId
  ) {
    throw new DomainError("TIME_ENTRY_NOT_FOUND", 404);
  }
  const blocked = EDITABLE_STATUS_ERRORS[entry.status];
  if (blocked) throw new DomainError(blocked, 409);
  return entry;
}

/** Correct the hourly rate of an unbilled entry; its value is recomputed from minutes x rate. */
export async function updateTimeEntryRate(ctx: FirmContext, entryId: string, hourlyRate: number) {
  const rateFils = toFils(hourlyRate);
  if (!(rateFils > 0)) throw new DomainError("INVALID_HOURLY_RATE", 400);
  return db.transaction(async (tx: typeof db) => {
    const before = await lockEditableTimeEntry(tx, ctx, entryId, {
      ownEntryOnlyWithoutBilling: true,
    });
    const [row] = await tx
      .update(firmTimeEntries)
      .set({ hourlyRate: Number(fromFils(rateFils)), updatedAt: new Date() })
      .where(eq(firmTimeEntries.id, entryId))
      .returning();
    return {
      entry: row,
      valueFils: billableTimeValueFils(row),
      previousHourlyRate: Number(before.hourlyRate ?? 0),
    };
  });
}

/**
 * Write off an unbilled billable entry. The row is kept for audit (minutes and rate untouched) but
 * is no longer billable, so it drops out of WIP and the unrated count. A rated write-off stays in
 * the realisation denominator (writtenStd = minutes x rate of written-off rows), lowering
 * realisation. A non-billable entry is never written off (409 TIME_ENTRY_NOT_BILLABLE).
 */
export async function writeOffTimeEntry(ctx: FirmContext, entryId: string) {
  return db.transaction(async (tx: typeof db) => {
    const entry = await lockEditableTimeEntry(tx, ctx, entryId);
    if (!entry.billable) throw new DomainError("TIME_ENTRY_NOT_BILLABLE", 409);
    const [row] = await tx
      .update(firmTimeEntries)
      .set({ status: "written_off", billable: false, updatedAt: new Date() })
      .where(eq(firmTimeEntries.id, entryId))
      .returning();
    return { entry: row, writtenOffValueFils: entryValueFils(entry.minutes, entry.hourlyRate) };
  });
}

/** Bill every unbilled billable logged entry of a client into one service invoice. */
export async function billWip(
  ctx: FirmContext,
  companyId: string,
  invoiceDate: Date = new Date(`${uaeToday()}T00:00:00.000Z`)
) {
  return db.transaction(async (tx: typeof db) => {
    // T-793: company row lock before the time-entry and engagement rows (see respondToLetter).
    await lockClientCompany(companyId, tx);
    const entries = await tx
      .select()
      .from(firmTimeEntries)
      .where(
        and(
          eq(firmTimeEntries.firmId, ctx.firmId),
          eq(firmTimeEntries.companyId, companyId),
          eq(firmTimeEntries.status, "logged"),
          eq(firmTimeEntries.billable, true)
        )
      )
      .for("update");
    if (entries.length === 0) throw new DomainError("NO_UNBILLED_TIME", 409);
    const all = entries as FirmTimeEntry[];
    const rated = all.filter(isBillableTimeEntry);
    if (rated.length === 0) throw new DomainError("NO_BILLABLE_RATE", 409);
    const unratedMinutes = all.filter(isUnratedTimeEntry).reduce((a, e) => a + e.minutes, 0);
    const lines = rated.map((e) => {
      const amountFils = billableTimeValueFils(e);
      return {
        description: `${e.entryDate} ${e.description ?? "Professional services"} (${e.minutes} min)`,
        quantity: Math.round((e.minutes / 60) * 100) / 100,
        unitPriceFils: toFils(e.hourlyRate),
        amountFils,
        entryId: e.id,
      };
    });
    const engagementId = await ensureEngagement(tx, ctx.firmId, companyId);
    const invoice = await insertServiceInvoice(tx, {
      firmId: ctx.firmId,
      companyId,
      engagementId,
      actorId: ctx.userId,
      source: "time",
      sourceKey: null,
      description: "Time-based professional services",
      lines,
      invoiceDate,
      paymentTermsDays: 30,
    });
    for (const l of lines) {
      await tx
        .update(firmTimeEntries)
        .set({
          status: "billed",
          serviceInvoiceId: invoice.id,
          billedAmount: Number(fromFils(l.amountFils)),
          updatedAt: new Date(),
        })
        .where(eq(firmTimeEntries.id, l.entryId));
    }
    return { invoice, entriesBilled: lines.length, unratedMinutes };
  });
}

function advance(dateIso: string, cycle: string | null): string {
  return advanceRunDate(dateIso, cycleFrequency(cycle)) as string;
}

/** Invoice due active engagements for the caller's authorized set of clients. */
export async function runRecurringBilling(
  ctx: Pick<FirmContext, "firmId"> & { userId?: string | null },
  companyIds: string[],
  asOf: Date = new Date()
) {
  if (!companyIds.length) return { created: 0, invoices: [] };
  const today = uaeToday(asOf);
  const due = await db
    .select()
    .from(engagements)
    .where(
      and(
        eq(engagements.firmId, ctx.firmId),
        inArray(engagements.companyId, companyIds),
        eq(engagements.status, "active"),
        lte(engagements.nextBillingDate, today)
      )
    );
  const created: ServiceInvoice[] = [];
  for (const eng of due) {
    const fee = Number(eng.monthlyFee ?? 0);
    if (!(fee > 0) || !eng.nextBillingDate) continue;
    const sourceKey = `recurring:${eng.id}:${eng.nextBillingDate}`;
    const invoice = await db.transaction(async (tx: typeof db) => {
      // Serialise concurrent runs for this firm BEFORE the duplicate check, using the same
      // per-firm lock as nextServiceInvoiceNumber (re-entrant within this transaction). The
      // loser then sees the winner's committed invoice and skips instead of hitting 23505.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('service_invoice_no'), hashtext(${ctx.firmId}))`
      );
      const [dup] = await tx
        .select({ id: serviceInvoices.id })
        .from(serviceInvoices)
        .where(
          and(eq(serviceInvoices.firmId, ctx.firmId), eq(serviceInvoices.sourceKey, sourceKey))
        )
        .limit(1);
      if (dup) return null;
      const periodStart = new Date(`${eng.nextBillingDate}T00:00:00Z`);
      const next = advance(eng.nextBillingDate!, eng.billingCycle);
      const periodEnd = new Date(`${next}T00:00:00Z`);
      periodEnd.setUTCDate(periodEnd.getUTCDate() - 1);
      const feeFils = toFils(fee);
      const inv = await insertServiceInvoice(tx, {
        firmId: ctx.firmId,
        companyId: eng.companyId,
        engagementId: eng.id,
        actorId: ctx.userId ?? null,
        source: "recurring",
        sourceKey,
        description: `Recurring ${eng.billingCycle ?? "monthly"} engagement fee`,
        periodStart,
        periodEnd,
        lines: [
          {
            description: `Engagement fee ${eng.nextBillingDate} to ${periodEnd.toISOString().slice(0, 10)}`,
            quantity: 1,
            unitPriceFils: feeFils,
            amountFils: feeFils,
          },
        ],
        invoiceDate: asOf,
        paymentTermsDays: eng.paymentTerms ?? 30,
      });
      await tx
        .update(engagements)
        .set({ nextBillingDate: next, updatedAt: new Date() })
        .where(eq(engagements.id, eng.id));
      return inv;
    });
    if (invoice) created.push(invoice);
  }
  return { created: created.length, invoices: created };
}

export async function listServiceInvoices(ctx: FirmContext, companyIds: string[]) {
  if (companyIds.length === 0) return [];
  return db
    .select()
    .from(serviceInvoices)
    .where(
      and(eq(serviceInvoices.firmId, ctx.firmId), inArray(serviceInvoices.companyId, companyIds))
    )
    .orderBy(desc(serviceInvoices.invoiceDate));
}

// ─── Service invoice lifecycle (T-368) ───────────────────────────────────────

export type ServiceInvoiceAction = "send" | "mark-paid" | "void";

const LIFECYCLE: Record<ServiceInvoiceAction, { from: string[]; to: string }> = {
  send: { from: ["draft"], to: "sent" },
  "mark-paid": { from: ["sent", "overdue"], to: "paid" },
  void: { from: ["draft", "sent", "overdue"], to: "void" },
};

/**
 * Move a firm service invoice along draft -> sent -> paid, or draft|sent -> void. Practice-side
 * record only: nothing is posted to the ledger and nothing goes to e-invoicing.
 *
 * The transition is one conditional UPDATE ... WHERE status IN (expected) RETURNING, so two
 * concurrent calls cannot both win; the loser gets 409 INVALID_STATUS_TRANSITION. The invoice
 * must belong to the firm and to a client the caller can access, otherwise 404.
 *
 * Void releases the time entries billed on it (status back to "logged") in the same transaction.
 * It keeps the row, including its source_key, so runRecurringBilling's source_key duplicate
 * check (taken under the per-firm advisory lock) still finds it and never issues a second
 * invoice for the same engagement period. Invoice numbers count rows, so they are not reused.
 */
export async function transitionServiceInvoice(
  ctx: FirmContext,
  invoiceId: string,
  action: ServiceInvoiceAction,
  /** Runs inside the transaction, so a failure here rolls the transition back (audit evidence). */
  inTx?: (
    result: { invoice: ServiceInvoice; previousStatus: string; releasedEntries: number },
    tx: typeof db
  ) => Promise<void>
): Promise<{ invoice: ServiceInvoice; previousStatus: string; releasedEntries: number }> {
  const rule = LIFECYCLE[action];
  if (!isUuid(invoiceId)) throw new DomainError("SERVICE_INVOICE_NOT_FOUND", 404);
  return db.transaction(async (tx: typeof db) => {
    const scope = and(
      eq(serviceInvoices.id, invoiceId),
      eq(serviceInvoices.firmId, ctx.firmId),
      inArray(serviceInvoices.companyId, accessibleClientsQuery(ctx))
    );
    // Row lock: serialises with a concurrent transition and gives the audit its "before" status.
    const [current] = await tx
      .select({ status: serviceInvoices.status })
      .from(serviceInvoices)
      .where(scope)
      .for("update");
    if (!current) throw new DomainError("SERVICE_INVOICE_NOT_FOUND", 404);
    const now = new Date();
    const set: Partial<typeof serviceInvoices.$inferInsert> = { status: rule.to, updatedAt: now };
    if (action === "mark-paid") {
      set.paidAmount = sql`${serviceInvoices.total}` as unknown as number;
      set.paidAt = now;
    }
    const [updated] = await tx
      .update(serviceInvoices)
      .set(set)
      .where(and(scope, inArray(serviceInvoices.status, rule.from)))
      .returning();
    if (!updated) {
      throw new DomainError("INVALID_STATUS_TRANSITION", 409, {
        status: current.status,
        action,
        allowedFrom: rule.from,
      });
    }
    let releasedEntries = 0;
    if (action === "void") {
      const released = await tx
        .update(firmTimeEntries)
        .set({
          status: "logged",
          serviceInvoiceId: null,
          billedAmount: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(firmTimeEntries.serviceInvoiceId, invoiceId),
            eq(firmTimeEntries.firmId, ctx.firmId),
            eq(firmTimeEntries.status, "billed")
          )
        )
        .returning({ id: firmTimeEntries.id });
      releasedEntries = released.length;
    }
    const result = {
      invoice: updated as ServiceInvoice,
      previousStatus: current.status,
      releasedEntries,
    };
    if (inTx) await inTx(result, tx);
    return result;
  });
}
