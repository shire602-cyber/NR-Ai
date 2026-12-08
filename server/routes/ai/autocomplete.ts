// Autocomplete (accounts, customers, merchants, descriptions) and smart-suggest handlers.
// Handlers moved from ai.routes.ts (R20-09); the route registrations (paths and
// middleware order) stay in ai.routes.ts.
import { DATA_BLOCK_INSTRUCTION, wrapUserData } from "../../services/ai/data-blocks";
import type { Request, Response } from "express";
import { classifyOcrReceipt } from "../../services/receipt-autopilot.service";

import { resolveModel } from "../../services/ai/model-router";
import { storage } from "../../storage";
import { db } from "../../db";
import { sql, type SQL } from "drizzle-orm";
import { errorMessage } from "../../errors";
import { AiHandlerContext, ProviderCallTracker, log, sendAiError } from "./shared";

const MAX_DESCRIPTION_LIMIT = 100;

/** Escape LIKE metacharacters so user input is matched literally. */
function escapeLike(v: string): string {
  return v.replace(/[\\%_]/g, (ch) => "\\" + ch);
}

/** Clamp the requested row count to 0..MAX_DESCRIPTION_LIMIT (default 10 when unparsable). */
function clampLimit(limit: unknown): number {
  const n = Math.floor(Number(limit));
  return Math.min(Math.max(Number.isFinite(n) ? n : 10, 0), MAX_DESCRIPTION_LIMIT);
}

function rowsOf<R>(result: unknown): R[] {
  return ((result as { rows?: R[] }).rows ?? (result as R[])) as R[];
}

/** GET /api/autocomplete/accounts */
export const handleGetAutocompleteAccounts = async (req: Request, res: Response) => {
  try {
    const { companyId, query, type, limit = 10 } = req.query;
    const userId = req.user!.id;

    if (!companyId) {
      return res
        .status(400)
        .json({ code: "COMPANY_ID_REQUIRED", message: "Company ID is required" });
    }

    // Verify company access
    const companyUsers = await storage.getCompanyUsersByCompanyId(companyId as string);
    if (!companyUsers.some((cu) => cu.userId === userId)) {
      return res.status(404).json({ code: "COMPANY_NOT_FOUND", message: "Company not found" });
    }

    let accounts = await storage.getAccountsByCompanyId(companyId as string);

    // Filter by type if specified
    if (type) {
      accounts = accounts.filter((a) => a.type === type);
    }

    // Filter by query if specified
    if (query) {
      const q = (query as string).toLowerCase();
      accounts = accounts.filter(
        (a) =>
          a.nameEn.toLowerCase().includes(q) || (a.nameAr && a.nameAr.toLowerCase().includes(q))
      );
    }

    // Sort by relevance (exact matches first) and limit
    accounts.sort((a, b) => {
      const qLower = ((query as string) || "").toLowerCase();
      const aExact = a.nameEn.toLowerCase().startsWith(qLower) ? 0 : 1;
      const bExact = b.nameEn.toLowerCase().startsWith(qLower) ? 0 : 1;
      return aExact - bExact;
    });

    res.json(
      accounts.slice(0, Number(limit)).map((a) => ({
        id: a.id,
        nameEn: a.nameEn,
        nameAr: a.nameAr,
        type: a.type,
        description: `${a.type.charAt(0).toUpperCase() + a.type.slice(1)} Account`,
      }))
    );
  } catch (error: unknown) {
    sendAiError(res, error);
  }
};

