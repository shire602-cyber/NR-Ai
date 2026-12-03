/**
 * T-326: the AI anomaly scan sends a bounded, valid-JSON payload (no draft/void/cancelled
 * invoices, last 180 days, newest first, whole records only), and a re-scan does not duplicate
 * an alert (the unique index on company_id + dedupe_key ignores resolved state, so dedupe is
 * permanent). Model-returned ids from another tenant are still dropped.
 *
 * The scan writes anomaly_alerts only; it never touches the journal.
 */
import { describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";

process.env.OPENAI_API_KEY = "sk-test-t326";

const provider = vi.hoisted(() => ({
  prompts: [] as string[],
  respond: (): unknown[] => [],
}));

vi.mock("../../server/services/ai/openai-client", async () => {
  const actual = await vi.importActual<any>("../../server/services/ai/openai-client");
  return {
    ...actual,
    createOpenAI: () => ({
      chat: {
        completions: {
          create: async (args: { messages: Array<{ role: string; content: string }> }) => {
            provider.prompts.push(args.messages.find((m) => m.role === "user")!.content);
            return {
              choices: [
                { message: { content: JSON.stringify({ anomalies: provider.respond() }) } },
              ],
            };
          },
        },
      },
    }),
  };
});
vi.mock("../../server/services/ai/usage-meter", async () => {
  const actual = await vi.importActual<any>("../../server/services/ai/usage-meter");
  return { ...actual, createMeteredOpenAI: (client: unknown) => client };
});

const h = useHarness();

async function addInvoice(t: Tenant, number: string, status: string, ageDays = 1): Promise<string> {
  const [row] = await h.sql<{ id: string }>(
    `INSERT INTO invoices (company_id, number, customer_name, date, status)
     VALUES ($1, $2, 'T326 Customer', now() - ($3 || ' days')::interval, $4) RETURNING id`,
    [t.company.id, number, String(ageDays), status]
  );
  return row.id;
}

async function scan(t: Tenant) {
  const res = await t.as.post("/api/ai/detect-anomalies", { companyId: t.company.id });
  expect(res.status, res.text).toBe(200);
  return res;
}

async function alerts(t: Tenant) {
  return h.sql<{ related_entity_id: string | null; dedupe_key: string | null }>(
    `SELECT related_entity_id, dedupe_key FROM anomaly_alerts WHERE company_id = $1`,
    [t.company.id]
  );
}

function payloadOf(prompt: string): { invoices: any[]; expenses: any[] } {
  const m = prompt.match(/<user_data label="transactions">\n([\s\S]*)\n<\/user_data>/);
  expect(m).toBeTruthy();
  return JSON.parse(m![1]);
}

describe("T-326 AI anomaly detection input and dedupe", () => {
  it("two identical scans leave one alert", async () => {
    const t = await h.createTenant({ name: "T326Dedupe" });
    const id = await addInvoice(t, "T326-DUP-1", "sent");
    provider.respond = () => [
      {
        type: "duplicate",
        severity: "high",
        title: "Possible duplicate",
        description: "Looks like a duplicate of T326-DUP-1",
        entityType: "invoice",
        entityId: id,
        confidence: 0.9,
      },
    ];
    const first = await scan(t);
    expect(first.body.alertsCreated).toBe(1);
    const second = await scan(t);
    expect(second.body.alertsCreated).toBe(0);
    const rows = await alerts(t);
    expect(rows).toHaveLength(1);
    expect(rows[0].dedupe_key).toBe(`ai:duplicate:invoice:${id}`);
  });

  it("draft, void and cancelled invoices are absent from the prompt", async () => {
    const t = await h.createTenant({ name: "T326Status" });
    await addInvoice(t, "T326-SENT", "sent");
    await addInvoice(t, "T326-PAID", "paid");
    await addInvoice(t, "T326-DRAFT", "draft");
    await addInvoice(t, "T326-VOID", "void");
    await addInvoice(t, "T326-CANCELLED", "cancelled");
    provider.respond = () => [];
    provider.prompts.length = 0;
    await scan(t);
    const prompt = provider.prompts.at(-1)!;
    expect(prompt).toContain("T326-SENT");
    expect(prompt).toContain("T326-PAID");
    expect(prompt).not.toContain("T326-DRAFT");
    expect(prompt).not.toContain("T326-VOID");
    expect(prompt).not.toContain("T326-CANCELLED");
    expect(prompt).toMatch(/last 180 days/);
  });

  it("drops an entityId that belongs to another tenant", async () => {
    const a = await h.createTenant({ name: "T326A" });
    const b = await h.createTenant({ name: "T326B" });
    const foreign = await addInvoice(b, "T326-FOREIGN", "sent");
    provider.respond = () => [
      {
        type: "unusual_amount",
        severity: "medium",
        title: "Unusual amount",
        description: "Odd amount",
        entityType: "invoice",
        entityId: foreign,
        duplicateOfId: foreign,
        confidence: 0.5,
      },
    ];
    await scan(a);
    const rows = await alerts(a);
    expect(rows).toHaveLength(1);
    expect(rows[0].related_entity_id).toBeNull();
    // No owned entity, so the key falls back to type + normalised title.
    expect(rows[0].dedupe_key).toBe("ai:unusual_amount:title:unusual amount");
    const dup = await h.sql(`SELECT duplicate_of_id FROM anomaly_alerts WHERE company_id = $1`, [
      a.company.id,
    ]);
    expect((dup[0] as { duplicate_of_id: string | null }).duplicate_of_id).toBeNull();
  });

  it("a large dataset yields valid JSON under the limit, newest first, with no old rows", async () => {
    const t = await h.createTenant({ name: "T326Large" });
    await h.sql(
      `INSERT INTO invoices (company_id, number, customer_name, date, status)
       SELECT $1, 'T326-BIG-' || g, repeat('C', 200), now() - (g || ' hours')::interval, 'sent'
         FROM generate_series(1, 1000) g`,
      [t.company.id]
    );
    await h.sql(
      `INSERT INTO receipts (company_id, merchant, date, amount, category, uploaded_by)
       SELECT $1, repeat('M', 200) || g, now() - (g || ' hours')::interval, 1000, 'Office', $2
         FROM generate_series(1, 1000) g`,
      [t.company.id, t.user.id]
    );
    await addInvoice(t, "T326-ANCIENT", "sent", 400);
    provider.respond = () => [];
    provider.prompts.length = 0;
    await scan(t);
    const prompt = provider.prompts.at(-1)!;
    const block = prompt.match(/<user_data label="transactions">\n([\s\S]*)\n<\/user_data>/)![1];
    expect(block.length).toBeLessThanOrEqual(60_000);
    const payload = payloadOf(prompt);
    expect(payload.invoices.length).toBeGreaterThan(0);
    expect(payload.invoices.length).toBeLessThanOrEqual(200);
    expect(JSON.stringify(payload)).not.toContain("T326-ANCIENT");
    // Newest first: BIG-1 is the most recent invoice.
    expect(payload.invoices[0].number).toBe("T326-BIG-1");
  });
});
