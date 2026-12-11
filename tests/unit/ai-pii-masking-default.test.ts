import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearPromptCache,
  createMeteredOpenAI,
  setUsageStore,
  type UsageStore,
} from "../../server/services/ai/usage-meter";
import { createAnthropicChatClient } from "../../server/services/ai/anthropic-chat-adapter";
import { extractReceipt } from "../../server/services/ai/receipt-extraction";
import { isRedactionEnabled, isRedactionExplicitlyDisabled } from "../../server/services/ai/redact";
import { AI_TASKS } from "../../server/services/ai/model-router";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const NAME = "Khalid Al Mansoori Trading LLC";
const TRN = "100123456700003";
const IBAN = "AE070331234567890123456";
const EMAIL = "khalid.mansoori@example.ae";
const PHONE = "+971 50 123 4567";
const CARD = "4111 1111 1111 1111";
const SENSITIVE = [NAME, TRN, IBAN, EMAIL, PHONE, CARD];
const PROMPT = `Invoice to ${NAME}, TRN ${TRN}, IBAN ${IBAN}, email ${EMAIL}, phone ${PHONE}, card ${CARD}.`;

const store: UsageStore = {
  insert: async () => {},
  monthToDate: async () => ({ tokens: 0, costUsd: 0 }),
  getLimits: async () => null,
};

function expectNoPii(payload: unknown) {
  const sent = JSON.stringify(payload);
  for (const v of SENSITIVE) expect(sent, `leaked ${v}`).not.toContain(v);
  for (const digits of [TRN, "4111", "50 123 4567"]) expect(sent).not.toContain(digits);
}

beforeEach(() => {
  clearPromptCache();
  setUsageStore(store);
});
afterEach(() => {
  setUsageStore(null);
  vi.unstubAllEnvs();
});

describe("AI_REDACT_PII default", () => {
  it("is ON in production when unset", () => {
    expect(isRedactionEnabled({ NODE_ENV: "production" })).toBe(true);
    expect(isRedactionEnabled({ NODE_ENV: "production", AI_REDACT_PII: "" })).toBe(true);
    expect(isRedactionExplicitlyDisabled({ NODE_ENV: "production" })).toBe(false);
  });
  it("is off only with an explicit false", () => {
    expect(isRedactionEnabled({ NODE_ENV: "production", AI_REDACT_PII: "false" })).toBe(false);
    expect(isRedactionExplicitlyDisabled({ AI_REDACT_PII: "false" })).toBe(true);
    expect(isRedactionEnabled({ NODE_ENV: "production", AI_REDACT_PII: "true" })).toBe(true);
  });
  it("the unit-test runner stays off unless opted in", () => {
    expect(isRedactionEnabled({ NODE_ENV: "test" })).toBe(false);
    expect(isRedactionEnabled({ NODE_ENV: "test", AI_REDACT_PII: "true" })).toBe(true);
  });
});

