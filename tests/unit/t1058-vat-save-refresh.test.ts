// @vitest-environment jsdom
// T-1058: refresh the saved VAT workpaper when switching workpapers or clients mid-save.
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { Route, Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Toaster } from "../../client/src/components/ui/toaster";
import { TooltipProvider } from "../../client/src/components/ui/tooltip";
import { loadFirmNamespaces, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Body = Record<string, unknown>;
type MockClient = { id: string; name: string; emirate?: string | null };
type MockOpts = {
  lists?: Record<string, string[]>;
  owners?: Record<string, string>;
  rowsByWp?: Record<string, Body[]>;
  postGate?: Promise<void>;
  patchGate?: Promise<void>;
  deleteGate?: Promise<void>;
  bulkGate?: Promise<void>;
  scanGate?: Promise<void>;
  createGate?: Promise<void>;
};

const CLIENT_ID = "client-1";
const PAGE = `/firm/clients/${CLIENT_ID}/vat-workpaper`;
const WP1 = "Jan 1 - Mar 31 · draft";
const WP2 = "Apr 1 - Jun 30 · draft";
const PERIODS: Record<string, [string, string]> = {
  "wp-1": ["2026-01-01", "2026-03-31"],
  "wp-2": ["2026-04-01", "2026-06-30"],
  "wp-c2": ["2026-07-01", "2026-09-30"],
  "wp-created": ["2026-10-01", "2026-12-31"],
};

let container: HTMLDivElement;
let root: Root;
const spy = {
  lists: [] as string[],
  detail: [] as string[],
  posts: [] as Array<{ wpId: string; body: Body }>,
  patches: [] as Array<{ wpId: string; rowId: string; body: Body }>,
  deletes: [] as Array<{ wpId: string; rowId: string }>,
  bulk: [] as Array<{ wpId: string; body: Body }>,
  scans: [] as Array<{ wpId: string; body: Body }>,
};

function createGate() {
  let release = () => {};
  const promise = new Promise<void>((r) => {
    release = r;
  });
  return { promise, release };
}

const summary = (id: string, companyId = CLIENT_ID) => {
  const [periodStart, periodEnd] = PERIODS[id] ?? ["2026-01-01", "2026-03-31"];
  return { id, companyId, companyName: "Client LLC", periodStart, periodEnd, status: "draft" };
};
const row = (id: string, sourceMethod: string, overrides: Body = {}): Body => ({
  id,
  rowCategory: "standard_sale",
  invoiceNumber: `INV-${id}`,
  emirate: "dubai",
  status: "approved",
  sourceMethod,
  ...overrides,
});
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

function mockFetch(clients: MockClient[], options: MockOpts = {}) {
  const lists: Record<string, string[]> = Object.fromEntries(
    Object.entries(options.lists ?? { [CLIENT_ID]: ["wp-1", "wp-2"] }).map(([cid, ids]) => [
      cid,
      [...ids],
    ])
  );
  const owners: Record<string, string> = { ...(options.owners ?? {}) };
  const rowsByWp: Record<string, Body[]> = {
    "wp-1": [row("r1", "manual"), row("r2", "manual")],
    "wp-2": [row("b1", "manual")],
    "wp-c2": [row("c2-1", "manual")],
    ...(options.rowsByWp
      ? Object.fromEntries(
          Object.entries(options.rowsByWp).map(([id, list]) => [id, list.map((r) => ({ ...r }))])
        )
      : {}),
  };
  let nextRowId = 100;
  const ctx = { membership: { firm: { name: "Firm" }, role: "firm_owner", permissions: [] } };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!onlineManager.isOnline()) {
        throw new TypeError("Failed to fetch");
      }
      const url = new URL(String(input), "http://localhost");
      const { pathname: path } = url;
      const method = (init?.method ?? "GET").toUpperCase();
      const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as Body) : undefined;

      if (path === "/api/csrf-token") return json({ csrfToken: "test-csrf" });
      if (path === "/api/firm/clients")
        return json(clients.map((c) => ({ assignedStaff: [], ...c })));
      if (path === "/api/firm/bookkeeper-dashboard") return json({ clients: [] });
      if (path === "/api/firm/context") return json(ctx);

      if (method === "POST" && path === "/api/firm/vat-workpapers") {
        await options.createGate;
        const cid = String(parsed?.companyId ?? CLIENT_ID);
        const id = "wp-created";
        lists[cid] = [...(lists[cid] ?? []), id];
        owners[id] = cid;
        rowsByWp[id] = [];
        return json(summary(id, cid));
      }

      const bulkMatch =
        method === "POST" ? path.match(/^\/api\/firm\/vat-workpapers\/([^/]+)\/rows\/bulk$/) : null;
      if (bulkMatch) {
        const wpId = bulkMatch[1];
        spy.bulk.push({ wpId, body: parsed ?? {} });
        await options.bulkGate;
        const incoming = Array.isArray(parsed?.rows) ? (parsed.rows as Body[]) : [];
        rowsByWp[wpId] = [
          ...(rowsByWp[wpId] ?? []),
          ...incoming.map((item) => row(`r-bulk-${++nextRowId}`, "import", item)),
        ];
        return json({ created: incoming.length });
      }

      const addMatch =
        method === "POST" ? path.match(/^\/api\/firm\/vat-workpapers\/([^/]+)\/rows$/) : null;
      if (addMatch) {
        const wpId = addMatch[1];
        spy.posts.push({ wpId, body: parsed ?? {} });
        await options.postGate;
        const created = row(`r-new-${++nextRowId}`, "manual", parsed);
        rowsByWp[wpId] = [...(rowsByWp[wpId] ?? []), created];
        return json(created);
      }

      const scanMatch =
        method === "POST" ? path.match(/^\/api\/firm\/vat-workpapers\/([^/]+)\/scan$/) : null;
      if (scanMatch) {
        const wpId = scanMatch[1];
        spy.scans.push({ wpId, body: parsed ?? {} });
        await options.scanGate;
        const draft = row(`r-scan-${++nextRowId}`, "ocr", {
          ...((parsed?.draftRow as Body | undefined) ?? {}),
          status: "draft",
          sourceMethod: "ocr",
        });
        rowsByWp[wpId] = [...(rowsByWp[wpId] ?? []), draft];
        return json({ row: draft });
      }

      const patchMatch =
        method === "PATCH"
          ? path.match(/^\/api\/firm\/vat-workpapers\/([^/]+)\/rows\/([^/]+)$/)
          : null;
      if (patchMatch) {
        const [, wpId, rowId] = patchMatch;
        spy.patches.push({ wpId, rowId, body: parsed ?? {} });
        await options.patchGate;
        let updated = row(rowId, "manual", parsed);
        rowsByWp[wpId] = (rowsByWp[wpId] ?? []).map((existing) => {
          if (existing.id !== rowId) return existing;
          updated = { ...existing, ...parsed };
          return updated;
        });
        return json(updated);
      }

      const deleteMatch =
        method === "DELETE"
          ? path.match(/^\/api\/firm\/vat-workpapers\/([^/]+)\/rows\/([^/]+)$/)
          : null;
      if (deleteMatch) {
        const [, wpId, rowId] = deleteMatch;
        spy.deletes.push({ wpId, rowId });
        await options.deleteGate;
        rowsByWp[wpId] = (rowsByWp[wpId] ?? []).filter((existing) => existing.id !== rowId);
        return json({ ok: true });
      }

      if (method === "GET" && path === "/api/firm/vat-workpapers") {
        const cid = url.searchParams.get("companyId") ?? "";
        spy.lists.push(cid);
        return json({ workpapers: (lists[cid] ?? []).map((id) => summary(id, cid)) });
      }

      const detailMatch =
        method === "GET" ? path.match(/^\/api\/firm\/vat-workpapers\/([^/]+)$/) : null;
      if (detailMatch) {
        const wpId = detailMatch[1];
        spy.detail.push(wpId);
        const owner = owners[wpId] ?? CLIENT_ID;
        return json({
          workpaper: summary(wpId, owner),
          rows: [...(rowsByWp[wpId] ?? [])],
          accessLevel: "full",
        });
      }

      return json({});
    })
  );
}

