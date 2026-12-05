// @vitest-environment jsdom
// T-516: a double tap on Save must not send two create requests.
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { loadLocale } from "../../client/src/lib/i18n";
import {
  byTestId,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  type,
  unmountPage,
} from "./helpers/form-harness";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());

afterEach(async () => {
  await unmountPage();
  vi.unstubAllGlobals();
  resetHarness();
});

async function fillAndSubmit(pending: boolean, taps: number) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  await loadLocale("en");
  const { ContactForm } = await import("../../client/src/components/contacts/ContactForm");
  const onSubmit = vi.fn();
  await renderPage(ContactForm, { onSubmit, onCancel: () => {}, pending });
  await type(byTestId("input-contact-name"), "Acme Trading");
  await type(byTestId("input-contact-email"), "acme@example.com");
  const form = byTestId("button-save-contact")!.closest("form")!;
  for (let i = 0; i < taps; i++) {
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
  }
  return { onSubmit, button: byTestId("button-save-contact") as HTMLButtonElement };
}

it("ignores submits and disables Save while pending", async () => {
  const { onSubmit, button } = await fillAndSubmit(true, 2);
  expect(onSubmit).toHaveBeenCalledTimes(0);
  expect(button.disabled).toBe(true);
  expect(button.textContent).toMatch(/Saving/);
}, 60_000);

it("submits once per submit when not pending", async () => {
  const { onSubmit, button } = await fillAndSubmit(false, 1);
  expect(button.disabled).toBe(false);
  expect(onSubmit).toHaveBeenCalledTimes(1);
}, 60_000);
