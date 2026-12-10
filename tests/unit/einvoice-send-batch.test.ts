import { describe, expect, it } from "vitest";
import {
  abandonedSendCount,
  MAX_PER_COMPANY_IN_FLIGHT,
  runBoundedPool,
  sendConcurrency,
  type PoolOptions,
} from "../../server/services/einvoice/send-batch";

const base: PoolOptions = {
  concurrency: 5,
  perKeyLimit: 2,
  budgetMs: 5_000,
  itemTimeoutMs: 5_000,
  maxAbandoned: 5,
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("send pool", () => {
  it("never runs more than the concurrency or the per-company limit at once", async () => {
    let running = 0;
    let peak = 0;
    const perKey = new Map<string, number>();
    let peakKey = 0;
    const items = Array.from({ length: 20 }, (_, i) => ({ k: i % 2 ? "a" : "b" }));
    await runBoundedPool(
      items,
      (i) => i.k,
      async (i) => {
        running++;
        perKey.set(i.k, (perKey.get(i.k) ?? 0) + 1);
        peak = Math.max(peak, running);
        peakKey = Math.max(peakKey, perKey.get(i.k)!);
        await sleep(5);
        running--;
        perKey.set(i.k, perKey.get(i.k)! - 1);
      },
      base
    );
    expect(peak).toBeLessThanOrEqual(4); // two companies x 2
    expect(peakKey).toBe(2);
  });

  it("one throw does not end the batch", async () => {
    const done: number[] = [];
    await runBoundedPool(
      [1, 2, 3, 4],
      (n) => `c${n}`,
      async (n) => {
        if (n === 2) throw new Error("boom");
        done.push(n);
      },
      base
    );
    expect(done.sort()).toEqual([1, 3, 4]);
  });

  it("a hang frees its slot after the timeout and the run still returns; its late result stands", async () => {
    let release!: () => void;
    const hung = new Promise<void>((r) => (release = r));
    const done: number[] = [];
    const res = await runBoundedPool(
      [1, 2, 3],
      (n) => `c${n}`,
      async (n) => {
        if (n === 1) await hung;
        done.push(n);
      },
      { ...base, concurrency: 2, itemTimeoutMs: 30 }
    );
    expect(res.abandoned).toBe(1);
    expect(done.sort()).toEqual([2, 3]);
    expect(abandonedSendCount()).toBe(1);
    release();
    await sleep(5);
    expect(done.sort()).toEqual([1, 2, 3]);
    expect(abandonedSendCount()).toBe(0);
  });

  it("running plus overrun sends never exceed the concurrency, across runs", async () => {
    const releases: Array<() => void> = [];
    let started = 0;
    const hang = async () => {
      started++;
      await new Promise<void>((r) => releases.push(r));
    };
    const opts = { ...base, concurrency: 3, itemTimeoutMs: 20 };
    const first = await runBoundedPool([1, 2, 3, 4, 5, 6], (n) => `c${n}`, hang, opts);
    expect(started).toBe(3);
    expect(first.blockedByAbandoned).toBe(true);
    expect(abandonedSendCount()).toBe(3);
    // A second run in the same process starts nothing while all three are still hanging.
    await runBoundedPool([7, 8], (n) => `c${n}`, hang, opts);
    expect(started).toBe(3);
    // One ends: exactly one slot comes back.
    releases[0]();
    await sleep(5);
    await runBoundedPool([9, 10, 11], (n) => `c${n}`, hang, opts);
    expect(started).toBe(4);
    releases.forEach((r) => r());
    await sleep(5);
    expect(abandonedSendCount()).toBe(0);
  });

  it("starts no new document after the run budget", async () => {
    const started: number[] = [];
    const res = await runBoundedPool(
      Array.from({ length: 10 }, (_, i) => i),
      () => "c",
      async (n) => {
        started.push(n);
        await sleep(30);
      },
      { ...base, concurrency: 1, perKeyLimit: 1, budgetMs: 50 }
    );
    expect(res.budgetExhausted).toBe(true);
    expect(started.length).toBeLessThan(10);
  });

  it("stopKey drops the rest of that company only", async () => {
    const done: string[] = [];
    await runBoundedPool(
      ["a1", "a2", "a3", "b1"],
      (s) => s[0],
      async (s) => {
        await sleep(5);
        done.push(s);
        if (s === "a1") return { stopKey: true };
      },
      { ...base, concurrency: 1, perKeyLimit: 1 }
    );
    expect(done).toEqual(["a1", "b1"]);
  });
});

describe("per-company order and stand-down", () => {
  it("sends one document per company at a time, oldest first, even while an earlier one overran", async () => {
    expect(MAX_PER_COMPANY_IN_FLIGHT).toBe(1);
    let release!: () => void;
    const hung = new Promise<void>((r) => (release = r));
    const order: string[] = [];
    const opts = { ...base, perKeyLimit: MAX_PER_COMPANY_IN_FLIGHT, itemTimeoutMs: 20 };
    // Run 1: the company's first document hangs past its limit.
    await runBoundedPool(
      ["a1", "a2"],
      (x) => x[0],
      async (x) => {
        order.push(x);
        if (x === "a1") await hung;
      },
      opts
    );
    expect(order).toEqual(["a1"]); // a2 never overtakes the overrun a1
    // Run 2 (later): still blocked for company a, but company b goes ahead.
    await runBoundedPool(
      ["a2", "b1"],
      (x) => x[0],
      async (x) => {
        order.push(x);
      },
      opts
    );
    expect(order).toEqual(["a1", "b1"]);
    release();
    await sleep(5);
    await runBoundedPool(
      ["a2"],
      (x) => x[0],
      async (x) => void order.push(x),
      opts
    );
    expect(order).toEqual(["a1", "b1", "a2"]);
    const parallel: number[] = [];
    let running = 0;
    await runBoundedPool(
      ["c1", "c2", "c3"],
      (x) => x[0],
      async () => {
        running++;
        parallel.push(running);
        await sleep(5);
        running--;
      },
      opts
    );
    expect(Math.max(...parallel)).toBe(1);
  });

  it("stopAll ends new starts for every company in the run", async () => {
    const done: string[] = [];
    await runBoundedPool(
      ["a1", "b1", "c1"],
      (x) => x[0],
      async (x) => {
        await sleep(5);
        done.push(x);
        return { stopAll: true };
      },
      { ...base, concurrency: 1 }
    );
    expect(done).toEqual(["a1"]);
  });
});

describe("sendConcurrency", () => {
  it("clamps 1-5 and stays under a third of a small DB pool", () => {
    expect(sendConcurrency({} as NodeJS.ProcessEnv, null)).toBe(5);
    expect(sendConcurrency({ EINVOICE_SEND_CONCURRENCY: "99" } as never, null)).toBe(5);
    expect(sendConcurrency({ EINVOICE_SEND_CONCURRENCY: "0" } as never, null)).toBe(1);
    expect(sendConcurrency({ EINVOICE_SEND_CONCURRENCY: "x" } as never, 30)).toBe(5);
    expect(sendConcurrency({} as NodeJS.ProcessEnv, 10)).toBe(3);
    expect(sendConcurrency({} as NodeJS.ProcessEnv, 2)).toBe(1);
  });
});