/** GET /api/autocomplete/customers */
export const handleGetAutocompleteCustomers = async (req: Request, res: Response) => {
  try {
    const { companyId, query, limit = 10 } = req.query;
    const userId = req.user!.id;

    if (!companyId) {
      return res
        .status(400)
        .json({ code: "COMPANY_ID_REQUIRED", message: "Company ID is required" });
    }

    // Verify company access
    const companyUsers = await storage.getCompanyUsersByCompanyId(companyId as string);
    if (!companyUsers.some((cu) => cu.userId === userId)) {
      return res.status(404).json({ code: "COMPANY_NOT_FOUND", message: "Company not found" });
    }

    // T-731: one scoped, grouped, limited query (the T-660 pattern) instead of loading every
    // invoice per keystroke. Same grouping (case-insensitive name), same name/TRN shown (the most
    // recent invoice's), same match (name or TRN contains the text), frequency ranking.
    const q = query ? String(query).toLowerCase() : "";
    const filter = q
      ? sql`WHERE lower(name) LIKE ${"%" + escapeLike(q) + "%"} ESCAPE '\\'
              OR lower(coalesce(trn, '')) LIKE ${"%" + escapeLike(q) + "%"} ESCAPE '\\'`
      : sql``;
    const rows = await db.execute(sql`
      SELECT name, trn, count FROM (
        SELECT (array_agg(customer_name ORDER BY date DESC, id))[1] AS name,
               (array_agg(customer_trn ORDER BY date DESC, id))[1] AS trn,
               count(*)::int AS count
        FROM invoices
        WHERE company_id = ${companyId as string}
        GROUP BY lower(customer_name)
      ) c
      ${filter}
      ORDER BY count DESC, lower(name) ASC
      LIMIT ${clampLimit(limit)}`);

    res.json(
      rowsOf<{ name: string; trn: string | null; count: number }>(rows).map((c) => ({
        name: c.name,
        trn: c.trn,
        invoiceCount: Number(c.count),
      }))
    );
  } catch (error: unknown) {
    sendAiError(res, error);
  }
};

/** GET /api/autocomplete/merchants */
export const handleGetAutocompleteMerchants = async (req: Request, res: Response) => {
  try {
    const { companyId, query, limit = 10 } = req.query;
    const userId = req.user!.id;

    if (!companyId) {
      return res
        .status(400)
        .json({ code: "COMPANY_ID_REQUIRED", message: "Company ID is required" });
    }

    // Verify company access
    const companyUsers = await storage.getCompanyUsersByCompanyId(companyId as string);
    if (!companyUsers.some((cu) => cu.userId === userId)) {
      return res.status(404).json({ code: "COMPANY_NOT_FOUND", message: "Company not found" });
    }

    // T-731: scoped, grouped, limited SQL (T-660 pattern). The category and last amount come
    // from the most recent receipt of each merchant (case-insensitive).
    const q = query ? String(query).toLowerCase() : "";
    const filter = q ? sql`WHERE lower(name) LIKE ${"%" + escapeLike(q) + "%"} ESCAPE '\\'` : sql``;
    const rows = await db.execute(sql`
      SELECT name, category, count, last_amount FROM (
        SELECT (array_agg(merchant ORDER BY created_at DESC, id))[1] AS name,
               (array_agg(category ORDER BY created_at DESC, id))[1] AS category,
               count(*)::int AS count,
               (array_agg(coalesce(amount, 0) + coalesce(vat_amount, 0)
                          ORDER BY created_at DESC, id))[1] AS last_amount
        FROM receipts
        WHERE company_id = ${companyId as string} AND merchant IS NOT NULL AND merchant <> ''
        GROUP BY lower(merchant)
      ) m
      ${filter}
      ORDER BY count DESC, lower(name) ASC
      LIMIT ${clampLimit(limit)}`);

    res.json(
      rowsOf<{ name: string; category: string | null; count: number; last_amount: string }>(
        rows
      ).map((m) => ({
        name: m.name,
        category: m.category,
        receiptCount: Number(m.count),
        lastAmount: Math.round((Number(m.last_amount) || 0) * 100) / 100,
      }))
    );
  } catch (error: unknown) {
    sendAiError(res, error);
  }
};

