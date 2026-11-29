import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const root = path.resolve(__dirname, "../..");
const swSource = fs.readFileSync(path.join(root, "client/public/sw.js"), "utf8");

type Handler = (event: any) => void;

/** Load sw.js in a fake service-worker scope and expose its listeners. */
function loadSw(opts: { language?: string; online?: boolean } = {}) {
  const handlers: Record<string, Handler> = {};
  const stores = new Map<string, Map<string, unknown>>([["old-cache", new Map()]]);
  const shown: Array<{ title: string; options: any }> = [];
  const store = (name: string) => {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name)!;
  };
  const caches = {
    open: async (name: string) => ({
      addAll: async (urls: string[]) => urls.forEach((u) => store(name).set(u, `body:${u}`)),
      put: async (req: any, res: any) => {
        store(name).set(typeof req === "string" ? req : req.url, res);
      },
    }),
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    match: async (req: any) => {
      const key = typeof req === "string" ? req : new URL(req.url).pathname;
      for (const s of stores.values()) if (s.has(key)) return s.get(key);
      return undefined;
    },
  };
  const scope: any = {
    location: { origin: "https://app.test" },
    navigator: { language: opts.language ?? "en-US" },
    addEventListener: (type: string, fn: Handler) => (handlers[type] = fn),
    skipWaiting: () => undefined,
    clients: { claim: async () => undefined, matchAll: async () => [] },
    registration: {
      showNotification: async (title: string, options: any) => shown.push({ title, options }),
    },
  };
  scope.self = scope;
  const ctx = vm.createContext({
    ...scope,
    caches,
    URL,
    Promise,
    String,
    fetch: async () => {
      if (opts.online === false) throw new TypeError("offline");
      return { ok: true, clone: () => ({}) };
    },
  });
  ctx.self = ctx;
  vm.runInContext(swSource, ctx);
  const run = async (type: string, event: any) => {
    let pending: Promise<unknown> | undefined;
    handlers[type]({
      ...event,
      waitUntil: (p: Promise<unknown>) => (pending = p),
      respondWith: (p: Promise<unknown>) => (pending = p),
    });
    return pending;
  };
  return { handlers, stores, shown, run };
}

describe("service worker behaviour", () => {
  it("clears every cache on CLEAR_CACHE and ignores other messages", async () => {
    const sw = loadSw();
    await sw.run("message", { data: { type: "SET_SESSION_MARKER", sessionMarker: "x" } });
    expect(sw.stores.size).toBe(1);
    await sw.run("message", { data: { type: "CLEAR_CACHE" } });
    expect(sw.stores.size).toBe(0);
  });

  it("precaches offline.html and a bumped cache name", async () => {
    const sw = loadSw();
    expect(swSource).not.toContain('"muhasib-v2"');
    await sw.run("install", {});
    const names = [...sw.stores.keys()].filter((n) => n !== "old-cache");
    expect(names).toEqual([expect.stringMatching(/^muhasib-v(?!2$)\d+$/)]);
    expect(sw.stores.get(names[0])!.has("/offline.html")).toBe(true);
    await sw.run("activate", {});
    expect(sw.stores.has("old-cache")).toBe(false);
  });

  it('serves offline.html (not the manifest or the "/" shell) for offline navigations', async () => {
    const sw = loadSw({ online: false });
    await sw.run("install", {});
    // A cached public homepage must not be served for a /firm/* navigation.
    sw.stores.get("muhasib-v3")!.set("/", "body:home");
    const res = await sw.run("fetch", {
      request: {
        url: "https://app.test/firm/clients",
        method: "GET",
        mode: "navigate",
        headers: new Headers(),
      },
    });
    expect(res).toBe("body:/offline.html");
  });

  it("uses icon files that exist in client/public and localises action titles", async () => {
    const en = loadSw({ language: "en-US" });
    await en.run("push", { data: { json: () => ({ title: "T", body: "B" }), text: () => "" } });
    const { options } = en.shown[0];
    for (const p of [options.icon, options.badge]) {
      expect(fs.existsSync(path.join(root, "client/public", p))).toBe(true);
    }
    expect(options.actions.map((a: any) => a.title)).toEqual(["Open", "Dismiss"]);
    const ar = loadSw({ language: "ar-AE" });
    await ar.run("push", { data: { json: () => ({ title: "T" }), text: () => "" } });
    expect(ar.shown[0].options.actions[0].title).not.toBe("Open");
  });

  it("server push payload icons point at existing files", () => {
    const src = fs.readFileSync(
      path.join(root, "server/services/push-notification.service.ts"),
      "utf8"
    );
    const icons = [...src.matchAll(/"(\/[\w-]+\.png)"/g)].map((m) => m[1]);
    expect(icons.length).toBeGreaterThanOrEqual(2);
    for (const i of icons) expect(fs.existsSync(path.join(root, "client/public", i))).toBe(true);
    expect(src).not.toContain("/icons/");
  });
});
