// DatabaseStorage part: B3 migration factory (batches, source files, rows, mapping templates).
// Domain classes are chained with `extends` and composed into DatabaseStorage in
// server/storage.ts (R20-09); import `storage` from "./storage", not these classes.
//
// Every method takes the company id and filters by it: a batch, file, row or template of another
// tenant is indistinguishable from a missing one (callers answer 404).

import {
  migrationBatchFiles,
  migrationBatchRows,
  migrationBatches,
  migrationMappingTemplates,
  type MigrationBatch,
  type MigrationBatchFile,
  type MigrationBatchRow,
  type MigrationMappingTemplate,
} from "@shared/schema";
import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { db } from "../db";
import type { LedgerTx } from "../ledger/types";
import { scopedGet } from "../tenancy";
import { FirmStorage } from "./firm";
import type {
  MigrationBatchInsert,
  MigrationBatchRowFilter,
  MigrationBatchRowInsert,
  MigrationCapacityRange,
  MigrationCapacityActuals,
} from "./types";

export class MigrationFactoryStorage extends FirmStorage {
  async createMigrationBatch(values: MigrationBatchInsert, tx: LedgerTx = db) {
    const [row] = await tx.insert(migrationBatches).values(values).returning();
    return row as MigrationBatch;
  }

  async getMigrationBatch(
    companyId: string,
    batchId: string,
    tx: LedgerTx = db
  ): Promise<MigrationBatch | undefined> {
    return scopedGet(migrationBatches, companyId, batchId, tx);
  }

  async listMigrationBatches(companyId: string): Promise<MigrationBatch[]> {
    return db
      .select()
      .from(migrationBatches)
      .where(eq(migrationBatches.companyId, companyId))
      .orderBy(sql`${migrationBatches.createdAt} DESC`);
  }

