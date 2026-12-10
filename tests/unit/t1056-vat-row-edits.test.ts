// @vitest-environment jsdom
// T-1056: VAT workpaper row emirate reset on client refetch & unsaved-changes confirmation.
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { Route, Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../client/src/components/ui/tooltip";
import { loadFirmNamespaces, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Body = Record<string, unknown>;
type MockClient = { id: string; name: string; emirate?: string | null };
type MockOpts = {
  lists?: Record<string, string[]>;
  owners?: Record<string, string>;
  rows?: Body[];
  /** Holds every PATCH until the returned function is called. */
  patchGate?: Promise<void>;
  /** Holds every OCR draft POST until released. */
  ocrGate?: Promise<void>;
};

const CLIENT_ID = "client-1";
const PAGE = `/firm/clients/${CLIENT_ID}/vat-workpaper`;
const WP1 = "Jan 1 - Mar 31 · draft";
const WP2 = "Apr 1 - Jun 30 · draft";
const PERIODS: Record<string, [string, string]> = {
  "wp-1": ["2026-01-01", "2026-03-31"],
  "wp-2": ["2026-04-01", "2026-06-30"],
  "wp-c2": ["2026-07-01", "2026-09-30"],
};

let container: HTMLDivElement;
let root: Root;
const spy = {
  detail: [] as string[],
  posts: [] as Body[],
  patches: [] as Body[],
  bulk: [] as Body[],
};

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
  const lists = options.lists ?? { [CLIENT_ID]: ["wp-1", "wp-2"] };
  const ctx = { membership: { firm: { name: "Firm" }, role: "firm_owner", permissions: [] } };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const { pathname: path } = url;
      const method = (init?.method ?? "GET").toUpperCase();
      const parsed = typeof init?.body === "string" ? (JSON.parse(init.body) as Body) : undefined;
      const wpId =
        method === "GET" ? path.match(/^\/api\/firm\/vat-workpapers\/([^/]+)$/)?.[1] : undefined;
      if (wpId) spy.detail.push(wpId);
      if (path === "/api/csrf-token") return json({ csrfToken: "test-csrf" });
      if (path === "/api/firm/clients")
        return json(clients.map((c) => ({ assignedStaff: [], ...c })));
      if (path === "/api/firm/bookkeeper-dashboard") return json({ clients: [] });
      if (path === "/api/firm/context") return json(ctx);
      if (method === "POST" && /^\/api\/firm\/vat-workpapers\/[^/]+\/rows$/.test(path)) {
        if (parsed) spy.posts.push(parsed);
        return json(row("r-new", "manual", parsed));
      }
      if (method === "POST" && /\/scan$/.test(path)) {
        if (parsed) spy.scans.push(parsed);
        await options.ocrGate;
        return json({});
      }
      if (method === "POST" && /\/rows\/bulk$/.test(path)) {
        if (parsed) spy.bulk.push(parsed);
        return json({ created: 1 });
      }
      if (method === "PATCH" && /^\/api\/firm\/vat-workpapers\/[^/]+\/rows\/[^/]+$/.test(path)) {
        if (parsed) spy.patches.push(parsed);
        await options.patchGate;
        return json(row("r1", "manual", parsed));
      }
      if (method === "POST" && path === "/api/firm/vat-workpapers") return json(summary("wp-1"));
      if (path === "/api/firm/vat-workpapers") {
        const cid = url.searchParams.get("companyId") ?? "";
        return json({ workpapers: (lists[cid] ?? []).map((id) => summary(id, cid)) });
      }
      if (wpId) {
        const owner = options.owners?.[wpId] ?? CLIENT_ID;
        const rows = options.rows ?? [row("r1", "ocr"), row("r2", "manual")];
        return json({ workpaper: summary(wpId, owner), rows, accessLevel: "full" });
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
    root.render(h(QueryClientProvider, { client: queryClient }, h(TooltipProvider, null, tree)))
  );
  await settle(35);
  return loc;
}
const mountDefault = (emirate = "dubai") => {
  mockFetch([{ id: CLIENT_ID, name: "Client LLC", emirate }]);
  return mountAt(PAGE);
};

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
  Object.assign(spy, { detail: [], posts: [], patches: [], bulk: [], scans: [] });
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
const workpaperTrigger = () =>
  Array.from(document.body.querySelectorAll("label"))
    .find((el) => el.textContent?.trim() === "Workpaper")
    ?.parentElement?.querySelector('[role="combobox"]') ?? null;

async function clickBtn(scope: ParentNode | null | undefined, label: string, ticks = 15) {
  const btn = Array.from(scope?.querySelectorAll("button") ?? []).find(
    (b) => b.textContent?.trim() === label
  );
  expect(btn).toBeDefined();
  await act(async () => (btn as HTMLButtonElement).click());
  await settle(ticks);
}
const clickEntry = (label: "Add" | "Save" | "Clear") => clickBtn(entryFormRow(), label);
const clickEditRow = (inv: string) => {
  const rows = Array.from(entryFormRow()?.closest("tbody")?.querySelectorAll("tr") ?? []);
  return clickBtn(
    rows.find((el) => el.textContent?.includes(inv)),
    "Edit",
    5
  );
};
async function typeInvoice(value: string) {
  await act(async () => {
    const input = invoiceInput();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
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
async function refetchRenamedClient(clients: MockClient[]) {
  clients[0] = { ...clients[0], name: "Client LLC Renamed" };
  await act(async () => {
    await queryClient.invalidateQueries({ queryKey: ["/api/firm/clients"] });
  });
  await settle();
  expect(document.body.querySelector("h1")?.textContent).toBe("Client LLC Renamed");
}

describe("T-1056 VAT workpaper row edits", () => {
  it("keeps the edited row emirate when the clients list refetches before Save", async () => {
    const clients: MockClient[] = [{ id: CLIENT_ID, name: "Client LLC", emirate: "dubai" }];
    const rows = [row("r1", "manual", { emirate: "abu_dhabi" }), row("r2", "manual")];
    mockFetch(clients, { rows });
    await mountAt(PAGE);
    await clickEditRow("INV-r1");
    await refetchRenamedClient(clients);
    await clickEntry("Save");
    expect(spy.patches).toHaveLength(1);
    expect(spy.patches[0].emirate).toBe("abu_dhabi");
  }, 60_000);

  it("keeps a chosen emirate on a new row when the clients list refetches before Add", async () => {
    const clients: MockClient[] = [{ id: CLIENT_ID, name: "Client LLC", emirate: "dubai" }];
    mockFetch(clients);
    await mountAt(PAGE);
    await pickOption(entryFormRow()!.querySelectorAll('[role="combobox"]')[1], "Sharjah");
    await refetchRenamedClient(clients);
    await clickEntry("Add");
    expect(spy.posts).toHaveLength(1);
    expect(spy.posts[0].emirate).toBe("sharjah");
  }, 60_000);

  it("uses the client emirate on Add for an untouched new row", async () => {
    await mountDefault("ajman");
    await clickEntry("Add");
    expect(spy.posts).toHaveLength(1);
    expect(spy.posts[0].emirate).toBe("ajman");
  }, 60_000);

  it("uses the new client emirate on Add after navigating to another client", async () => {
    mockFetch(
      [
        { id: CLIENT_ID, name: "Client One", emirate: "dubai" },
        { id: "client-2", name: "Client Two", emirate: "fujairah" },
      ],
      { lists: { [CLIENT_ID]: ["wp-1"], "client-2": ["wp-c2"] }, owners: { "wp-c2": "client-2" } }
    );
    const loc = await mountAt(PAGE);
    await act(async () => loc.navigate("/firm/clients/client-2/vat-workpaper"));
    await settle(25);
    expect(document.body.querySelector("h1")?.textContent).toBe("Client Two");
    await clickEntry("Add");
    expect(spy.posts).toHaveLength(1);
    expect(spy.posts[0].emirate).toBe("fujairah");
  }, 60_000);

  it("asks before switching workpaper when typed text exists, and Stay keeps both", async () => {
    await mountDefault();
    await typeInvoice("INV-999");
    await pickOption(workpaperTrigger(), WP2);
    await clickDialog("button-stay-on-editor");
    expect(invoiceInput().value).toBe("INV-999");
    expect(workpaperTrigger()?.textContent?.trim()).toBe(WP1);
    expect(spy.detail).not.toContain("wp-2");
  }, 60_000);

  it("asks before Edit on another row when typed text exists, and Stay keeps form", async () => {
    await mountDefault();
    await typeInvoice("INV-999");
    await clickEditRow("INV-r2");
    await clickDialog("button-stay-on-editor");
    expect(invoiceInput().value).toBe("INV-999");
    expect(entryFormRow()?.textContent).toContain("new row");
  }, 60_000);

  it("asks before Clear when typed text exists, and Stay keeps the typed text", async () => {
    await mountDefault();
    await typeInvoice("INV-999");
    await clickEntry("Clear");
    await clickDialog("button-stay-on-editor");
    expect(invoiceInput().value).toBe("INV-999");
  }, 60_000);

  it("switches to the chosen workpaper when Leave is clicked after typing", async () => {
    await mountDefault();
    await typeInvoice("INV-999");
    await pickOption(workpaperTrigger(), WP2);
    await clickDialog("button-leave-without-saving");
    expect(spy.detail).toContain("wp-2");
  }, 60_000);

  it("does not show a dialog on workpaper switch or Edit when nothing was typed", async () => {
    await mountDefault();
    await pickOption(workpaperTrigger(), WP2);
    await settle();
    expect(q("dialog-leave-without-saving")).toBeNull();
    expect(spy.detail).toContain("wp-2");
    await clickEditRow("INV-r1");
    expect(q("dialog-leave-without-saving")).toBeNull();
    expect(invoiceInput().value).toBe("INV-r1");
  }, 60_000);

  it("does not show a dialog after a successful Add resets the form", async () => {
    await mountDefault();
    await typeInvoice("INV-NEW-1");
    await clickEntry("Add");
    expect(spy.posts).toHaveLength(1);
    expect(invoiceInput().value).toBe("");
    await pickOption(workpaperTrigger(), WP2);
    await settle();
    expect(q("dialog-leave-without-saving")).toBeNull();
    expect(spy.detail).toContain("wp-2");
  }, 60_000);

  async function typeInto(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto.prototype, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  const pasteBox = () => q("textarea-vat-paste-rows") as HTMLTextAreaElement;
  const emirateTrigger = () => entryFormRow()!.querySelectorAll('[role="combobox"]')[1];
  const leaveToWp2 = async () => {
    await pickOption(workpaperTrigger(), WP2);
    await clickDialog("button-leave-without-saving");
  };

  it("clears the form on Leave and asks again for the next leave", async () => {
    await mountDefault();
    await typeInvoice("INV-999");
    await leaveToWp2();
    expect(invoiceInput().value).toBe("");
    await typeInvoice("INV-1000");
    await pickOption(workpaperTrigger(), WP1);
    expect(q("dialog-leave-without-saving")).not.toBeNull();
  }, 60_000);

  it("cannot Add the old text to the new workpaper after Leave", async () => {
    await mountDefault();
    await typeInvoice("INV-999");
    await leaveToWp2();
    await clickEntry("Add");
    expect(spy.posts.every((p) => !p.invoiceNumber)).toBe(true);
  }, 60_000);

  it("drops the row being edited on Leave so Save cannot patch it under the new workpaper", async () => {
    await mountDefault();
    await clickEditRow("INV-r1");
    await typeInvoice("INV-EDIT");
    await leaveToWp2();
    expect(entryFormRow()?.textContent).toContain("new row");
    expect(invoiceInput().value).toBe("");
  }, 60_000);

  it("ignores a save that finishes after the workpaper switch", async () => {
    let release = () => {};
    const patchGate = new Promise<void>((r) => (release = r));
    mockFetch([{ id: CLIENT_ID, name: "Client LLC", emirate: "dubai" }], { patchGate });
    await mountAt(PAGE);
    await clickEditRow("INV-r1");
    await typeInvoice("INV-EDIT");
    await act(
      async () =>
        void (await Array.from(entryFormRow()!.querySelectorAll("button"))
          .find((b) => b.textContent?.trim() === "Save")!
          .click())
    );
    await leaveToWp2();
    await typeInvoice("INV-NEW");
    await act(async () => release());
    await settle();
    expect(invoiceInput().value).toBe("INV-NEW");
    expect(entryFormRow()?.textContent).toContain("new row");
  }, 60_000);

  it("keeps the new-row emirate after Edit then Save and after Clear", async () => {
    mockFetch([{ id: CLIENT_ID, name: "Client LLC", emirate: "dubai" }], {
      rows: [row("r1", "manual", { emirate: "sharjah" })],
    });
    await mountAt(PAGE);
    await pickOption(emirateTrigger(), "Abu Dhabi");
    await clickEditRow("INV-r1");
    expect(emirateTrigger().textContent).toContain("Sharjah");
    await typeInvoice("INV-EDIT");
    await clickEntry("Save");
    expect(spy.patches[0].emirate).toBe("sharjah");
    expect(emirateTrigger().textContent).toContain("Abu Dhabi");
    await clickEditRow("INV-r1");
    await typeInvoice("INV-EDIT2");
    await clickEntry("Clear");
    await clickDialog("button-leave-without-saving");
    expect(emirateTrigger().textContent).toContain("Abu Dhabi");
    await typeInvoice("INV-NEW");
    await clickEntry("Add");
    expect(spy.posts[0].emirate).toBe("abu_dhabi");
  }, 60_000);

  it("defaults pasted rows to the new-row emirate while a row is edited", async () => {
    mockFetch([{ id: CLIENT_ID, name: "Client LLC", emirate: "dubai" }], {
      rows: [row("r1", "manual", { emirate: "sharjah" })],
    });
    await mountAt(PAGE);
    await clickEditRow("INV-r1");
    await typeInto(pasteBox(), "standard_sale\tP-1\t2026-05-18\tCo\t\t\t100\t5\t105\t");
    await clickBtn(document.body, "Add pasted rows");
    expect(spy.bulk).toHaveLength(1);
    expect(JSON.stringify(spy.bulk[0])).toContain("dubai");
    expect(JSON.stringify(spy.bulk[0])).not.toContain("sharjah");
  }, 60_000);

  it("asks before Create/Open when text is typed", async () => {
    await mountDefault();
    await typeInvoice("INV-999");
    await clickBtn(document.body, "Create/Open", 5);
    expect(q("dialog-leave-without-saving")).not.toBeNull();
  }, 60_000);

  it("does not ask on Edit or Clear when only pasted rows exist", async () => {
    await mountDefault();
    await typeInto(pasteBox(), "standard_sale\tP-1\t2026-05-18\tCo\t\t\t100\t5\t105\t");
    await clickEditRow("INV-r1");
    expect(q("dialog-leave-without-saving")).toBeNull();
    await clickEntry("Clear");
    expect(q("dialog-leave-without-saving")).toBeNull();
    expect(pasteBox().value).not.toBe("");
  }, 60_000);

  async function openTab(label: string) {
    const tab = Array.from(document.body.querySelectorAll('[role="tab"]')).find((t) =>
      t.textContent?.includes(label)
    );
    expect(tab).toBeDefined();
    await act(async () => {
      tab!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    await settle(3);
  }
  async function chooseEvidence(name: string) {
    await openTab("OCR drafts");
    const input = q("input-vat-evidence-upload") as HTMLInputElement;
    const file = new File(["receipt"], name, { type: "text/plain" });
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    await act(async () => void input.dispatchEvent(new Event("change", { bubbles: true })));
    await settle(5);
  }
  const clickLogOcr = () => clickBtn(document.body, "Log OCR draft");

  it("drops a chosen receipt when the client changes, so it cannot be uploaded to another client", async () => {
    mockFetch(
      [
        { id: CLIENT_ID, name: "Client One", emirate: "dubai" },
        { id: "client-2", name: "Client Two", emirate: "fujairah" },
      ],
      { lists: { [CLIENT_ID]: ["wp-1"], "client-2": ["wp-c2"] }, owners: { "wp-c2": "client-2" } }
    );
    const loc = await mountAt(PAGE);
    await chooseEvidence("receipt-client-1.txt");
    await act(async () => loc.navigate("/firm/clients/client-2/vat-workpaper"));
    await settle(25);
    await openTab("OCR drafts");
    expect(document.body.textContent).not.toContain("receipt-client-1.txt");
    await clickLogOcr();
    expect(JSON.stringify(spy.scans)).not.toContain("receipt-client-1.txt");
  }, 60_000);

  it("drops a chosen receipt on a workpaper switch, and a receipt counts as unsaved", async () => {
    await mountDefault();
    await chooseEvidence("receipt.txt");
    await openTab("Entry grid");
    await pickOption(workpaperTrigger(), WP2);
    expect(q("dialog-leave-without-saving")).not.toBeNull();
    await clickDialog("button-leave-without-saving");
    await openTab("OCR drafts");
    expect(document.body.textContent).not.toContain("receipt.txt");
  }, 60_000);

  it("ignores an OCR upload that finishes after the workpaper switch", async () => {
    let release = () => {};
    const ocrGate = new Promise<void>((r) => (release = r));
    mockFetch([{ id: CLIENT_ID, name: "Client LLC", emirate: "dubai" }], { ocrGate });
    await mountAt(PAGE);
    await typeInvoice("INV-OCR");
    await openTab("OCR drafts");
    await clickLogOcr();
    await openTab("Entry grid");
    await leaveToWp2();
    await typeInvoice("INV-NEW");
    await act(async () => release());
    await settle();
    expect(invoiceInput().value).toBe("INV-NEW");
  }, 60_000);

  it("asks again after a Leave that keeps the typed text (Create/Open on the open workpaper)", async () => {
    await mountDefault();
    await typeInvoice("INV-999");
    await clickBtn(document.body, "Create/Open", 5);
    await clickDialog("button-leave-without-saving");
    expect(invoiceInput().value).toBe("INV-999");
    await pickOption(workpaperTrigger(), WP2);
    expect(q("dialog-leave-without-saving")).not.toBeNull();
  }, 60_000);
});
