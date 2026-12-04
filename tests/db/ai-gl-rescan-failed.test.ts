/**
 * T-220 / T-221: a queue row written because the AI provider failed (or no key was set) is
 * re-classified in place on a later scan, instead of being skipped forever by the `q.id IS NULL`
 * join, and the retries are bounded.
 *
 * The scan writes ai_gl_queue only; it never touches the journal.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { describeCategorisationReason } from "../../shared/server-copy";
import { accountByCode, useHarness, type Tenant } from "./harness";

process.env.OPENAI_API_KEY = "sk-test-t220";

type Mode =
  | "throw"
  | "auth401"
  | "bad400"
  | "quota"
  | "ok"
  | "badAccount"
  | "badJson"
  | "typeError";
const provider = vi.hoisted(() => ({
  mode: "throw" as Mode,
  accountId: "",
  calls: 0,
  onCall: undefined as undefined | (() => Promise<void>),
  seq: [] as Mode[],
  realMeter: false,
}));

vi.mock("../../server/services/ai/openai-client", async () => {
  const actual = await vi.importActual<any>("../../server/services/ai/openai-client");
  return {
    ...actual,
    createOpenAI: () => ({
      chat: {
        completions: {
          create: async () => {
            provider.calls++;
            if (provider.seq.length) provider.mode = provider.seq.shift()!;
            if (provider.onCall) await provider.onCall();
            if (provider.mode === "throw") {
              throw Object.assign(new Error("upstream 503 secret-provider-detail"), {
                status: 503,
              });
            }
            if (provider.mode === "auth401") {
              throw Object.assign(
                new Error("401 Incorrect API key sk-live-abc123 for openai; check billing"),
                { status: 401 }
              );
            }
            if (provider.mode === "bad400") {
              throw Object.assign(new Error("400 context length exceeded"), { status: 400 });
            }
            if (provider.mode === "typeError") throw new TypeError("stray, before any answer");
            if (provider.mode === "quota") {
              throw Object.assign(new Error("monthly cap"), { code: "AI_QUOTA_EXCEEDED" });
            }
            const content =
              provider.mode === "badJson"
                ? "this is not json"
                : JSON.stringify({
                    accountId: provider.mode === "badAccount" ? "not-a-uuid" : provider.accountId,
                    accountName: provider.mode === "badAccount" ? "No such account" : "Office",
                    category: "expense",
                    confidence: provider.mode === "badAccount" ? 0 : 0.9,
                    reason: "Looks like office spend",
                  });
            return { choices: [{ message: { content } }] };
          },
        },
      },
    }),
  };
});
vi.mock("../../server/services/ai/usage-meter", async () => {
  const actual = await vi.importActual<any>("../../server/services/ai/usage-meter");
  return {
    ...actual,
    // T-498: one test runs the real wrapper so a repeated prompt is served from its cache.
    createMeteredOpenAI: (client: unknown, ctx: unknown) =>
      provider.realMeter ? actual.createMeteredOpenAI(client, ctx) : client,
  };
});

const h = useHarness();

beforeEach(() => {
  provider.seq = [];
});

async function setup(name: string) {
  const t = await h.createTenant({ name });
  const gl = await accountByCode(t, "1020");
  const [bank] = await h.sql<{ id: string }>(
    `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
     VALUES ($1, 'Rescan bank', 'Other', 'AED', $2) RETURNING id`,
    [t.company.id, gl.id]
  );
  return { t, gl, bankId: bank.id, expense: await accountByCode(t, "5000") };
}

async function bankLine(
  t: Tenant,
  description: string,
  bankId: string,
  glId: string,
  date = "2026-10-05"
) {
  const [line] = await h.sql<{ id: string }>(
    `INSERT INTO bank_transactions
       (company_id, bank_statement_account_id, bank_account_id, transaction_date, description, amount)
     VALUES ($1, $2, $3, $5, $4, -60) RETURNING id`,
    [t.company.id, bankId, glId, description, date]
  );
  return line.id;
}

async function queueFor(lineId: string) {
  return h.sql<any>(
    `SELECT id, status, suggested_account_id, ai_confidence::float8 AS ai_confidence, ai_reason,
            journal_entry_id, claimed_at, few_shot_examples_used AS attempts
       FROM ai_gl_queue WHERE bank_transaction_id = $1`,
    [lineId]
  );
}

async function seedQueue(
  t: Tenant,
  lineId: string,
  status: string,
  opts: { claimed?: boolean; reason?: string } = {}
) {
  await h.sql(
    `INSERT INTO ai_gl_queue (company_id, bank_transaction_id, description, amount,
                              transaction_date, ai_confidence, ai_reason, status, claimed_at)
     VALUES ($1, $2, 'seed', 60, '2026-10-05', 0, $3, $4, ${opts.claimed ? "now()" : "NULL"})`,
    [t.company.id, lineId, opts.reason ?? "seeded", status]
  );
}

async function scan(t: Tenant) {
  const { scanAndClassifyTransactions } =
    await import("../../server/services/autonomous-gl.service");
  return scanAndClassifyTransactions(t.company.id);
}

describe("T-220 AI GL scan re-classifies failed rows", () => {
  it("[T-220] a row stored by a provider failure gets a suggestion on the next scan, in place", async () => {
    const { t, gl, bankId, expense } = await setup("AiGlRescan");
    const failedLine = await bankLine(t, "T-220 FAILED ROW", bankId, gl.id);
    const reviewedLine = await bankLine(t, "T-220 REVIEWED ROW", bankId, gl.id);
    await seedQueue(t, reviewedLine, "rejected");
    provider.accountId = expense.id;

    // 1. The provider throws: the failed line is stored with zero confidence and no suggestion.
    provider.mode = "throw";
    await scan(t);
    const [failed1] = await queueFor(failedLine);
    expect(failed1.ai_confidence).toBe(0);
    expect(failed1.suggested_account_id).toBeNull();
    expect(failed1.ai_reason).not.toContain("secret-provider-detail");
    expect(failed1.ai_reason).not.toContain("503");

    // 2. The provider recovers: the same row is classified in place.
    provider.mode = "ok";
    const res = await scan(t);
    expect(res.aiClassified).toBe(1);
    const rows = await queueFor(failedLine);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(failed1.id);
    expect(rows[0].suggested_account_id).toBe(expense.id);
    expect(rows[0].ai_confidence).toBeCloseTo(0.9);
    expect(rows[0].status).toBe("pending_review");
    expect(rows[0].journal_entry_id).toBeNull();

    // 3. A reviewed row is left exactly as it was.
    const [reviewed] = await queueFor(reviewedLine);
    expect(reviewed.status).toBe("rejected");
    expect(reviewed.suggested_account_id).toBeNull();
    expect(reviewed.ai_reason).toBe("seeded");

    // 4. No duplicate rows and no journal entries from a scan.
    const [{ n }] = await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM ai_gl_queue WHERE company_id = $1`,
      [t.company.id]
    );
    expect(Number(n)).toBe(2);
    const [{ je }] = await h.sql<{ je: string }>(
      `SELECT count(*)::text AS je FROM journal_entries WHERE company_id = $1 AND source = 'ai_gl'`,
      [t.company.id]
    );
    expect(Number(je)).toBe(0);

    // 5. A third scan changes nothing (the row now has a suggestion).
    const callsBefore = provider.calls;
    await scan(t);
    expect(provider.calls).toBe(callsBefore);
  });

  it("[T-220] a row claimed during the provider call, and another tenant's failed row, stay untouched", async () => {
    const { t, gl, bankId, expense } = await setup("AiGlRescanClaim");
    const other = await setup("AiGlRescanOther");
    const claimLine = await bankLine(t, "T-220 CLAIM RACE", bankId, gl.id);
    const otherLine = await bankLine(other.t, "T-220 OTHER TENANT", other.bankId, other.gl.id);
    await seedQueue(t, claimLine, "pending_review");
    await seedQueue(other.t, otherLine, "pending_review");
    provider.accountId = expense.id;
    provider.mode = "ok";
    // The poster claims the row while the model is still answering.
    provider.onCall = async () => {
      await h.sql(`UPDATE ai_gl_queue SET claimed_at = now() WHERE bank_transaction_id = $1`, [
        claimLine,
      ]);
    };
    try {
      const res = await scan(t);
      expect(res.aiClassified).toBe(0);
    } finally {
      provider.onCall = undefined;
    }
    const [claimed] = await queueFor(claimLine);
    expect(claimed.suggested_account_id).toBeNull();
    expect(claimed.ai_reason).toBe("seeded");
    expect(claimed.claimed_at).not.toBeNull();
    const [foreign] = await queueFor(otherLine);
    expect(foreign.suggested_account_id).toBeNull();
    expect(foreign.ai_reason).toBe("seeded");
    expect(foreign.attempts).toBe(0);
  });

  it("[T-221] a row whose output is always unusable stops being retried after the bound", async () => {
    const { MAX_CLASSIFY_ATTEMPTS } = await import("../../server/services/autonomous-gl.service");
    const { t, gl, bankId } = await setup("AiGlRescanBound");
    const line = await bankLine(t, "T-221 ALWAYS FAILS", bankId, gl.id);
    provider.mode = "badJson";
    provider.calls = 0;
    for (let i = 0; i < MAX_CLASSIFY_ATTEMPTS + 3; i++) await scan(t);
    expect(provider.calls).toBe(MAX_CLASSIFY_ATTEMPTS);
    const rows = await queueFor(line);
    expect(rows).toHaveLength(1);
    expect(rows[0].attempts).toBe(MAX_CLASSIFY_ATTEMPTS);
    expect(rows[0].suggested_account_id).toBeNull();
    // T-237: the attempt that used the last try carries its own reason code.
    expect(describeCategorisationReason(rows[0].ai_reason)?.key).toBe(
      "categorise.operator.maxAttemptsReached"
    );
    const before = provider.calls;
    await scan(t);
    expect(provider.calls).toBe(before);
  });

  it("[T-221] unparseable JSON counts as an attempt; an unusable account is stored null and not retried", async () => {
    const { t, gl, bankId, expense } = await setup("AiGlRescanBad");
    const jsonLine = await bankLine(t, "T-221 BAD JSON", bankId, gl.id);
    provider.accountId = expense.id;

    provider.mode = "badJson";
    await scan(t);
    await scan(t);
    const [j] = await queueFor(jsonLine);
    expect(j.attempts).toBe(2);
    expect(j.suggested_account_id).toBeNull();

    // The model answers, but with an id that is not in the chart: stored as null, no retry loop.
    provider.mode = "badAccount";
    await scan(t);
    const [bad] = await queueFor(jsonLine);
    expect(bad.suggested_account_id).toBeNull();
    expect(bad.ai_confidence).toBeGreaterThan(0);
    const before = provider.calls;
    await scan(t);
    expect(provider.calls).toBe(before);
  });

  it("[T-220] a stored legacy provider-error reason is hidden from the customer", async () => {
    const { t, gl, bankId } = await setup("AiGlRescanLegacy");
    const line = await bankLine(t, "T-220 LEGACY", bankId, gl.id);
    await seedQueue(t, line, "pending_review", {
      reason: "AI classification error: Incorrect API key sk-live-xyz",
    });
    const res = await t.as.get(`/api/companies/${t.company.id}/ai-gl/queue?status=pending_review`);
    const item = (res.body as any[]).find((r) => r.bank_transaction_id === line);
    // T-237: the raw text is masked in the response itself, not only in the message params.
    expect(item.ai_reason_message.key).toBe("categorise.operator.error");
    expect(JSON.stringify(item)).not.toMatch(/sk-live|Incorrect API key/);
  });

  it("[T-237] a provider 401 leaves no provider text in the row, the audit log or the queue JSON, and no attempt is used", async () => {
    const { t, gl, bankId } = await setup("AiGlLeak401");
    const line = await bankLine(t, "T-237 AUTH", bankId, gl.id);
    provider.mode = "auth401";
    await scan(t);
    const rows = await queueFor(line);
    expect(rows).toHaveLength(1);
    expect(rows[0].attempts).toBe(0);
    // (Registration's own audit row mentions the billing cycle, so look at the AI rows only.)
    const audit = await h.sql<any>(
      `SELECT * FROM audit_logs WHERE company_id = $1 AND action LIKE 'ai_gl%'`,
      [t.company.id]
    );
    const res = await t.as.get(`/api/companies/${t.company.id}/ai-gl/queue`);
    for (const blob of [JSON.stringify(rows), JSON.stringify(audit), JSON.stringify(res.body)]) {
      expect(blob).not.toMatch(/sk-|billing|openai/i);
    }
  });

  it("[T-237] provider 503 and a missing key leave the attempt count unchanged on an existing row", async () => {
    const { t, gl, bankId } = await setup("AiGl503");
    const line = await bankLine(t, "T-237 OUTAGE", bankId, gl.id);
    provider.mode = "badJson";
    await scan(t);
    expect((await queueFor(line))[0].attempts).toBe(1);
    provider.mode = "throw";
    await scan(t);
    await scan(t);
    const [row] = await queueFor(line);
    expect(row.attempts).toBe(1);
    expect(row.status).toBe("pending_review");
    expect(row.ai_reason).not.toContain("secret-provider-detail");
  });

  it("[T-237] the breaker stops model calls after 3 consecutive provider failures, new rows included", async () => {
    const { MAX_CONSECUTIVE_PROVIDER_FAILURES } =
      await import("../../server/services/autonomous-gl.service");
    const { t, gl, bankId } = await setup("AiGlBreaker");
    const lines: string[] = [];
    for (let i = 0; i < 6; i++) lines.push(await bankLine(t, `T-237 BREAKER ${i}`, bankId, gl.id));
    const queued = async () =>
      h.sql<any>(
        `SELECT bank_transaction_id, few_shot_examples_used AS attempts, ai_reason
           FROM ai_gl_queue WHERE company_id = $1`,
        [t.company.id]
      );
    provider.mode = "throw";
    provider.calls = 0;
    const res = await scan(t);
    expect(provider.calls).toBe(MAX_CONSECUTIVE_PROVIDER_FAILURES);
    expect(res.stoppedEarly).toBe(true);
    // T-493: the three rows the open breaker skipped are reported as left for the next scan.
    expect(res.remaining).toBe(3);
    // Only the three rows that were tried have a queue row: attempts 0, "will be retried".
    const rows = await queued();
    expect(rows).toHaveLength(3);
    for (const r of rows) {
      expect(r.attempts).toBe(0);
      expect(describeCategorisationReason(r.ai_reason)?.key).toBe("categorise.operator.error");
    }
    expect(lines.filter((l) => !rows.some((r) => r.bank_transaction_id === l))).toHaveLength(3);
    // The next scan gets its own streak: exactly 3 more calls, not one per remaining row.
    provider.calls = 0;
    await scan(t);
    expect(provider.calls).toBe(MAX_CONSECUTIVE_PROVIDER_FAILURES);
  });

  it("[T-237] a systemic 400 trips the breaker too: 6 new rows make 3 calls, not 6", async () => {
    const { t, gl, bankId } = await setup("AiGlBreaker400");
    for (let i = 0; i < 6; i++) await bankLine(t, `T-237 SYSTEMIC ${i}`, bankId, gl.id);
    provider.mode = "bad400";
    provider.calls = 0;
    const res = await scan(t);
    expect(provider.calls).toBe(3);
    expect(res.stoppedEarly).toBe(true);
    // The tripped breaker means the 400s were systemic: no item paid an attempt for them.
    const rows = await h.sql<any>(
      `SELECT few_shot_examples_used AS attempts FROM ai_gl_queue WHERE company_id = $1`,
      [t.company.id]
    );
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r.attempts).toBe(0);
    // Later scans keep failing systemically and still never advance any item's attempts.
    await scan(t);
    await scan(t);
    const after = await h.sql<any>(
      `SELECT few_shot_examples_used AS attempts FROM ai_gl_queue WHERE company_id = $1`,
      [t.company.id]
    );
    for (const r of after) expect(r.attempts).toBe(0);
  });

  it("[T-237] free rule matching still runs while the breaker is open", async () => {
    const { t, gl, bankId, expense } = await setup("AiGlBreakerRules");
    await h.sql(
      `INSERT INTO ai_company_rules (company_id, merchant_pattern, account_id, confidence, is_active)
       VALUES ($1, 't-237 ruled', $2, 0.95, true)`,
      [t.company.id, expense.id]
    );
    for (let i = 0; i < 4; i++) await bankLine(t, `T-237 MODEL ${i}`, bankId, gl.id);
    const ruled: string[] = [];
    for (let i = 0; i < 3; i++) ruled.push(await bankLine(t, `T-237 RULED ${i}`, bankId, gl.id));
    provider.mode = "throw";
    provider.calls = 0;
    const res = await scan(t);
    expect(res.stoppedEarly).toBe(true);
    expect(provider.calls).toBe(3);
    expect(res.ruleMatched).toBe(3);
    for (const id of ruled) {
      const [row] = await queueFor(id);
      expect(row.suggested_account_id).toBe(expense.id);
    }
  });

  it("[T-237] a 400 counts as an attempt once a model answer was seen in the run", async () => {
    const { t, gl, bankId, expense } = await setup("AiGl400");
    provider.accountId = expense.id;
    const line = await bankLine(t, "T-237 CONTEXT OVERFLOW", bankId, gl.id);
    provider.mode = "bad400";
    await scan(t);
    // T-493: a run where every call 400s says nothing about the row.
    expect((await queueFor(line))[0].attempts).toBe(0);
    // A fresh row is tried first and answered, so the later 400 on the failed row now counts.
    await bankLine(t, "T-493 FRESH ANSWERED", bankId, gl.id);
    provider.seq = ["ok", "bad400"];
    await scan(t);
    expect((await queueFor(line))[0].attempts).toBe(1);
  });

  it("[T-493] failed rows are tried after fresh ones, so they cannot starve a capped scan", async () => {
    const { t, gl, bankId, expense } = await setup("AiGlOrder");
    provider.accountId = expense.id;
    const failed = await bankLine(t, "T-493 OLD FAILED", bankId, gl.id, "2026-10-09");
    await seedQueue(t, failed, "pending_review");
    const fresh = await bankLine(t, "T-493 FRESH", bankId, gl.id, "2026-10-01");
    provider.mode = "ok";
    const { scanAndClassifyTransactions } =
      await import("../../server/services/autonomous-gl.service");
    const res = await scanAndClassifyTransactions(t.company.id, { maxModelCalls: 1 });
    expect(res.aiClassified).toBe(1);
    expect((await queueFor(fresh))[0].suggested_account_id).toBe(expense.id);
    expect((await queueFor(failed))[0].suggested_account_id).toBeNull();
    expect(res.remaining).toBe(1);
  });

  it("[T-493] a failed flush of held rejections does not insert the saved row a second time", async () => {
    const { t, gl, bankId, expense } = await setup("AiGlFlushOnce");
    provider.accountId = expense.id;
    await h.sql(
      `CREATE OR REPLACE FUNCTION t493_boom() RETURNS trigger AS $$
       BEGIN
         IF NEW.description = 'T-493 FLUSH BOOM' THEN RAISE EXCEPTION 't493 boom'; END IF;
         RETURN NEW;
       END; $$ LANGUAGE plpgsql`
    );
    await h.sql(
      `CREATE TRIGGER t493_boom_trg BEFORE INSERT ON ai_gl_queue
       FOR EACH ROW EXECUTE FUNCTION t493_boom()`
    );
    try {
      await bankLine(t, "T-493 FLUSH BOOM", bankId, gl.id, "2026-10-09");
      const good = await bankLine(t, "T-493 SAVED ONCE", bankId, gl.id, "2026-10-01");
      provider.seq = ["bad400", "ok"];
      await scan(t).catch(() => undefined);
      expect(await queueFor(good)).toHaveLength(1);
    } finally {
      await h.sql(`DROP TRIGGER IF EXISTS t493_boom_trg ON ai_gl_queue`);
      await h.sql(`DROP FUNCTION IF EXISTS t493_boom()`);
    }
  });

  it("[T-493] an exit by exception still settles the held rejections", async () => {
    const { t, gl, bankId, expense } = await setup("AiGlFinally");
    provider.accountId = expense.id;
    const lines = [
      await bankLine(t, "T-493 F1", bankId, gl.id, "2026-10-01"),
      await bankLine(t, "T-493 F2", bankId, gl.id, "2026-10-02"),
    ];
    for (const l of lines) await seedQueue(t, l, "pending_review");
    await bankLine(t, "T-493 FRESH", bankId, gl.id, "2026-10-03");
    // fresh answered, one failed row 400s (held), the next call hits the monthly cap and throws.
    provider.seq = ["ok", "bad400", "quota"];
    await expect(scan(t)).rejects.toMatchObject({ code: "AI_QUOTA_EXCEEDED" });
    const attempts = (await Promise.all(lines.map(queueFor))).map((r) => r[0].attempts);
    expect(attempts.reduce((a: number, b: number) => a + b, 0)).toBe(1);
  });

  async function scanCapped(t: Tenant, maxModelCalls: number) {
    const { scanAndClassifyTransactions } =
      await import("../../server/services/autonomous-gl.service");
    return scanAndClassifyTransactions(t.company.id, { maxModelCalls });
  }
  const triedAt = async (lineId: string) =>
    (
      await h.sql<any>(`SELECT reviewed_at FROM ai_gl_queue WHERE bank_transaction_id = $1`, [
        lineId,
      ])
    )[0].reviewed_at;

  it("[T-498] failed rows are tried fewest attempts first, whatever their date", async () => {
    const { t, gl, bankId, expense } = await setup("AiGlFewest");
    provider.accountId = expense.id;
    const worn = await bankLine(t, "T-498 TWO ATTEMPTS", bankId, gl.id, "2026-10-09");
    const fresh = await bankLine(t, "T-498 ZERO ATTEMPTS", bankId, gl.id, "2026-10-01");
    await seedQueue(t, worn, "pending_review");
    await seedQueue(t, fresh, "pending_review");
    await h.sql(
      `UPDATE ai_gl_queue SET few_shot_examples_used = 2 WHERE bank_transaction_id = $1`,
      [worn]
    );
    provider.mode = "ok";
    const res = await scanCapped(t, 1);
    expect(res.aiClassified).toBe(1);
    expect((await queueFor(fresh))[0].suggested_account_id).toBe(expense.id);
    expect((await queueFor(worn))[0].suggested_account_id).toBeNull();
  });

  it("[T-498] a row that was just tried (even uncounted) moves behind its peers on the next scan", async () => {
    const { t, gl, bankId } = await setup("AiGlRotate");
    const first = await bankLine(t, "T-498 ROTATE A", bankId, gl.id, "2026-10-09");
    const second = await bankLine(t, "T-498 ROTATE B", bankId, gl.id, "2026-10-01");
    await seedQueue(t, first, "pending_review");
    await seedQueue(t, second, "pending_review");
    provider.mode = "bad400";
    await scanCapped(t, 1);
    // Newest first on the tie: A is tried, its 400 stays uncounted (no answer seen), A is stamped.
    expect(await triedAt(first)).not.toBeNull();
    expect(await triedAt(second)).toBeNull();
    expect((await queueFor(first))[0].attempts).toBe(0);
    await scanCapped(t, 1);
    // A would still be first by date; the stamp sends B to the head instead.
    expect(await triedAt(second)).not.toBeNull();
    // A later answer gives the row a suggestion and clears the "last tried" stamp.
    provider.mode = "ok";
    await scanCapped(t, 5);
    expect(await triedAt(first)).toBeNull();
    expect(await triedAt(second)).toBeNull();
  });

  it("[T-498] an answer served from the prompt cache is not proof the provider works", async () => {
    const { t, gl, bankId, expense } = await setup("AiGlCacheHit");
    provider.accountId = expense.id;
    provider.realMeter = true;
    try {
      const cached = await bankLine(t, "T-498 CACHED PROMPT", bankId, gl.id, "2026-10-09");
      provider.mode = "ok";
      await scan(t);
      expect((await queueFor(cached))[0].suggested_account_id).toBe(expense.id);
      // Same prompt again: the queue row is dropped so the line is fresh, and a failed row is added.
      await h.sql(`DELETE FROM ai_gl_queue WHERE bank_transaction_id = $1`, [cached]);
      const failed = await bankLine(t, "T-498 HELD AFTER CACHE", bankId, gl.id, "2026-10-01");
      await seedQueue(t, failed, "pending_review");
      const before = provider.calls;
      provider.seq = ["bad400"];
      await scan(t);
      expect(provider.calls).toBe(before + 1); // the cached line made no provider call
      expect((await queueFor(cached))[0].suggested_account_id).toBe(expense.id);
      expect((await queueFor(failed))[0].attempts).toBe(0);
    } finally {
      provider.realMeter = false;
    }
  });

  it("[T-498] a stray TypeError before any provider answer does not make held 400s count", async () => {
    const { t, gl, bankId } = await setup("AiGlStrayTypeError");
    const failed = await bankLine(t, "T-498 HELD AFTER TYPEERROR", bankId, gl.id, "2026-10-01");
    await seedQueue(t, failed, "pending_review");
    await bankLine(t, "T-498 FRESH TYPEERROR", bankId, gl.id, "2026-10-09");
    provider.seq = ["typeError", "bad400"];
    await scan(t);
    expect((await queueFor(failed))[0].attempts).toBe(0);
  });

  it("[T-498] a failing flush on a normal exit is rethrown, and swallowed only behind another error", async () => {
    const { t, gl, bankId, expense } = await setup("AiGlFlushRethrow");
    provider.accountId = expense.id;
    await h.sql(
      `CREATE OR REPLACE FUNCTION t498_boom() RETURNS trigger AS $$
       BEGIN
         IF NEW.description = 'T-498 BOOM' AND NEW.reviewed_at IS NOT NULL THEN
           RAISE EXCEPTION 't498 boom';
         END IF;
         RETURN NEW;
       END; $$ LANGUAGE plpgsql`
    );
    await h.sql(
      `CREATE TRIGGER t498_boom_trg BEFORE UPDATE ON ai_gl_queue
       FOR EACH ROW EXECUTE FUNCTION t498_boom()`
    );
    try {
      const boom = await bankLine(t, "T-498 BOOM", bankId, gl.id, "2026-10-09");
      const other = await bankLine(t, "T-498 OTHER", bankId, gl.id, "2026-10-01");
      await seedQueue(t, boom, "pending_review");
      await h.sql(
        `UPDATE ai_gl_queue SET description = 'T-498 BOOM' WHERE bank_transaction_id = $1`,
        [boom]
      );
      await seedQueue(t, other, "pending_review");
      // Normal exit: the held 400 is stamped at the end, the stamp fails, the scan must say so.
      provider.seq = ["bad400", "bad400"];
      await expect(scan(t)).rejects.toThrow(/t498 boom/);
      await h.sql(`UPDATE ai_gl_queue SET reviewed_at = NULL WHERE company_id = $1`, [
        t.company.id,
      ]);
      // Another error in flight (the monthly cap): that error surfaces, the flush failure is only logged.
      provider.seq = ["bad400", "quota"];
      await expect(scan(t)).rejects.toMatchObject({ code: "AI_QUOTA_EXCEEDED" });
    } finally {
      await h.sql(`DROP TRIGGER IF EXISTS t498_boom_trg ON ai_gl_queue`);
      await h.sql(`DROP FUNCTION IF EXISTS t498_boom()`);
    }
  });

  it("[T-237] classification-feedback masks a legacy raw provider reason", async () => {
    const { t } = await setup("AiGlFeedback");
    const [row] = await h.sql<{ id: string }>(
      `INSERT INTO transaction_classifications (company_id, description, amount, ai_reason)
       VALUES ($1, 'legacy', 10, 'AI classification error: Incorrect API key sk-live-xyz') RETURNING id`,
      [t.company.id]
    );
    const res = await t.as.post("/api/ai/classification-feedback", {
      classificationId: row.id,
      wasAccepted: true,
    });
    expect(res.status, res.text).toBe(200);
    expect(JSON.stringify(res.body)).not.toMatch(/sk-live|Incorrect API key/);
  });

  it("[T-237] a quota error stops the scan, leaves the item pending and the count unchanged", async () => {
    const { t, gl, bankId } = await setup("AiGlQuota");
    const line = await bankLine(t, "T-237 QUOTA", bankId, gl.id);
    provider.mode = "badJson";
    await scan(t);
    provider.mode = "quota";
    await expect(scan(t)).rejects.toMatchObject({ code: "AI_QUOTA_EXCEEDED" });
    const [row] = await queueFor(line);
    expect(row.status).toBe("pending_review");
    expect(row.attempts).toBe(1);
  });

  it("[T-237] bad model output increments the count, and the last attempt gets max_attempts_reached", async () => {
    const { MAX_CLASSIFY_ATTEMPTS } = await import("../../server/services/autonomous-gl.service");
    const { t, gl, bankId } = await setup("AiGlCount");
    const line = await bankLine(t, "T-237 BAD OUTPUT", bankId, gl.id);
    provider.mode = "badJson";
    for (let i = 1; i <= MAX_CLASSIFY_ATTEMPTS; i++) {
      await scan(t);
      const [row] = await queueFor(line);
      expect(row.attempts).toBe(i);
      expect(describeCategorisationReason(row.ai_reason)?.key).toBe(
        i < MAX_CLASSIFY_ATTEMPTS
          ? "categorise.operator.error"
          : "categorise.operator.maxAttemptsReached"
      );
    }
  });
});
