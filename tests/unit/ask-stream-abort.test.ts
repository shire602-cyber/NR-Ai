// T-545: the streaming /api/ask path aborts the upstream call when the client disconnects or the
// provider stalls (per-chunk idle timeout), and sends the fixed AI_PROVIDER_UNAVAILABLE frame.
import { EventEmitter } from "events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../server/storage", () => ({
  storage: {
    hasCompanyAccess: vi.fn(async () => true),
    createAiConversation: vi.fn(async (c: any) => ({ id: "conv-1", ...c })),
  },
}));
// The real logger writes through a pino worker-thread transport. Its flush callback arrives some
// tens of ms after a log.error and schedules a timer on whatever clock is installed then, so test
// 1's error log leaked a fake timer into test 2's getTimerCount() on a loaded machine (T-558).
// Not a route leak: the route clears every timer on idle, close and error.
vi.mock("../../server/config/logger", () => {
  const stub = () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    child: stub,
  });
  return { logger: stub(), createLogger: stub };
});
vi.mock("../../server/db", () => ({ pool: { query: vi.fn(async () => ({ rows: [] })) } }));

import { handlePostAsk } from "../../server/routes/ai/assistant";

function fakeRes() {
  const res: any = new EventEmitter();
  res.writes = [] as string[];
  res.writableFinished = false;
  res.writableEnded = false;
  res.headersSent = false;
  res.setHeader = vi.fn();
  res.write = vi.fn((s: string) => {
    res.writes.push(s);
    return true;
  });
  res.end = vi.fn(() => {
    res.writableEnded = true;
    res.writableFinished = true;
  });
  res.status = vi.fn(() => res);
  res.json = vi.fn(() => res);
  return res;
}

function chunk(content: string) {
  return { choices: [{ delta: { content } }] };
}

/** A stream that yields `first`, then waits until the signal aborts (rejecting like the SDK). */
function stallingStream(signal: AbortSignal, first: string[]) {
  return {
    [Symbol.asyncIterator]() {
      let i = 0;
      return {
        async next() {
          if (i < first.length) return { done: false, value: chunk(first[i++]) };
          return new Promise<never>((_r, reject) => {
            signal.addEventListener("abort", () => reject(new Error("aborted")));
          });
        },
        async return() {
          return { done: true, value: undefined };
        },
      };
    },
  };
}

function run(create: (...a: any[]) => any) {
  const handler = handlePostAsk({
    getAI: () => ({ chat: { completions: { create } } }) as any,
    openai: {} as any,
  });
  const req: any = {
    user: { id: "user-1" },
    body: { message: "hi", tone: "default", stream: true },
  };
  const res = fakeRes();
  const done = handler(req, res);
  return { res, done };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("T-545 /api/ask stream abort", () => {
  it("aborts the signal after the idle limit and writes the AI_PROVIDER_UNAVAILABLE frame", async () => {
    let signal!: AbortSignal;
    const create = vi.fn(async (_p: any, opts: any) => {
      signal = opts.signal;
      return stallingStream(opts.signal, ["Hel"]);
    });
    const { res, done } = run(create);
    await vi.advanceTimersByTimeAsync(10);
    expect(res.writes[0]).toContain('"content":"Hel"');
    expect(signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(30_001);
    await done;

    expect(signal.aborted).toBe(true);
    const last = JSON.parse(res.writes[res.writes.length - 1].replace(/^data: /, ""));
    expect(last).toMatchObject({ error: true, code: "AI_PROVIDER_UNAVAILABLE", done: true });
    expect(last.message).not.toMatch(/idle|aborted/i);
    expect(res.end).toHaveBeenCalled();
  });

  it("aborts on close mid-stream and writes nothing more", async () => {
    let signal!: AbortSignal;
    const create = vi.fn(async (_p: any, opts: any) => {
      signal = opts.signal;
      return stallingStream(opts.signal, ["Hel"]);
    });
    const { res, done } = run(create);
    await vi.advanceTimersByTimeAsync(10);
    const before = res.writes.length;
    res.emit("close");
    await done;

    expect(signal.aborted).toBe(true);
    expect(res.writes.length).toBe(before);
    expect(res.end).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