/** GET /api/autocomplete/descriptions */
export const handleGetAutocompleteDescriptions = async (req: Request, res: Response) => {
  try {
    const { companyId, query, type, limit = 10 } = req.query;
    const userId = req.user!.id;

    if (!companyId) {
      return res
        .status(400)
        .json({ code: "COMPANY_ID_REQUIRED", message: "Company ID is required" });
    }

    // Verify company access
    const companyUsers = await storage.getCompanyUsersByCompanyId(companyId as string);
    if (!companyUsers.some((cu) => cu.userId === userId)) {
      return res.status(404).json({ code: "COMPANY_NOT_FOUND", message: "Company not found" });
    }

    // T-660: aggregate in SQL (one grouped, filtered, limited query) instead of loading the
    // whole journal/invoice history into Node on every keystroke. Same sources, same
    // normalisation (lower + trim), same ranking (frequency desc) as the old in-memory pass.
    const sources: SQL[] = [];
    if (!type || type === "journal") {
      sources.push(
        sql`SELECT lower(btrim(memo)) AS text FROM journal_entries
            WHERE company_id = ${companyId as string} AND memo IS NOT NULL AND memo <> ''`
      );
    }
    if (!type || type === "invoice") {
      sources.push(
        sql`SELECT lower(btrim(il.description)) AS text FROM invoice_lines il
            JOIN invoices i ON i.id = il.invoice_id
            WHERE i.company_id = ${companyId as string} AND il.description <> ''`
      );
    }

    let results: Array<{ text: string; count: number }> = [];
    if (sources.length > 0) {
      const q = query ? String(query).toLowerCase() : "";
      const filter = q ? sql`WHERE text LIKE ${"%" + escapeLike(q) + "%"} ESCAPE '\\'` : sql``;
      const max = Math.min(Math.max(Math.floor(Number(limit)) || 0, 0), MAX_DESCRIPTION_LIMIT);
      const rows = await db.execute(sql`
        SELECT text, count(*)::int AS count FROM (${sql.join(sources, sql` UNION ALL `)}) d
        ${filter}
        GROUP BY text
        ORDER BY count(*) DESC, text ASC
        LIMIT ${max}`);
      results = (
        (rows as unknown as { rows?: Array<{ text: string; count: number }> }).rows ??
        (rows as unknown as Array<{ text: string; count: number }>)
      ).map((r) => ({ text: r.text, count: Number(r.count) }));
    }

    res.json(
      results.map((d) => ({
        text: d.text.charAt(0).toUpperCase() + d.text.slice(1),
        usageCount: d.count,
      }))
    );
  } catch (error: unknown) {
    sendAiError(res, error);
  }
};

