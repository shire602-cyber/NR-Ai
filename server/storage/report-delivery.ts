// DatabaseStorage part: Report delivery subscriptions, automation preferences, runs and scheduler scans.
// Domain classes are chained with `extends` and composed into DatabaseStorage in
// server/storage.ts (R20-09); import `storage` from "./storage", not these classes.

import {
  companyReportAutomationPreferences,
  emailOutbox,
  companyReportDeliveryRuns,
  companyReportDeliverySchedulerScans,
  companyReportDeliverySubscriptions,
  type CompanyReportAutomationPreference,
  type CompanyReportDeliveryRun,
  type CompanyReportDeliverySchedulerScan,
  type CompanyReportDeliverySubscription,
  type InsertCompanyReportAutomationPreference,
  type InsertCompanyReportDeliveryRun,
  type InsertCompanyReportDeliverySchedulerScan,
  type InsertCompanyReportDeliverySubscription,
} from "@shared/schema";
import { db } from "../db";
import { and, desc, eq, gte, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { CompanyStorage } from "./companies";
import type {
  ReportDeliveryRunClaim,
  ReportDeliveryRunClaimInput,
  ReportDeliveryRunSummary,
} from "./types";

const IN_FLIGHT_STATUSES = ["queued", "rendering"];

export class ReportDeliveryStorage extends CompanyStorage {
  async getReportDeliverySubscriptionSettings(
    companyId: string
  ): Promise<CompanyReportDeliverySubscription[]> {
    return await db
      .select()
      .from(companyReportDeliverySubscriptions)
      .where(eq(companyReportDeliverySubscriptions.companyId, companyId))
      .orderBy(companyReportDeliverySubscriptions.subscriptionId);
  }

  async getReportAutomationPreferences(
    companyId: string,
    userId: string
  ): Promise<CompanyReportAutomationPreference[]> {
    return await db
      .select()
      .from(companyReportAutomationPreferences)
      .where(
        and(
          eq(companyReportAutomationPreferences.companyId, companyId),
          eq(companyReportAutomationPreferences.userId, userId)
        )
      )
      .orderBy(companyReportAutomationPreferences.persona);
  }

  async getReportAutomationPreference(
    companyId: string,
    userId: string,
    persona: string
  ): Promise<CompanyReportAutomationPreference | undefined> {
    const [preference] = await db
      .select()
      .from(companyReportAutomationPreferences)
      .where(
        and(
          eq(companyReportAutomationPreferences.companyId, companyId),
          eq(companyReportAutomationPreferences.userId, userId),
          eq(companyReportAutomationPreferences.persona, persona)
        )
      )
      .limit(1);
    return preference || undefined;
  }

  async upsertReportAutomationPreference(
    preference: InsertCompanyReportAutomationPreference
  ): Promise<CompanyReportAutomationPreference> {
    const [row] = await db
      .insert(companyReportAutomationPreferences)
      .values(preference)
      .onConflictDoUpdate({
        target: [
          companyReportAutomationPreferences.companyId,
          companyReportAutomationPreferences.userId,
          companyReportAutomationPreferences.persona,
        ],
        set: {
          preferredDeliveryAutomationCommand: preference.preferredDeliveryAutomationCommand,
          updatedAt: new Date(),
        },
      })
      .returning();

    return row;
  }

  async getReportDeliverySubscriptionSetting(
    companyId: string,
    subscriptionId: string
  ): Promise<CompanyReportDeliverySubscription | undefined> {
    const [setting] = await db
      .select()
      .from(companyReportDeliverySubscriptions)
      .where(
        and(
          eq(companyReportDeliverySubscriptions.companyId, companyId),
          eq(companyReportDeliverySubscriptions.subscriptionId, subscriptionId)
        )
      )
      .limit(1);
    return setting || undefined;
  }

  async upsertReportDeliverySubscriptionSetting(
    setting: InsertCompanyReportDeliverySubscription
  ): Promise<CompanyReportDeliverySubscription> {
    const updateSet: Partial<InsertCompanyReportDeliverySubscription> & { updatedAt: Date } = {
      updatedAt: new Date(),
    };

    if (setting.enabled !== undefined) updateSet.enabled = setting.enabled;
    if (setting.cadenceOverride !== undefined) updateSet.cadenceOverride = setting.cadenceOverride;
    if (setting.channelOverride !== undefined) updateSet.channelOverride = setting.channelOverride;
    if (setting.formatOverride !== undefined) updateSet.formatOverride = setting.formatOverride;
    if (setting.recipientsOverride !== undefined)
      updateSet.recipientsOverride = setting.recipientsOverride;
    if (setting.deliveryGuardrailOverride !== undefined) {
      updateSet.deliveryGuardrailOverride = setting.deliveryGuardrailOverride;
    }
    if (setting.updatedBy !== undefined) updateSet.updatedBy = setting.updatedBy;

    const [row] = await db
      .insert(companyReportDeliverySubscriptions)
      .values(setting)
      .onConflictDoUpdate({
        target: [
          companyReportDeliverySubscriptions.companyId,
          companyReportDeliverySubscriptions.subscriptionId,
        ],
        set: updateSet,
      })
      .returning();

    return row;
  }

  async getReportDeliveryRuns(
    companyId: string,
    options: { subscriptionId?: string; limit?: number } = {}
  ): Promise<CompanyReportDeliveryRun[]> {
    const whereClause = options.subscriptionId
      ? and(
          eq(companyReportDeliveryRuns.companyId, companyId),
          eq(companyReportDeliveryRuns.subscriptionId, options.subscriptionId)
        )
      : eq(companyReportDeliveryRuns.companyId, companyId);

    return await db
      .select()
      .from(companyReportDeliveryRuns)
      .where(whereClause)
      .orderBy(desc(companyReportDeliveryRuns.createdAt), desc(companyReportDeliveryRuns.id))
      .limit(options.limit ?? 20);
  }

  async getRecentReportDeliveryRunSummaries(
    companyId: string,
    options: { limit?: number } = {}
  ): Promise<ReportDeliveryRunSummary[]> {
    return await db
      .select({
        id: companyReportDeliveryRuns.id,
        subscriptionId: companyReportDeliveryRuns.subscriptionId,
        scheduledFor: companyReportDeliveryRuns.scheduledFor,
        status: companyReportDeliveryRuns.status,
        readinessStatus: companyReportDeliveryRuns.readinessStatus,
        errorMessage: companyReportDeliveryRuns.errorMessage,
        readyReportCount: companyReportDeliveryRuns.readyReportCount,
        reportCount: companyReportDeliveryRuns.reportCount,
        blockedReason: companyReportDeliveryRuns.blockedReason,
        createdAt: companyReportDeliveryRuns.createdAt,
      })
      .from(companyReportDeliveryRuns)
      .where(eq(companyReportDeliveryRuns.companyId, companyId))
      .orderBy(desc(companyReportDeliveryRuns.createdAt), desc(companyReportDeliveryRuns.id))
      .limit(options.limit ?? 200);
  }

  async getLatestReportDeliveryRunScheduledFor(
    companyId: string,
    subscriptionId: string
  ): Promise<Date | null> {
    const [row] = await db
      .select({ scheduledFor: companyReportDeliveryRuns.scheduledFor })
      .from(companyReportDeliveryRuns)
      .where(
        and(
          eq(companyReportDeliveryRuns.companyId, companyId),
          eq(companyReportDeliveryRuns.subscriptionId, subscriptionId)
        )
      )
      .orderBy(desc(companyReportDeliveryRuns.createdAt), desc(companyReportDeliveryRuns.id))
      .limit(1);
    return row?.scheduledFor ?? null;
  }

  async getReportDeliveryRun(
    companyId: string,
    runId: string
  ): Promise<CompanyReportDeliveryRun | undefined> {
    const [row] = await db
      .select()
      .from(companyReportDeliveryRuns)
      .where(
        and(
          eq(companyReportDeliveryRuns.companyId, companyId),
          eq(companyReportDeliveryRuns.id, runId)
        )
      )
      .limit(1);
    return row;
  }

  async createReportDeliveryRun(
    run: InsertCompanyReportDeliveryRun
  ): Promise<CompanyReportDeliveryRun> {
    const [row] = await db.insert(companyReportDeliveryRuns).values(run).returning();
    return row;
  }

  /**
   * T-1055: the one way a run for a send comes into being. Everything runs in a short
   * transaction (no rendering, no email) under a per-subscription advisory lock, so scans on
   * any number of app instances, retries and manual sends of one subscription are serialised;
   * the unique `claim_key` index is the second line of defence. Only a `claimed` result may
   * render and send.
   */
  async claimReportDeliveryRun(
    input: ReportDeliveryRunClaimInput
  ): Promise<ReportDeliveryRunClaim> {
    const { kind } = input;
    const { companyId, subscriptionId } = input.run;
    const runs = companyReportDeliveryRuns;
    return await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${`report-delivery-run:${companyId}:${subscriptionId}`}))`
      );
      const subscriptionRuns = and(
        eq(runs.companyId, companyId),
        eq(runs.subscriptionId, subscriptionId)
      );
      let values: InsertCompanyReportDeliveryRun = input.run;
      let alreadySentRecipients: string[] | undefined;

      if (kind === "scheduled") {
        if (input.expectedLatestRunId) {
          const [latest] = await tx
            .select({ id: runs.id })
            .from(runs)
            .where(subscriptionRuns)
            .orderBy(desc(runs.createdAt), desc(runs.id))
            .limit(1);
          if (latest?.id !== input.expectedLatestRunId) return { outcome: "stale" };
        } else if (input.newestRunSeenAt !== undefined) {
          const [appeared] = await tx
            .select({ id: runs.id })
            .from(runs)
            .where(
              input.newestRunSeenAt
                ? and(subscriptionRuns, gte(runs.createdAt, input.newestRunSeenAt))
                : subscriptionRuns
            )
            .limit(1);
          if (appeared) return { outcome: "stale" };
        }
        if (input.windowStart) {
          const [stored] = await tx
            .select({ id: runs.id })
            .from(runs)
            .where(
              and(
                subscriptionRuns,
                eq(runs.scheduledFor, input.windowStart),
                isNull(runs.retriedFromRunId)
              )
            )
            .limit(1);
          if (stored) return { outcome: "duplicate" };
        }
      }

      if (kind === "manual") {
        const [busy] = await tx
          .select({ id: runs.id })
          .from(runs)
          .where(and(subscriptionRuns, inArray(runs.status, IN_FLIGHT_STATUSES)))
          .limit(1);
        if (busy) return { outcome: "in_progress", runId: busy.id };
      }

      if (kind === "retry") {
        const failedId = input.run.retriedFromRunId;
        if (!failedId) throw new Error("A retry claim needs retriedFromRunId");
        const [failed] = await tx
          .select({ status: runs.status })
          .from(runs)
          .where(and(subscriptionRuns, eq(runs.id, failedId)))
          .limit(1);
        // Re-read under the lock: the run may have been reconciled to sent since the route read it.
        if (failed?.status === "sent") return { outcome: "already_sent", runId: failedId };
        const retries = await tx
          .select({ id: runs.id, from: runs.retriedFromRunId, status: runs.status })
          .from(runs)
          .where(and(subscriptionRuns, isNotNull(runs.retriedFromRunId)));
        const parentOf = new Map(retries.map((r) => [r.id, r.from as string]));
        let rootId = failedId;
        for (let hops = 0; parentOf.has(rootId) && hops < 100; hops += 1) {
          rootId = parentOf.get(rootId) as string;
        }
        const family = new Set<string>([rootId]);
        for (let grew = true; grew; ) {
          grew = false;
          for (const r of retries) {
            if (!family.has(r.id) && family.has(r.from as string)) {
              family.add(r.id);
              grew = true;
            }
          }
        }
        if (rootId !== failedId) {
          const [root] = await tx
            .select({ status: runs.status })
            .from(runs)
            .where(and(subscriptionRuns, eq(runs.id, rootId)))
            .limit(1);
          if (root?.status === "sent") return { outcome: "already_sent", runId: rootId };
        }
        for (const r of retries) {
          if (!family.has(r.id) || r.id === failedId) continue;
          if (r.status === "sent") return { outcome: "already_sent", runId: r.id };
          if (IN_FLIGHT_STATUSES.includes(r.status)) return { outcome: "in_progress", runId: r.id };
        }
        // Pending emails of the family are cancelled here, under the lock and before the retry
        // exists, so an old message cannot go out beside the retry; one that is being sent right now
        // cannot be taken back, so the retry waits.
        const familyIds = [...family];
        const messages = await tx
          .select({
            id: emailOutbox.id,
            status: emailOutbox.status,
            to: emailOutbox.toAddress,
            lockedUntil: emailOutbox.lockedUntil,
            runId: emailOutbox.relatedEntityId,
          })
          .from(emailOutbox)
          .where(
            and(
              eq(emailOutbox.companyId, companyId),
              eq(emailOutbox.relatedEntityType, "report_delivery_run"),
              inArray(emailOutbox.relatedEntityId, familyIds)
            )
          );
        const nowMs = Date.now();
        const beingSent = messages.find(
          (m) =>
            m.status === "sending" && (!m.lockedUntil || new Date(m.lockedUntil).getTime() > nowMs)
        );
        if (beingSent) return { outcome: "in_progress", runId: beingSent.runId ?? failedId };
        const pending = messages
          .filter((m) =>
            ["queued", "retrying", "blocked_no_provider", "sending"].includes(m.status)
          )
          .map((m) => m.id);
        if (pending.length) {
          await tx
            .update(emailOutbox)
            .set({
              status: "cancelled",
              lastError: "Superseded by a manual report delivery retry",
              updatedAt: new Date(),
            })
            .where(inArray(emailOutbox.id, pending));
        }
        alreadySentRecipients = [
          ...new Set(
            messages
              .filter((m) => m.status === "sent" || m.status === "delivered")
              .map((m) => m.to.toLowerCase())
          ),
        ];
        const attempt = retries.filter((r) => r.from === failedId).length + 1;
        // The retry keeps the scheduler's place: the scheduledFor of the newest run, read here
        // under the lock so a scan that claimed a window a moment ago is not undone.
        const [latest] = await tx
          .select({ scheduledFor: runs.scheduledFor })
          .from(runs)
          .where(subscriptionRuns)
          .orderBy(desc(runs.createdAt), desc(runs.id))
          .limit(1);
        values = {
          ...input.run,
          claimKey: `retry:${failedId}:${attempt}`,
          scheduledFor: latest?.scheduledFor ?? input.run.scheduledFor,
        };
      }

      const [row] = await tx
        .insert(runs)
        .values(values)
        .onConflictDoNothing({ target: [runs.companyId, runs.claimKey] })
        .returning();
      return row
        ? {
            outcome: "claimed",
            run: row,
            ...(alreadySentRecipients ? { alreadySentRecipients } : {}),
          }
        : { outcome: "duplicate" };
    });
  }

  async getReportDeliverySchedulerScans(
    companyId: string,
    options: { limit?: number } = {}
  ): Promise<CompanyReportDeliverySchedulerScan[]> {
    return await db
      .select()
      .from(companyReportDeliverySchedulerScans)
      .where(eq(companyReportDeliverySchedulerScans.companyId, companyId))
      .orderBy(desc(companyReportDeliverySchedulerScans.finishedAt))
      .limit(options.limit ?? 10);
  }

  async getLatestReportDeliverySchedulerScan(
    companyId: string
  ): Promise<CompanyReportDeliverySchedulerScan | undefined> {
    const [row] = await this.getReportDeliverySchedulerScans(companyId, { limit: 1 });
    return row;
  }

  async createReportDeliverySchedulerScan(
    scan: InsertCompanyReportDeliverySchedulerScan
  ): Promise<CompanyReportDeliverySchedulerScan> {
    const [row] = await db.insert(companyReportDeliverySchedulerScans).values(scan).returning();
    return row;
  }
}
