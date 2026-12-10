// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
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
  clients: 0,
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
      const url = new URL(String(input), "http://localhost");
      const { pathname: path } = url;
      const method = (init?.method ?? "GET").toUpperCase();
      const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as Body) : undefined;

      if (path === "/api/csrf-token") return json({ csrfToken: "test-csrf" });
      if (path === "/api/firm/clients") {
        spy.clients += 1;
        return json(clients.map((c) => ({ assignedStaff: [], invoiceCount: spy.clients, ...c })));
      }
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
    clients: 0,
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
const counterpartyInput = () =>
  document.body.querySelector('input[placeholder="Customer / vendor"]') as HTMLInputElement;
const entryFormRow = () => invoiceInput()?.closest("tr") ?? null;
const workpaperTrigger = () =>
  Array.from(document.body.querySelectorAll("label"))
    .find((el) => el.textContent?.trim() === "Workpaper")
    ?.parentElement?.querySelector('[role="combobox"]') ?? null;
const periodStartTrigger = () =>
  Array.from(document.body.querySelectorAll("label"))
    .find((el) => el.textContent?.trim() === "Period start")
    ?.parentElement?.querySelector("button") ?? null;

const renderedInvoices = () =>
  Array.from(entryFormRow()?.closest("tbody")?.querySelectorAll("tr") ?? [])
    .slice(1)
    .map((tr) => tr.querySelector("p.font-medium")?.textContent?.trim() ?? "")
    .filter(Boolean);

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

