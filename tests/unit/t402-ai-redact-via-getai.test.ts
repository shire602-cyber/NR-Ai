import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";

// T-402: getAI (ai.routes.ts) is the one place that builds the model client, so redaction and the
// company's customer/vendor names are wired there; callers do not pass anything.
const COMPANY = "11111111-1111-4111-8111-111111111111";
const CUSTOMER = "Ahmed Al Mansoori";
const VENDOR = "Gulf Stationery Trading";
const TRN = "100123456700003";

vi.mock("../../server/middleware/auth", () => ({
  authMiddleware: (req: any, _res: any, next: any) => {
    req.user = { id: "user-1", email: "u@example.com", isAdmin: false, userType: "customer" };
    next();
  },
  requireCustomer: (_req: any, _res: any, next: any) => next(),
  requireCompanyAccess: () => (_req: any, _res: any, next: any) => next(),
}));

vi.mock("../../server/storage", () => ({
  storage: {
    hasCompanyAccess: vi.fn(async () => true),
    getCompany: vi.fn(async () => ({ id: COMPANY, name: "Acme LLC" })),
    createAiConversation: vi.fn(async (c: any) => ({ id: "conv-1", ...c })),
  },
}));

// Customer rows come from customer_contacts (all of them, active or not), vendors from vendors.
const dbRows = vi.hoisted(() => ({
  customers: [] as Array<{ name: string; nameAr: string | null; contactPerson: string | null }>,
  vendors: [] as Array<{ name: string; nameAr: string | null }>,
  fail: false,
}));
vi.mock("../../server/db", () => ({
  pool: { query: vi.fn(async () => ({ rows: [] })) },
  db: {
    select: (cols: Record<string, unknown>) => ({
      from: () => ({
        where: async () => {
          if (dbRows.fail) throw new Error("db down");
          return "contactPerson" in cols ? dbRows.customers : dbRows.vendors;
        },
      }),
    }),
  },
}));

vi.mock("../../server/services/ai/grounding", async () => {
  const actual = await vi.importActual<typeof import("../../server/services/ai/grounding")>(
    "../../server/services/ai/grounding"
  );
  return {
    ...actual,
    buildGroundedContext: vi.fn(async () => ({
      companyName: "Acme LLC",
      period: { start: "2026-01-01", end: "2026-11-15" },
      figures: [
        {
          id: "F1",
          label: "Revenue",
          value: 125000,
          unit: "AED",
          source: "Posted journal entries",
        },
      ],
      missing: [],
      insufficientData: false,
    })),
  };
});

import { registerAIRoutes } from "../../server/routes/ai.routes";
import {
  createMeteredOpenAI,
  setUsageStore,
  clearPromptCache,
} from "../../server/services/ai/usage-meter";
import {
  redactMessages,
  createRedactor,
  namesPresentInMessages,
} from "../../server/services/ai/redact";