const settle = async (ticks = 15) => {
  for (let i = 0; i < ticks; i++) await act(async () => new Promise((r) => setTimeout(r, 20)));
};

async function mountAt(url: string) {
  await loadFirmNamespaces("en");
  useI18n.getState().setLocale("en");
  const { default: Page } = await import("../../client/src/pages/firm/VatWorkpaperPage");
  const loc = memoryLocation({ path: url, record: true });
  const route = h(Route, { path: "/firm/clients/:companyId/vat-workpaper" }, () => h(Page));
  const tree = h(Router, { hook: loc.hook, searchHook: loc.searchHook }, route);
  await act(async () =>
    root.render(
      h(QueryClientProvider, { client: queryClient }, h(TooltipProvider, null, tree, h(Toaster)))
    )
  );
  await settle(35);
  return loc;
}

beforeAll(() => {
  const noop = () => {};
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe = noop;
    unobserve = noop;
    disconnect = noop;
  };
  (Element.prototype as any).scrollIntoView ??= noop;
  (Element.prototype as any).hasPointerCapture ??= () => false;
  (Element.prototype as any).releasePointerCapture ??= noop;
  window.matchMedia ??= ((media: string) => ({
    matches: false,
    media,
    onchange: null,
    dispatchEvent: () => false,
    addListener: noop,
    removeListener: noop,
    addEventListener: noop,
    removeEventListener: noop,
  })) as any;
});