async function typeInto(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const typeInvoice = (value: string) => typeInto(invoiceInput(), value);

async function switchTab(label: string) {
  const tab = Array.from(document.body.querySelectorAll('[role="tab"]')).find(
    (el) => el.textContent?.trim() === label
  );
  expect(tab).toBeDefined();
  await act(async () => {
    tab!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    (tab as HTMLElement).click();
  });
  await settle(5);
}

async function chooseEvidenceFile(file: File) {
  const input = q("input-vat-evidence-upload") as HTMLInputElement | null;
  expect(input).not.toBeNull();
  const list = {
    0: file,
    length: 1,
    item: (index: number) => (index === 0 ? file : null),
    [Symbol.iterator]: function* () {
      yield file;
    },
  } as unknown as FileList;
  await act(async () => {
    Object.defineProperty(input!, "files", { value: list, configurable: true });
    input!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle(5);
  return input!;
}

async function pickPeriodStartDay(day: number) {
  const trigger = periodStartTrigger();
  expect(trigger).not.toBeNull();
  await act(async () => (trigger as HTMLButtonElement).click());
  await settle(5);
  const cell = Array.from(
    document.body.querySelectorAll<HTMLButtonElement>('button[name="day"]')
  ).find((b) => b.textContent?.trim() === String(day) && !b.className.includes("day-outside"));
  expect(cell).toBeDefined();
  await act(async () => cell!.click());
  await settle(5);
}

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

describe("VAT workpaper period switch", () => {
  it("switching workpaper clears a drafted row and the chosen evidence file", async () => {
    // Arrange
    mockFetch([{ id: CLIENT_ID, name: "Client LLC", emirate: "dubai" }]);
    await mountAt(PAGE);
    expect(renderedInvoices()).toEqual(["INV-r1", "INV-r2"]);

    // Act
    await typeInvoice("INV-OLD-PERIOD");
    await switchTab("OCR drafts");
    const beforeInput = await chooseEvidenceFile(
      new File(["receipt-bytes"], "wp1-receipt.pdf", { type: "application/pdf" })
    );
    expect(document.body.textContent).toContain("wp1-receipt.pdf");

    await leaveToWp2();

    // Assert
    const afterInput = q("input-vat-evidence-upload") as HTMLInputElement | null;
    expect(afterInput).not.toBeNull();
    expect(afterInput).not.toBe(beforeInput);
    expect(afterInput!.value).toBe("");
    expect(afterInput!.files?.length ?? 0).toBe(0);
    expect(document.body.textContent).not.toContain("wp1-receipt.pdf");

    await switchTab("Entry grid");
    expect(invoiceInput().value).toBe("");
    expect(renderedInvoices()).toEqual(["INV-b1"]);
  }, 60_000);

  it("a save after switching sends only the new period's data", async () => {
    // Arrange
    mockFetch([{ id: CLIENT_ID, name: "Client LLC", emirate: "dubai" }]);
    await mountAt(PAGE);
    expect(renderedInvoices()).toEqual(["INV-r1", "INV-r2"]);

    // Act
    await typeInvoice("INV-WP1-OLD");
    await typeInto(counterpartyInput(), "Old Period Supplier");
    await leaveToWp2();
    expect(renderedInvoices()).toEqual(["INV-b1"]);

    await typeInvoice("INV-WP2-NEW");
    await clickEntry("Add");

    // Assert
    expect(spy.posts).toHaveLength(1);
    expect(spy.bulk).toHaveLength(0);
    expect(spy.scans).toHaveLength(0);
    expect(spy.posts[0].wpId).toBe("wp-2");
    expect(spy.posts[0].body.invoiceNumber).toBe("INV-WP2-NEW");
    expect(spy.posts[0].body.counterpartyName).toBeNull();
    expect(JSON.stringify(spy.posts[0].body)).not.toContain("INV-WP1-OLD");
    expect(JSON.stringify(spy.posts[0].body)).not.toContain("Old Period Supplier");
  }, 60_000);

  it("a late save for the old period leaves the new period's draft alone", async () => {
    // Arrange
    const postGate = createGate();
    mockFetch([{ id: CLIENT_ID, name: "Client LLC", emirate: "dubai" }], {
      postGate: postGate.promise,
    });
    await mountAt(PAGE);
    expect(renderedInvoices()).toEqual(["INV-r1", "INV-r2"]);

    // Act
    await typeInvoice("INV-WP1-SLOW");
    await clickEntry("Add", 5);
    expect(spy.posts).toHaveLength(1);
    expect(spy.posts[0].wpId).toBe("wp-1");

    await leaveToWp2();
    expect(renderedInvoices()).toEqual(["INV-b1"]);
    expect(invoiceInput().value).toBe("");

    await typeInvoice("INV-WP2-DRAFT");
    await act(async () => postGate.release());
    await settle();

    // Assert
    expect(invoiceInput().value).toBe("INV-WP2-DRAFT");
    expect(renderedInvoices()).toEqual(["INV-b1"]);
  }, 60_000);

  it("a background refresh of the same period keeps the draft", async () => {
    // Arrange
    mockFetch([{ id: CLIENT_ID, name: "Client LLC", emirate: "dubai" }]);
    await mountAt(PAGE);
    expect(renderedInvoices()).toEqual(["INV-r1", "INV-r2"]);

    // Act
    await typeInvoice("INV-KEEP-REFRESH");
    await pickPeriodStartDay(15);
    expect(periodStartTrigger()?.textContent?.trim()).toMatch(/^15 /);

    const clientsBefore = spy.clients;
    const listsBefore = spy.lists.length;
    const detailBefore = spy.detail.length;

    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ["/api/firm/clients"] });
      await queryClient.refetchQueries({ queryKey: ["/api/firm/vat-workpapers", CLIENT_ID] });
      await queryClient.refetchQueries({ queryKey: ["/api/firm/vat-workpapers/detail", "wp-1"] });
    });
    await settle();

    // Assert
    expect(spy.clients).toBeGreaterThan(clientsBefore);
    expect(spy.lists.length).toBeGreaterThan(listsBefore);
    expect(spy.detail.length).toBeGreaterThan(detailBefore);
    expect(invoiceInput().value).toBe("INV-KEEP-REFRESH");
    expect(periodStartTrigger()?.textContent?.trim()).toMatch(/^15 /);
  }, 60_000);

  it("picking the same period again keeps the draft", async () => {
    // Arrange
    mockFetch([{ id: CLIENT_ID, name: "Client LLC", emirate: "dubai" }]);
    await mountAt(PAGE);
    expect(renderedInvoices()).toEqual(["INV-r1", "INV-r2"]);

    // Act
    await typeInvoice("INV-SAME-PERIOD");
    await pickOption(workpaperTrigger(), WP1);
    await settle();

    // Assert
    expect(q("dialog-leave-without-saving")).toBeNull();
    expect(invoiceInput().value).toBe("INV-SAME-PERIOD");
    expect(renderedInvoices()).toEqual(["INV-r1", "INV-r2"]);
  }, 60_000);
});