/** POST /api/ai/smart-suggest */
export function handlePostAiSmartSuggest({ getAI }: Pick<AiHandlerContext, "getAI">) {
  return async (req: Request, res: Response) => {
    const providerCall = new ProviderCallTracker();
    try {
      const { companyId, context, fieldType, currentValue: _currentValue } = req.body;
      const userId = req.user!.id;

      if (!companyId || !context || !fieldType) {
        return res.status(400).json({
          code: "AUTOCOMPLETE_INPUT_REQUIRED",
          message: "Company ID, context, and fieldType are required",
        });
      }

      // Verify company access
      const hasAccess = await storage.hasCompanyAccess(userId, companyId);
      if (!hasAccess) {
        return res.status(404).json({ code: "COMPANY_NOT_FOUND", message: "Company not found" });
      }

      const accounts = await storage.getAccountsByCompanyId(companyId);

      // Build context-aware suggestions
      const suggestions: Array<{
        value: string;
        label: string;
        confidence: number;
        reason: string;
      }> = [];

      if (fieldType === "account" && context.merchant) {
        // Phase 2: ask the internal classifier first. If it has a high-confidence
        // suggestion we surface it before the merchant-history lookup.
        try {
          const internal = await classifyOcrReceipt(companyId, {
            merchant: context.merchant,
            amount: parseFloat(String(context.amount || 0)) || 0,
            lineItems: [],
          });
          if (internal.method !== "openai" && internal.confidence >= 0.8) {
            const expenseAccounts = accounts.filter((a) => a.type === "expense");
            const matched = internal.accountId
              ? expenseAccounts.find((a) => a.id === internal.accountId)
              : expenseAccounts.find((a) =>
                  a.nameEn.toLowerCase().includes(internal.category.toLowerCase())
                );
            if (matched) {
              suggestions.push({
                value: matched.id,
                label: matched.nameEn,
                confidence: internal.confidence,
                reason: `${internal.reason} (${internal.method})`,
              });
            }
          }
        } catch (err: unknown) {
          log.warn({ err: errorMessage(err) }, "smart-suggest internal classifier failed");
        }

        // Learn from past categorizations for this merchant
        const receipts = await storage.getReceiptsByCompanyId(companyId);
        const merchantReceipts = receipts.filter(
          (r) => r.merchant?.toLowerCase() === context.merchant.toLowerCase() && r.journalEntryId
        );

        if (merchantReceipts.length > 0) {
          // Single batched fetch instead of one query per receipt.
          const entryIds = merchantReceipts
            .map((r) => r.journalEntryId)
            .filter((id): id is string => Boolean(id));
          const allLines = await storage.getJournalLinesByEntryIds(entryIds);
          const accountCounts = new Map<string, number>();
          for (const line of allLines) {
            const account = accounts.find((a) => a.id === line.accountId);
            if (account && account.type === "expense") {
              accountCounts.set(account.id, (accountCounts.get(account.id) || 0) + 1);
            }
          }

          const sorted = Array.from(accountCounts.entries()).sort((a, b) => b[1] - a[1]);
          for (const [accountId, count] of sorted.slice(0, 3)) {
            const account = accounts.find((a) => a.id === accountId);
            if (account) {
              suggestions.push({
                value: accountId,
                label: account.nameEn,
                confidence: Math.min(0.9, count / merchantReceipts.length),
                reason: `Used ${count} times for "${context.merchant}"`,
              });
            }
          }
        }

        // Use AI for unknown merchants
        if (suggestions.length === 0 && context.merchant) {
          const expenseAccounts = accounts.filter((a) => a.type === "expense");
          const prompt = `Given a UAE business expense, suggest the most appropriate expense account from this list:
${expenseAccounts.map((a) => `- ${a.nameEn}`).join("\n")}

${DATA_BLOCK_INSTRUCTION}
${wrapUserData("merchant", context.merchant, 200)}${context.category ? `\n${wrapUserData("category", context.category, 100)}` : ""}

Respond with just the account name, nothing else.`;

          providerCall.begin();
          const response = await getAI(req, "categorize").chat.completions.create({
            model: resolveModel("categorize"),
            messages: [{ role: "user", content: prompt }],
            temperature: 0.3,
            max_tokens: 50,
          });
          providerCall.end();

          const suggestedName = response.choices[0]?.message?.content?.trim();
          const matchedAccount = expenseAccounts.find(
            (a) => a.nameEn.toLowerCase() === suggestedName?.toLowerCase()
          );

          if (matchedAccount) {
            suggestions.push({
              value: matchedAccount.id,
              label: matchedAccount.nameEn,
              confidence: 0.7,
              reason: "AI suggestion based on merchant name",
            });
          }
        }
      }

      if (fieldType === "category" && context.merchant) {
        // UAE-specific expense categories
        const categories = [
          "Office Supplies",
          "Utilities",
          "Travel",
          "Meals & Entertainment",
          "Rent",
          "Marketing",
          "Equipment",
          "Professional Services",
          "Insurance",
          "Maintenance",
          "Communication",
          "Other",
        ];

        const prompt = `For a UAE business expense, suggest the most appropriate expense category from: ${categories.join(", ")}

${DATA_BLOCK_INSTRUCTION}
${wrapUserData("merchant", context.merchant, 200)}

Respond with just the category name, nothing else.`;

        providerCall.begin();
        const response = await getAI(req, "categorize").chat.completions.create({
          model: resolveModel("categorize"),
          messages: [{ role: "user", content: prompt }],
          temperature: 0.3,
          max_tokens: 30,
        });
        providerCall.end();

        const suggestedCategory = response.choices[0]?.message?.content?.trim();
        if (
          suggestedCategory &&
          categories.some((c) => c.toLowerCase() === suggestedCategory.toLowerCase())
        ) {
          suggestions.push({
            value: suggestedCategory,
            label: suggestedCategory,
            confidence: 0.8,
            reason: "AI suggestion based on merchant type",
          });
        }
      }

      res.json({ suggestions });
    } catch (error: unknown) {
      log.error({ err: error }, "Smart suggest error");
      sendAiError(res, error, providerCall);
    }
  };
}