function echoClient() {
  // Echo the first placeholder like a real model would, so restore can be checked.
  const create = vi.fn(async (params: any) => {
    const ph = /\[NAME_\d+\]/.exec(JSON.stringify(params.messages))?.[0] ?? "no-placeholder";
    return {
      choices: [{ message: { content: `Noted ${ph} [F1]` } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    };
  });
  return { create, client: { chat: { completions: { create } } } as any };
}

async function post(app: express.Express, path: string, body: unknown) {
  const server = app.listen(0);
  try {
    const addr = server.address();
    if (typeof addr === "string" || !addr) throw new Error("no address");
    const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function appWith(client: any) {
  const app = express();
  app.use(express.json());
  registerAIRoutes(app, { openaiClient: client });
  return app;
}

beforeEach(() => {
  clearPromptCache();
  dbRows.fail = false;
  dbRows.customers = [{ name: CUSTOMER, nameAr: null, contactPerson: null }];
  dbRows.vendors = [{ name: VENDOR, nameAr: null }];
});
afterEach(() => {
  setUsageStore(null);
  vi.unstubAllEnvs();
});

const SHAPES: Array<[string, string, (msg: string) => Record<string, unknown>]> = [
  [
    "system + user messages (advisory task)",
    "/api/ai/cfo-advice",
    (q) => ({ companyId: COMPANY, question: q }),
  ],
  [
    "system + user messages (nl task)",
    "/api/ai/nl-gateway",
    (q) => ({ companyId: COMPANY, message: q, locale: "en" }),
  ],
];

describe("T-402 getAI redacts every prompt when AI_REDACT_PII is on", () => {
  for (const [shape, path, body] of SHAPES) {
    it(`sends a redacted prompt and restores the answer: ${shape}`, async () => {
      vi.stubEnv("AI_REDACT_PII", "true");
      setUsageStore(null);
      const { client, create } = echoClient();
      const res = await post(
        appWith(client),
        path,
        body(`What does ${CUSTOMER} owe? Supplier ${VENDOR}, TRN ${TRN}.`)
      );
      expect(res.status).toBe(200);
      const sent = JSON.stringify(create.mock.calls[0][0].messages);
      expect(sent).not.toContain(CUSTOMER);
      expect(sent).not.toContain(VENDOR);
      expect(sent).not.toContain(TRN);
      expect(sent).toContain("[NAME_");
      // the placeholder the model echoed is mapped back to the original name
      expect(JSON.stringify(res.body)).not.toMatch(/\[NAME_\d+\]/);
    });

    it(`sends the original prompt when the flag is off: ${shape}`, async () => {
      vi.stubEnv("AI_REDACT_PII", "false");
      const { client, create } = echoClient();
      const res = await post(appWith(client), path, body(`What does ${CUSTOMER} owe? TRN ${TRN}.`));
      expect(res.status).toBe(200);
      const sent = JSON.stringify(create.mock.calls[0][0].messages);
      expect(sent).toContain(CUSTOMER);
      expect(sent).toContain(TRN);
      expect(sent).not.toContain("[NAME_");
    });
  }
});

describe("T-402 metered client call shapes", () => {
  it("lookup failure refuses the call: the provider is never called and no name is logged", async () => {
    vi.stubEnv("AI_REDACT_PII", "true");
    const { client, create } = echoClient();
    const ai = createMeteredOpenAI(client, {
      companyId: COMPANY,
      task: "categorize",
      resolveRedactNames: async () => {
        throw new Error("db down");
      },
    });
    await expect(
      ai.chat.completions.create({
        messages: [{ role: "user", content: `Pay ${CUSTOMER} TRN ${TRN}` }],
      })
    ).rejects.toMatchObject({ code: "AI_REDACTION_UNAVAILABLE", status: 503 });
    expect(create).not.toHaveBeenCalled();
  });

  it("lookup failure through a route answers 503 AI_REDACTION_UNAVAILABLE", async () => {
    vi.stubEnv("AI_REDACT_PII", "true");
    dbRows.fail = true;
    const { client, create } = echoClient();
    const res = await post(appWith(client), "/api/ai/cfo-advice", {
      companyId: COMPANY,
      question: `What does ${CUSTOMER} owe?`,
    });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("AI_REDACTION_UNAVAILABLE");
    expect(create).not.toHaveBeenCalled();
  });

  it("T-434 no resolvable company answers 400 COMPANY_REQUIRED on /api/ask and /api/ai/chat", async () => {
    vi.stubEnv("AI_REDACT_PII", "true");
    const { client, create } = echoClient();
    for (const path of ["/api/ask", "/api/ai/chat"]) {
      // user-1 names no company and the storage mock has no companies for them
      const res = await post(appWith(client), path, { message: `What does ${CUSTOMER} owe?` });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("COMPANY_REQUIRED");
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("an inactive customer's name (any row of the company) is masked", async () => {
    vi.stubEnv("AI_REDACT_PII", "true");
    dbRows.customers = [{ name: "Dormant Holdings LLC", nameAr: null, contactPerson: "Sara Khan" }];
    const { client, create } = echoClient();
    const res = await post(appWith(client), "/api/ai/cfo-advice", {
      companyId: COMPANY,
      question: "Chase Dormant Holdings LLC and ask for Sara Khan",
    });
    expect(res.status).toBe(200);
    const sent = JSON.stringify(create.mock.calls[0][0].messages);
    expect(sent).not.toContain("Dormant Holdings");
    expect(sent).not.toContain("Sara Khan");
  });

  it("more than 2000 names with only a few in the prompt: the few are masked", async () => {
    vi.stubEnv("AI_REDACT_PII", "true");
    const many = Array.from({ length: 3000 }, (_, i) => `Customer Number ${i + 100000}`);
    const { client, create } = echoClient();
    const ai = createMeteredOpenAI(client, {
      companyId: COMPANY,
      task: "nl",
      resolveRedactNames: async () => [...many, "Zeta Traders"],
    });
    await ai.chat.completions.create({
      messages: [{ role: "user", content: "Invoice for Zeta Traders and Customer Number 100042" }],
    });
    const sent = JSON.stringify(create.mock.calls[0][0].messages);
    expect(sent).not.toContain("Zeta Traders");
    expect(sent).not.toContain("Customer Number 100042");
  });

  it("resolver is not called when the flag is off", async () => {
    vi.stubEnv("AI_REDACT_PII", "false");
    const { client } = echoClient();
    const resolve = vi.fn(async () => [CUSTOMER]);
    const ai = createMeteredOpenAI(client, {
      companyId: COMPANY,
      task: "nl",
      resolveRedactNames: resolve,
    });
    await ai.chat.completions.create({ messages: [{ role: "user", content: CUSTOMER }] });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("masks text parts and assistant tool-call arguments, restores tool-call output", async () => {
    vi.stubEnv("AI_REDACT_PII", "true");
    const create = vi.fn(async (params: any) => {
      const ph = /\[NAME_\d+\]/.exec(JSON.stringify(params.messages))?.[0] ?? "none";
      return {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: "t1",
                  type: "function",
                  function: { name: "f", arguments: `{"who":"${ph}"}` },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      };
    });
    const ai = createMeteredOpenAI({ chat: { completions: { create } } } as any, {
      companyId: COMPANY,
      task: "nl",
      resolveRedactNames: async () => [CUSTOMER],
    });
    const res: any = await ai.chat.completions.create({
      messages: [
        { role: "system", content: `Context: ${CUSTOMER}` },
        {
          role: "user",
          content: [{ type: "text", text: `Hello ${CUSTOMER}` }],
        },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "t0",
              type: "function",
              function: { name: "lookup", arguments: JSON.stringify({ name: CUSTOMER }) },
            },
          ],
        },
      ] as any,
    });
    const sent = JSON.stringify(create.mock.calls[0][0].messages);
    expect(sent).not.toContain(CUSTOMER);
    expect(res.choices[0].message.tool_calls[0].function.arguments).toContain(CUSTOMER);
  });

  it("redactMessages masks function_call arguments and leaves messages without PII untouched", () => {
    const r = createRedactor({ names: [CUSTOMER] });
    const [a, b] = redactMessages(
      [
        { role: "assistant", content: null, function_call: { name: "f", arguments: CUSTOMER } },
        { role: "user", content: "plain" },
      ],
      r
    ) as any[];
    expect(a.function_call.arguments).toBe("[NAME_1]");
    expect(b.content).toBe("plain");
  });
});

describe("T-402 redactor name matching", () => {
  it("does not mask short names inside ordinary words or JSON keys", () => {
    const r = createRedactor({ names: ["Tran", "Ali", "Tom", "Cash"] });
    const text = '{"transactions":[{"valid":true,"customer":"x"}]}';
    expect(r.redact(text)).toBe(text);
    expect(r.count).toBe(0);
  });

  it("masks whole-word names and restores the exact original text", () => {
    const r = createRedactor({ names: ["Ali"] });
    const masked = r.redact("ALI paid, ali called, valid is not Ali's? Ali.");
    expect(masked).not.toMatch(/(?<![a-z])ali(?![a-z])/i);
    expect(masked).toContain("valid");
    expect(r.restore(masked)).toBe("ALI paid, ali called, valid is not Ali's? Ali.");
  });

  it("a name equal to NAME or NAME_1 does not corrupt placeholders", () => {
    const r = createRedactor({ names: ["NAME", "NAME_1", "Gulf Traders"] });
    const text = "NAME and NAME_1 bought from Gulf Traders";
    const masked = r.redact(text);
    expect(masked).not.toMatch(/\[\[/);
    expect(masked.match(/\[NAME_\d+\]/g)).toHaveLength(3);
    expect(r.restore(masked)).toBe(text);
  });

  it("masks and restores Arabic names", () => {
    const r = createRedactor({ names: ["أحمد المنصوري"] });
    const masked = r.redact("الفاتورة لـ أحمد المنصوري مستحقة");
    expect(masked).not.toContain("أحمد");
    expect(r.restore(masked)).toBe("الفاتورة لـ أحمد المنصوري مستحقة");
  });

  it("overlapping names: the longest wins", () => {
    const r = createRedactor({ names: ["Ali", "Ali Trading LLC"] });
    const masked = r.redact("Ali Trading LLC and Ali");
    expect(masked).toBe("[NAME_1] and [NAME_2]");
    expect(r.restore(masked)).toBe("Ali Trading LLC and Ali");
  });
});

describe("T-402 redactor round 2: proclitics, structural-first, whitespace, JSON keys", () => {
  const roundTrip = (names: string[], text: string) => {
    const r = createRedactor({ names });
    const out = r.redact(text);
    expect(r.restore(out)).toBe(text);
    return out;
  };

  it("masks names behind attached Arabic proclitics", () => {
    expect(roundTrip(["علي"], "رصيد أحمد وعلي")).not.toContain("علي");
    expect(roundTrip(["محمد أحمد"], "فاتورة لمحمد أحمد بمبلغ 500")).not.toContain("محمد");
    expect(roundTrip(["شركة النور"], "دفعة لشركة النور")).not.toContain("النور");
    expect(roundTrip(["شركة النور"], "تعامل بشركة النور")).not.toContain("النور");
    expect(roundTrip(["علي"], "فبعلي")).not.toContain("علي");
    expect(roundTrip(["النور"], "للنور")).not.toContain("نور");
  });

  it("keeps the proclitic outside the placeholder and does not match inside other words", () => {
    expect(roundTrip(["علي"], "وعلي")).toBe("و[NAME_1]");
    expect(roundTrip(["علي"], "والي")).toBe("والي");
  });

  it("masks emails first so a name in the domain or local part leaks nothing", () => {
    const a = roundTrip(["Acme"], "mail john.smith@acme.com now");
    expect(a).toBe("mail [EMAIL_1] now");
    const b = roundTrip(["john"], "mail john.smith@acme.com now");
    expect(b).toBe("mail [EMAIL_1] now");
  });

  it("never corrupts placeholders when a customer is named like a placeholder kind", () => {
    const out = roundTrip(["EMAIL", "NAME"], "a@b.com and NAME");
    expect(out).toBe("[EMAIL_1] and [NAME_1]");
  });

  it("tolerates whitespace variants and Arabic diacritics", () => {
    for (const t of ["Ali  Trading", "Ali\nTrading", "Ali\u00a0Trading"]) {
      expect(roundTrip(["Ali Trading"], "pay " + t + " now")).toBe("pay [NAME_1] now");
    }
    expect(roundTrip(["محمد"], "لـ مُحَمَّد")).not.toContain("حَمَّد");
    expect(roundTrip(["محمد"], "محـمد")).toBe("[NAME_1]");
    expect(
      namesPresentInMessages(["Ali Trading", "محمد"], [{ content: "Ali\nTrading مُحَمَّد" }])
    ).toEqual(["Ali Trading", "محمد"]);
    expect(namesPresentInMessages(["النور"], [{ content: "للنور" }])).toEqual(["النور"]);
  });

  it("leaves quoted JSON keys readable but masks values", () => {
    const out = roundTrip(["Name", "Total"], '{"name":"Name","total": "Total"}');
    expect(out).toBe('{"name":"[NAME_1]","total": "[NAME_2]"}');
  });
});