  /**
   * Update a batch only while it is in one of `fromStatuses` (null = any); returns the new row,
   * or undefined when the batch is missing or moved on (compare-and-set on `status`).
   */
  async updateMigrationBatchIf(
    companyId: string,
    batchId: string,
    fromStatuses: readonly string[] | null,
    patch: Partial<MigrationBatch>,
    tx: LedgerTx = db,
    attempt?: number
  ): Promise<MigrationBatch | undefined> {
    const conditions = [
      eq(migrationBatches.id, batchId),
      eq(migrationBatches.companyId, companyId),
    ];
    // The claim's fencing token: a reclaim bumps `attempt`, so a poster that lost its claim
    // matches no row here.
    if (attempt !== undefined) conditions.push(eq(migrationBatches.attempt, attempt));
    if (fromStatuses) conditions.push(inArray(migrationBatches.status, [...fromStatuses]));
    const [row] = await tx
      .update(migrationBatches)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(...conditions))
      .returning();
    return row as MigrationBatch | undefined;
  }

  /**
   * Take over a posting or reversing batch whose claim has had no heartbeat since `cutoff`
   * (restart mid-run). Compare-and-set: two recoverers cannot both win; a live claim returns
   * undefined.
   */
  async reclaimStaleMigrationBatch(
    companyId: string,
    batchId: string,
    cutoff: Date
  ): Promise<MigrationBatch | undefined> {
    const [row] = await db
      .update(migrationBatches)
      .set({
        claimedAt: new Date(),
        updatedAt: new Date(),
        attempt: sql`${migrationBatches.attempt} + 1`,
      })
      .where(
        and(
          eq(migrationBatches.id, batchId),
          eq(migrationBatches.companyId, companyId),
          inArray(migrationBatches.status, ["posting", "reversing"]),
          or(isNull(migrationBatches.claimedAt), lte(migrationBatches.claimedAt, cutoff))
        )
      )
      .returning();
    return row as MigrationBatch | undefined;
  }

  /** Every batch (all companies) stuck in posting or reversing since before `cutoff`. */
  async listStaleMigrationBatches(cutoff: Date): Promise<MigrationBatch[]> {
    return db
      .select()
      .from(migrationBatches)
      .where(
        and(
          inArray(migrationBatches.status, ["posting", "reversing"]),
          or(isNull(migrationBatches.claimedAt), lte(migrationBatches.claimedAt, cutoff))
        )
      );
  }

  async getMigrationBatchFiles(
    companyId: string,
    batchId: string,
    opts: { withContent?: boolean } = {}
  ): Promise<MigrationBatchFile[]> {
    const rows = await db
      .select()
      .from(migrationBatchFiles)
      .where(
        and(eq(migrationBatchFiles.companyId, companyId), eq(migrationBatchFiles.batchId, batchId))
      )
      .orderBy(asc(migrationBatchFiles.fileType));
    // The evidence text stays in the database; callers that only need metadata never carry it.
    return opts.withContent ? rows : rows.map((r) => ({ ...r, content: "" }));
  }

  async upsertMigrationBatchFile(
    values: typeof migrationBatchFiles.$inferInsert,
    tx: LedgerTx = db
  ): Promise<MigrationBatchFile> {
    const [row] = await tx
      .insert(migrationBatchFiles)
      .values(values)
      .onConflictDoUpdate({
        target: [migrationBatchFiles.batchId, migrationBatchFiles.fileType],
        set: {
          fileName: values.fileName,
          contentSha256: values.contentSha256,
          content: values.content,
          byteSize: values.byteSize,
          rowCount: values.rowCount,
          mapping: values.mapping,
          headers: values.headers,
          issues: values.issues,
          uploadedBy: values.uploadedBy,
          uploadedAt: new Date(),
        },
      })
      .returning();
    return row as MigrationBatchFile;
  }

  /** Replace every row of one file type of a batch (re-upload). */
  async replaceMigrationBatchRows(
    companyId: string,
    batchId: string,
    fileType: string,
    rows: MigrationBatchRowInsert[],
    tx: LedgerTx = db
  ): Promise<void> {
    await tx
      .delete(migrationBatchRows)
      .where(
        and(
          eq(migrationBatchRows.companyId, companyId),
          eq(migrationBatchRows.batchId, batchId),
          eq(migrationBatchRows.fileType, fileType)
        )
      );
    for (let i = 0; i < rows.length; i += 500) {
      await tx.insert(migrationBatchRows).values(rows.slice(i, i + 500));
    }
  }

  async getMigrationBatchRows(
    companyId: string,
    batchId: string,
    filter: MigrationBatchRowFilter = {},
    tx: LedgerTx = db
  ): Promise<MigrationBatchRow[]> {
    const conditions = [
      eq(migrationBatchRows.companyId, companyId),
      eq(migrationBatchRows.batchId, batchId),
    ];
    if (filter.fileType) conditions.push(eq(migrationBatchRows.fileType, filter.fileType));
    if (filter.status) conditions.push(eq(migrationBatchRows.status, filter.status));
    const q = tx
      .select()
      .from(migrationBatchRows)
      .where(and(...conditions))
      .orderBy(asc(migrationBatchRows.fileType), asc(migrationBatchRows.rowNo));
    if (filter.limit !== undefined) return q.limit(filter.limit).offset(filter.offset ?? 0);
    return q;
  }

  async getMigrationBatchRow(
    companyId: string,
    batchId: string,
    rowId: string,
    tx: LedgerTx = db
  ): Promise<MigrationBatchRow | undefined> {
    const [row] = await tx
      .select()
      .from(migrationBatchRows)
      .where(
        and(
          eq(migrationBatchRows.id, rowId),
          eq(migrationBatchRows.companyId, companyId),
          eq(migrationBatchRows.batchId, batchId)
        )
      )
      .limit(1);
    return row as MigrationBatchRow | undefined;
  }

  async updateMigrationBatchRow(
    companyId: string,
    batchId: string,
    rowId: string,
    patch: Partial<MigrationBatchRow>,
    tx: LedgerTx = db
  ): Promise<MigrationBatchRow | undefined> {
    const [row] = await tx
      .update(migrationBatchRows)
      .set(patch)
      .where(
        and(
          eq(migrationBatchRows.id, rowId),
          eq(migrationBatchRows.companyId, companyId),
          eq(migrationBatchRows.batchId, batchId)
        )
      )
      .returning();
    return row as MigrationBatchRow | undefined;
  }

  async countMigrationBatchRows(
    companyId: string,
    batchId: string
  ): Promise<Array<{ fileType: string; status: string; count: number }>> {
    const rows = await db
      .select({
        fileType: migrationBatchRows.fileType,
        status: migrationBatchRows.status,
        count: sql<number>`count(*)::int`,
      })
      .from(migrationBatchRows)
      .where(
        and(eq(migrationBatchRows.companyId, companyId), eq(migrationBatchRows.batchId, batchId))
      )
      .groupBy(migrationBatchRows.fileType, migrationBatchRows.status);
    return rows;
  }

  /** Import keys (of one file type) the company has already posted through any batch. */
  async getPostedMigrationKeys(
    companyId: string,
    keys: readonly string[],
    tx: LedgerTx = db
  ): Promise<Map<string, { batchId: string; rowId: string; postedRef: unknown }>> {
    const out = new Map<string, { batchId: string; rowId: string; postedRef: unknown }>();
    for (let i = 0; i < keys.length; i += 500) {
      const rows = await tx
        .select({
          key: migrationBatchRows.importKey,
          batchId: migrationBatchRows.batchId,
          rowId: migrationBatchRows.id,
          postedRef: migrationBatchRows.postedRef,
        })
        .from(migrationBatchRows)
        .where(
          and(
            eq(migrationBatchRows.companyId, companyId),
            eq(migrationBatchRows.status, "posted"),
            inArray(migrationBatchRows.importKey, keys.slice(i, i + 500))
          )
        );
      for (const r of rows) out.set(r.key, r);
    }
    return out;
  }

  async listMigrationMappingTemplates(
    companyId: string,
    sourceName?: string
  ): Promise<MigrationMappingTemplate[]> {
    const conditions = [eq(migrationMappingTemplates.companyId, companyId)];
    if (sourceName) conditions.push(eq(migrationMappingTemplates.sourceName, sourceName));
    return db
      .select()
      .from(migrationMappingTemplates)
      .where(and(...conditions))
      .orderBy(asc(migrationMappingTemplates.sourceName), asc(migrationMappingTemplates.fileType));
  }

  async upsertMigrationMappingTemplate(
    values: typeof migrationMappingTemplates.$inferInsert
  ): Promise<MigrationMappingTemplate> {
    const [row] = await db
      .insert(migrationMappingTemplates)
      .values(values)
      .onConflictDoUpdate({
        target: [
          migrationMappingTemplates.companyId,
          migrationMappingTemplates.sourceName,
          migrationMappingTemplates.fileType,
        ],
        set: { mapping: values.mapping, updatedAt: new Date() },
      })
      .returning();
    return row as MigrationMappingTemplate;
  }

  async deleteMigrationMappingTemplate(companyId: string, templateId: string): Promise<boolean> {
    const rows = await db
      .delete(migrationMappingTemplates)
      .where(
        and(
          eq(migrationMappingTemplates.companyId, companyId),
          eq(migrationMappingTemplates.id, templateId)
        )
      )
      .returning({ id: migrationMappingTemplates.id });
    return rows.length > 0;
  }

  /**
   * Capacity actuals over completed batches (completed_at in [from, to)) and every batch created
   * in the range. Platform-wide unless `companyId` is given; the founder dashboard reads it.
   */
  async migrationCapacityActuals(range: MigrationCapacityRange): Promise<MigrationCapacityActuals> {
    const company = range.companyId ? sql`AND company_id = ${range.companyId}` : sql``;
    const rows = await db.execute(sql`
      SELECT
        (SELECT count(*)::int FROM migration_batches
          WHERE created_at >= ${range.from} AND created_at < ${range.to} ${company}) AS created,
        count(*) FILTER (WHERE completed_at IS NOT NULL)::int AS completed,
        COALESCE(sum(estimated_hours) FILTER (WHERE completed_at IS NOT NULL), 0)::text AS estimated,
        COALESCE(sum(actual_hours), 0)::text AS actual,
        COALESCE(sum(wait_hours), 0)::text AS wait
      FROM migration_batches
      WHERE completed_at >= ${range.from} AND completed_at < ${range.to} ${company}`);
    const r =
      ((rows as unknown as { rows?: Array<Record<string, string | number>> }).rows ??
        (rows as unknown as Array<Record<string, string | number>>))[0] ?? {};
    const owners = await db.execute(sql`
      SELECT implementation_owner_user_id AS owner, count(*)::int AS batches,
             COALESCE(sum(estimated_hours), 0)::text AS estimated,
             COALESCE(sum(actual_hours), 0)::text AS actual,
             COALESCE(sum(wait_hours), 0)::text AS wait
        FROM migration_batches
       WHERE completed_at >= ${range.from} AND completed_at < ${range.to} ${company}
       GROUP BY implementation_owner_user_id
       ORDER BY implementation_owner_user_id NULLS LAST`);
    const ownerRows = ((owners as unknown as { rows?: Array<Record<string, string | number>> })
      .rows ?? (owners as unknown as Array<Record<string, string | number>>)) as Array<
      Record<string, string | number>
    >;
    return {
      from: range.from,
      to: range.to,
      createdBatches: Number(r.created ?? 0),
      completedBatches: Number(r.completed ?? 0),
      totalEstimatedHours: Number(r.estimated ?? 0),
      totalActualHours: Number(r.actual ?? 0),
      totalWaitHours: Number(r.wait ?? 0),
      byOwner: ownerRows.map((o) => ({
        ownerUserId: (o.owner as string | null) ?? null,
        batches: Number(o.batches),
        estimatedHours: Number(o.estimated),
        actualHours: Number(o.actual),
        waitHours: Number(o.wait),
      })),
    };
  }
}