beforeEach(() => {
  queryClient.clear();
  Object.assign(spy, {
    lists: [],
    detail: [],
    posts: [],
    patches: [],
    deletes: [],
    bulk: [],
    scans: [],
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  queryClient.clear();
  vi.unstubAllGlobals();
});

const q = (id: string) => document.body.querySelector(`[data-testid="${id}"]`);
const invoiceInput = () =>
  document.body.querySelector('input[placeholder="INV-1001"]') as HTMLInputElement;
const entryFormRow = () => invoiceInput()?.closest("tr") ?? null;
const pasteBox = () => q("textarea-vat-paste-rows") as HTMLTextAreaElement;
const workpaperTrigger = () =>
  Array.from(document.body.querySelectorAll("label"))
    .find((el) => el.textContent?.trim() === "Workpaper")
    ?.parentElement?.querySelector('[role="combobox"]') ?? null;

const renderedInvoices = () =>
  Array.from(entryFormRow()?.closest("tbody")?.querySelectorAll("tr") ?? [])
    .slice(1)
    .map((tr) => tr.querySelector("p.font-medium")?.textContent?.trim() ?? "")
    .filter(Boolean);

async function clickNow(btn: Element | null | undefined, ticks = 5) {
  expect(btn).not.toBeNull();
  expect(btn).toBeDefined();
  await act(async () => (btn as HTMLButtonElement).click());
  await settle(ticks);
}

async function clickBtn(scope: ParentNode | null | undefined, label: string, ticks = 15) {
  const btn = Array.from(scope?.querySelectorAll("button") ?? []).find(
    (b) => b.textContent?.trim() === label
  );
  expect(btn).toBeDefined();
  await act(async () => (btn as HTMLButtonElement).click());
  await settle(ticks);
}

const clickEntry = (label: "Add" | "Save" | "Clear", ticks = 15) =>
  clickBtn(entryFormRow(), label, ticks);

const clickEditRow = (inv: string) => {
  const rows = Array.from(entryFormRow()?.closest("tbody")?.querySelectorAll("tr") ?? []);
  return clickBtn(
    rows.find((el) => el.textContent?.includes(inv)),
    "Edit",
    5
  );
};

async function typeInto(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const typeInvoice = (value: string) => typeInto(invoiceInput(), value);

async function pickOption(trigger: Element | null, label: string) {
  expect(trigger).not.toBeNull();
  const key = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  await act(async () => void trigger!.dispatchEvent(key));
  await settle(5);
  const opt = Array.from(document.body.querySelectorAll('[role="option"]')).find(
    (o) => o.textContent?.trim() === label
  );
  expect(opt).toBeDefined();
  await act(async () => (opt as HTMLElement).click());
  await settle(5);
}

async function clickDialog(id: "button-stay-on-editor" | "button-leave-without-saving") {
  expect(q("dialog-leave-without-saving")).not.toBeNull();
  await act(async () => (q(id) as HTMLButtonElement).click());
  await settle(id === "button-leave-without-saving" ? 15 : 5);
}

const leaveToWp2 = async () => {
  await pickOption(workpaperTrigger(), WP2);
  await clickDialog("button-leave-without-saving");
};

async function openTab(label: string) {
  const tab = Array.from(document.body.querySelectorAll('[role="tab"]')).find(
    (el) => el.textContent?.trim() === label
  );
  expect(tab).toBeDefined();
  await act(async () => {
    tab!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
  });
  await settle(5);
}

describe("T-1058 VAT workpaper save refresh", () => {
  it("refreshes workpaper A after adding a row while switching to B and back", async () => {
    const postGate = createGate();
    mockFetch([{ id: CLIENT_ID, name: "Client LLC", emirate: "dubai" }], {
      postGate: postGate.promise,
    });
    await mountAt(PAGE);
    expect(renderedInvoices()).toEqual(["INV-r1", "INV-r2"]);

    await typeInvoice("INV-NEW-A");
    await clickEntry("Add", 5);
    expect(spy.posts).toHaveLength(1);
    expect(spy.posts[0].wpId).toBe("wp-1");

    await leaveToWp2();
    expect(renderedInvoices()).toEqual(["INV-b1"]);

    const wp1FetchesBefore = spy.detail.filter((id) => id === "wp-1").length;
    await act(async () => postGate.release());
    await settle();

    await pickOption(workpaperTrigger(), WP1);
    await settle();

    expect(spy.detail.filter((id) => id === "wp-1").length).toBeGreaterThan(wp1FetchesBefore);
    expect(renderedInvoices()).toContain("INV-NEW-A");
  }, 60_000);

  it("refreshes workpaper A after editing a row while switching to B and back", async () => {
    const patchGate = createGate();
    mockFetch([{ id: CLIENT_ID, name: "Client LLC", emirate: "dubai" }], {
      patchGate: patchGate.promise,
    });
    await mountAt(PAGE);
    expect(renderedInvoices()).toEqual(["INV-r1", "INV-r2"]);

    await clickEditRow("INV-r1");
    await typeInvoice("INV-r1-EDITED");
    await clickEntry("Save", 5);
    expect(spy.patches).toHaveLength(1);
    expect(spy.patches[0].wpId).toBe("wp-1");

    await leaveToWp2();
    expect(renderedInvoices()).toEqual(["INV-b1"]);

    const wp1FetchesBefore = spy.detail.filter((id) => id === "wp-1").length;
    await act(async () => patchGate.release());
    await settle();

    await pickOption(workpaperTrigger(), WP1);
    await settle();

    expect(spy.detail.filter((id) => id === "wp-1").length).toBeGreaterThan(wp1FetchesBefore);
    expect(renderedInvoices()).toContain("INV-r1-EDITED");
    expect(renderedInvoices()).not.toContain("INV-r1");
  }, 60_000);

  it("refreshes workpaper A after deleting a row while switching to B and back", async () => {
    const deleteGate = createGate();
    mockFetch([{ id: CLIENT_ID, name: "Client LLC", emirate: "dubai" }], {
      deleteGate: deleteGate.promise,
    });
    await mountAt(PAGE);
    expect(renderedInvoices()).toEqual(["INV-r1", "INV-r2"]);

    const deleteBtn = document.body.querySelector('button[aria-label="Delete INV-r1"]');
    await clickNow(deleteBtn, 5);
    await clickNow(q("button-confirm-accept"), 5);
    expect(spy.deletes).toHaveLength(1);
    expect(spy.deletes[0]).toEqual({ wpId: "wp-1", rowId: "r1" });

    await pickOption(workpaperTrigger(), WP2);
    await settle();
    expect(renderedInvoices()).toEqual(["INV-b1"]);

    const wp1FetchesBefore = spy.detail.filter((id) => id === "wp-1").length;
    await act(async () => deleteGate.release());
    await settle();

    await pickOption(workpaperTrigger(), WP1);
    await settle();

    expect(spy.detail.filter((id) => id === "wp-1").length).toBeGreaterThan(wp1FetchesBefore);
    expect(renderedInvoices()).not.toContain("INV-r1");
    expect(renderedInvoices()).toContain("INV-r2");
  }, 60_000);

  it("refreshes workpaper A after pasting rows while switching to B and back", async () => {
    const bulkGate = createGate();
    mockFetch([{ id: CLIENT_ID, name: "Client LLC", emirate: "dubai" }], {
      bulkGate: bulkGate.promise,
    });
    await mountAt(PAGE);
    expect(renderedInvoices()).toEqual(["INV-r1", "INV-r2"]);

    await typeInto(
      pasteBox(),
      [
        "standard_sale\tINV-PASTE-1\t2026-02-10\tCo A\t\t\t100\t5\t105\t",
        "standard_sale\tINV-PASTE-2\t2026-02-11\tCo B\t\t\t200\t10\t210\t",
      ].join("\n")
    );
    await clickBtn(document.body, "Add pasted rows", 5);
    expect(spy.bulk).toHaveLength(1);
    expect(spy.bulk[0].wpId).toBe("wp-1");

    await leaveToWp2();
    expect(renderedInvoices()).toEqual(["INV-b1"]);

    const wp1FetchesBefore = spy.detail.filter((id) => id === "wp-1").length;
    await act(async () => bulkGate.release());
    await settle();

    await pickOption(workpaperTrigger(), WP1);
    await settle();

    expect(spy.detail.filter((id) => id === "wp-1").length).toBeGreaterThan(wp1FetchesBefore);
    expect(renderedInvoices()).toContain("INV-PASTE-1");
    expect(renderedInvoices()).toContain("INV-PASTE-2");
  }, 60_000);

  it("refreshes client 1 list and detail after switching to client 2 mid-save", async () => {
    const postGate = createGate();
    mockFetch(
      [
        { id: CLIENT_ID, name: "Client One", emirate: "dubai" },
        { id: "client-2", name: "Client Two", emirate: "fujairah" },
      ],
      {
        lists: { [CLIENT_ID]: ["wp-1"], "client-2": ["wp-c2"] },
        owners: { "wp-1": CLIENT_ID, "wp-c2": "client-2" },
        postGate: postGate.promise,
      }
    );
    const loc = await mountAt(PAGE);
    expect(document.body.querySelector("h1")?.textContent).toBe("Client One");
    const c1ListsBefore = spy.lists.filter((cid) => cid === CLIENT_ID).length;
    const wp1DetailBefore = spy.detail.filter((id) => id === "wp-1").length;

    await typeInvoice("INV-C1-MID");
    await clickEntry("Add", 5);
    expect(spy.posts).toHaveLength(1);
    expect(spy.posts[0].wpId).toBe("wp-1");

    await act(async () => loc.navigate("/firm/clients/client-2/vat-workpaper"));
    await settle(25);
    expect(document.body.querySelector("h1")?.textContent).toBe("Client Two");

    await act(async () => postGate.release());
    await settle();

    expect(queryClient.getQueryState(["/api/firm/vat-workpapers", CLIENT_ID])?.isInvalidated).toBe(
      true
    );

    await act(async () => loc.navigate(PAGE));
    await settle(25);
    expect(document.body.querySelector("h1")?.textContent).toBe("Client One");
    expect(spy.lists.filter((cid) => cid === CLIENT_ID).length).toBeGreaterThan(c1ListsBefore);
    expect(spy.detail.filter((id) => id === "wp-1").length).toBeGreaterThan(wp1DetailBefore);
    expect(renderedInvoices()).toContain("INV-C1-MID");
  }, 60_000);

  it("refetches workpaper A and shows the new row on a normal save", async () => {
    mockFetch([{ id: CLIENT_ID, name: "Client LLC", emirate: "dubai" }]);
    await mountAt(PAGE);
    const wp1DetailBefore = spy.detail.filter((id) => id === "wp-1").length;

    await typeInvoice("INV-NORMAL");
    await clickEntry("Add");

    expect(spy.posts).toHaveLength(1);
    expect(spy.detail.filter((id) => id === "wp-1").length).toBeGreaterThan(wp1DetailBefore);
    expect(renderedInvoices()).toContain("INV-NORMAL");
    expect(invoiceInput().value).toBe("");
  }, 60_000);

  it("does not clear text typed into workpaper B when a late save from A finishes", async () => {
    const postGate = createGate();
    mockFetch([{ id: CLIENT_ID, name: "Client LLC", emirate: "dubai" }], {
      postGate: postGate.promise,
    });
    await mountAt(PAGE);

    await typeInvoice("INV-LATE-A");
    await clickEntry("Add", 5);
    expect(spy.posts).toHaveLength(1);

    await leaveToWp2();
    await typeInvoice("INV-TYPED-IN-B");
    expect(invoiceInput().value).toBe("INV-TYPED-IN-B");

    await act(async () => postGate.release());
    await settle();

    expect(invoiceInput().value).toBe("INV-TYPED-IN-B");
  }, 60_000);

  it("does not select a created workpaper when switching clients mid-create", async () => {
    const gate = createGate();
    mockFetch(
      [
        { id: CLIENT_ID, name: "Client One", emirate: "dubai" },
        { id: "client-2", name: "Client Two", emirate: "fujairah" },
      ],
      {
        lists: { [CLIENT_ID]: ["wp-1"], "client-2": ["wp-c2"] },
        owners: { "wp-1": CLIENT_ID, "wp-c2": "client-2" },
        createGate: gate.promise,
      }
    );
    const loc = await mountAt(PAGE);
    const c1ListsBefore = spy.lists.filter((cid) => cid === CLIENT_ID).length;

    await clickBtn(document.body, "Create/Open", 5);
    await act(async () => loc.navigate("/firm/clients/client-2/vat-workpaper"));
    await settle(25);
    expect(document.body.querySelector("h1")?.textContent).toBe("Client Two");

    await act(async () => gate.release());
    await settle();

    expect(document.body.querySelector("h1")?.textContent).toBe("Client Two");
    expect(spy.detail).not.toContain("wp-created");
    expect(loc.history[loc.history.length - 1]).not.toContain("wp-created");

    await act(async () => loc.navigate(PAGE));
    await settle(25);
    expect(spy.lists.filter((cid) => cid === CLIENT_ID).length).toBeGreaterThan(c1ListsBefore);
  }, 60_000);

  it("does not post an offline save to workpaper B when the connection returns", async () => {
    mockFetch([{ id: CLIENT_ID, name: "Client LLC", emirate: "dubai" }]);
    await mountAt(PAGE);
    try {
      await typeInvoice("INV-OFFLINE-A");
      onlineManager.setOnline(false);

      await clickEntry("Add");
      expect(spy.posts).toHaveLength(0);
      expect(document.body.textContent).toContain("Could not add VAT row");
      expect(invoiceInput().value).toBe("INV-OFFLINE-A");

      await leaveToWp2();
      await act(async () => onlineManager.setOnline(true));
      await settle();

      expect(spy.posts.some((p) => p.wpId === "wp-2")).toBe(false);
      expect(spy.posts).toHaveLength(0);
    } finally {
      onlineManager.setOnline(true);
    }
  }, 60_000);

  it("does not clear text typed into workpaper B when a late scan from A finishes", async () => {
    const scanGate = createGate();
    mockFetch([{ id: CLIENT_ID, name: "Client LLC", emirate: "dubai" }], {
      scanGate: scanGate.promise,
    });
    await mountAt(PAGE);

    await openTab("OCR drafts");
    await clickBtn(document.body, "Log OCR draft", 5);
    expect(spy.scans).toHaveLength(1);
    expect(spy.scans[0].wpId).toBe("wp-1");

    await pickOption(workpaperTrigger(), WP2);
    await settle();
    await openTab("Entry grid");
    await typeInvoice("INV-TYPED-IN-B");
    expect(invoiceInput().value).toBe("INV-TYPED-IN-B");

    await act(async () => scanGate.release());
    await settle();

    expect(invoiceInput().value).toBe("INV-TYPED-IN-B");
    expect(spy.scans).toHaveLength(1);
    expect(spy.scans[0].wpId).toBe("wp-1");
  }, 60_000);
});
