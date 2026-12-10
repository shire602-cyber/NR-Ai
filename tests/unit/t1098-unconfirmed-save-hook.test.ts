// @vitest-environment jsdom
// T-1098: useUnconfirmedSave and UnconfirmedSaveNotice, rendered. The warning belongs to one
// record (its key), survives the form closing and reopening, never shows for another record,
// needs a tick before it unlocks, and the notice takes focus when it appears.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { UnconfirmedSaveNotice } from "../../client/src/components/UnconfirmedSaveNotice";
import { useUnconfirmedSave } from "../../client/src/hooks/use-unconfirmed-save";
import { clearUnconfirmedSave, isUnconfirmedSave } from "../../client/src/lib/submit-guard";

type Api = ReturnType<typeof useUnconfirmedSave>;

describe("useUnconfirmedSave", () => {
  let container: HTMLDivElement;
  let root: Root;
  let api: Api;

  function Probe({ k }: { k: string }) {
    api = useUnconfirmedSave(k);
    return api.unconfirmed
      ? createElement(UnconfirmedSaveNotice, {
          noun: "payments",
          confirmed: api.confirmed,
          onConfirmedChange: api.setConfirmed,
        })
      : null;
  }
  const render = (k: string) => act(async () => root.render(createElement(Probe, { k })));

  beforeAll(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await loadLocale("en");
    useI18n.getState().setLocale("en");
  });
  beforeEach(() => {
    HTMLElement.prototype.scrollIntoView = vi.fn();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    clearUnconfirmedSave("rec-a");
    clearUnconfirmedSave("rec-b");
  });

  it("locks after no answer, unlocks only on a tick, and clears on success", async () => {
    await render("rec-a");
    expect(api.canSubmit).toBe(true);
    await act(async () => api.markNoAnswer());
    expect(api.unconfirmed).toBe(true);
    expect(api.canSubmit).toBe(false);
    const tick = container.querySelector<HTMLInputElement>(
      "[data-testid=checkbox-unconfirmed-save]"
    )!;
    await act(async () => tick.click());
    expect(api.canSubmit).toBe(true);
    await act(async () => api.settled());
    expect(api.unconfirmed).toBe(false);
    expect(isUnconfirmedSave("rec-a")).toBe(false);
    expect(container.querySelector("[data-testid=unconfirmed-save-notice]")).toBeNull();
  });

  it("remembers the record across close and reopen, and shows nothing for another record", async () => {
    await render("rec-a");
    await act(async () => api.markNoAnswer());
    await render(""); // form closed
    expect(api.unconfirmed).toBe(false);
    await render("rec-a"); // reopened for the same record
    expect(api.unconfirmed).toBe(true);
    expect(api.canSubmit).toBe(false);
    await render("rec-b"); // opened for a different record
    expect(api.unconfirmed).toBe(false);
    expect(api.canSubmit).toBe(true);
    expect(container.querySelector("[data-testid=unconfirmed-save-notice]")).toBeNull();
  });

  it("brings the notice into view and focuses it when it appears", async () => {
    await render("rec-a");
    await act(async () => api.markNoAnswer());
    const alert = container.querySelector<HTMLElement>("[role=alert]")!;
    expect(document.activeElement).toBe(alert);
    expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalled();
  });
});