describe("outbound payload masking with the flag unset (non-test runtime)", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "development");
    delete process.env.AI_REDACT_PII;
  });

  it.each(AI_TASKS)("OpenAI-shaped client, task %s: masks and restores", async (task) => {
    const create = vi.fn(async (p: any) => ({
      choices: [
        { message: { content: `Billed ${/\[NAME_\d+\]/.exec(JSON.stringify(p.messages))?.[0]}` } },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
    const ai = createMeteredOpenAI({ chat: { completions: { create } } } as any, {
      companyId: COMPANY,
      task,
      redactNames: [NAME],
    });
    const res = await ai.chat.completions.create({
      model: "gpt-4o",
      messages: [{ role: "user", content: PROMPT }],
    });
    expectNoPii(create.mock.calls[0][0]);
    expect(res.choices[0].message.content).toBe(`Billed ${NAME}`);
  });

  it("streaming call is masked", async () => {
    async function* chunks() {
      yield { choices: [{ delta: { content: "ok" } }] };
    }
    const create = vi.fn(async () => chunks());
    const ai = createMeteredOpenAI({ chat: { completions: { create } } } as any, {
      companyId: COMPANY,
      task: "nl",
      redactNames: [NAME],
    });
    await ai.chat.completions.create({
      model: "gpt-4o",
      stream: true,
      messages: [{ role: "user", content: PROMPT }],
    });
    expectNoPii((create.mock.calls[0] as any[])[0]);
  });

  it("Anthropic-backed chat client: the SDK payload is masked", async () => {
    const messagesCreate = vi.fn(async () => ({
      id: "m",
      model: "claude",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "fine" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    }));
    const chat = createAnthropicChatClient({ messages: { create: messagesCreate } } as any);
    const ai = createMeteredOpenAI(chat as any, {
      companyId: COMPANY,
      task: "advisory",
      redactNames: [NAME],
    });
    await ai.chat.completions.create({
      model: "claude-sonnet-4-5",
      messages: [{ role: "user", content: PROMPT }],
    });
    expect(messagesCreate).toHaveBeenCalledTimes(1);
    expectNoPii((messagesCreate.mock.calls[0] as any[])[0]);
  });

  it("receipt text extraction (OCR text path) masks before either provider", async () => {
    const openaiCreate = vi.fn(async () => {
      throw new Error("stop");
    });
    const anthropicCreate = vi.fn(async () => {
      throw new Error("stop");
    });
    await extractReceipt({
      clients: {
        anthropic: { messages: { create: anthropicCreate } } as any,
        openai: { chat: { completions: { create: openaiCreate } } } as any,
      },
      input: { kind: "text", text: PROMPT },
      ctx: { companyId: COMPANY, task: "ocr", redactNames: [NAME] },
      env: { NODE_ENV: "production" },
    }).catch(() => undefined);
    expect(anthropicCreate.mock.calls.length + openaiCreate.mock.calls.length).toBeGreaterThan(0);
    for (const c of [...anthropicCreate.mock.calls, ...openaiCreate.mock.calls]) {
      expectNoPii(c[0]);
    }
  });

  it("explicit false sends the prompt in clear (operator opt-out)", async () => {
    vi.stubEnv("AI_REDACT_PII", "false");
    const create = vi.fn(async () => ({
      choices: [{ message: { content: "ok" } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
    const ai = createMeteredOpenAI({ chat: { completions: { create } } } as any, {
      companyId: COMPANY,
      task: "nl",
    });
    await ai.chat.completions.create({
      model: "gpt-4o",
      messages: [{ role: "user", content: PROMPT }],
    });
    expect(JSON.stringify((create.mock.calls[0] as any[])[0])).toContain(TRN);
  });
});

// Guard: a new file that calls a provider SDK directly must be reviewed for masking. Every text
// path goes through createMeteredOpenAI or extractReceipt; firm-bulk OCR sends only an image.
describe("provider SDK call sites", () => {
  const ALLOWED = new Set([
    "server/services/ai/usage-meter.ts", // metering layer: masks, then calls the client
    "server/services/ai/anthropic-chat-adapter.ts", // behind the metered layer
    "server/services/ai/receipt-extraction.ts", // masks text input; images cannot be masked
    "server/routes/firm-bulk.routes.ts", // image-only vision OCR with a static prompt
    "server/routes/ai/assistant.ts", // getAI() metered client
    "server/routes/ai/autocomplete.ts",
    "server/routes/ai/categorization.ts",
    "server/routes/ai/anomalies.ts",
    "server/routes/ai/bank-transactions.ts",
    "server/services/autonomous-gl.service.ts", // createMeteredOpenAI
    "server/services/receipt-classifier.service.ts", // client injected by metered callers
  ]);
  function walk(dir: string, out: string[] = []): string[] {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) walk(p, out);
      else if (p.endsWith(".ts")) out.push(p);
    }
    return out;
  }
  it("no unreviewed file calls chat.completions.create / messages.create", () => {
    const hits = walk("server")
      .filter((f) =>
        /\bchat\.completions\.create\(|\banthropic\.messages\.create\(|\bclient\.messages\.create\(/.test(
          readFileSync(f, "utf8")
        )
      )
      .filter((f) => !ALLOWED.has(f));
    expect(hits).toEqual([]);
  });
});
