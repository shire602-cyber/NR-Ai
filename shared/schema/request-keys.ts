// Request keys (T-1099, migration 0185): a repeated save with one key posts once.
// Part of the shared/schema.ts barrel; import from "@shared/schema".

import { index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { users } from "./users";
import { companies } from "./companies";

/** One row per (company, user, key), written in the posting's transaction. Hash and ids only. */
export const requestKeys = pgTable(
  "request_keys",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    operation: text("operation").notNull(),
    /** SHA-256 of the operation, the target record and the canonical parsed body. */
    requestHash: text("request_hash").notNull(),
    /** Ids of what the first request created; nothing else. */
    result: jsonb("result")
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => ({
    uniq: uniqueIndex("uq_request_keys_company_user_key").on(
      table.companyId,
      table.userId,
      table.key
    ),
    createdIdx: index("idx_request_keys_created_at").on(table.createdAt),
  })
);
export type RequestKeyRow = typeof requestKeys.$inferSelect;
