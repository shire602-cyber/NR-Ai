// @vitest-environment jsdom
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

async function mountContactForm(pending: boolean) {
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
  const form = byTestId("button-save-contact")!.closest("form")!;
  return { onSubmit, form };
}

it("calls onSubmit only once across three synchronous submits", async () => {
  const { onSubmit, form } = await mountContactForm(false);
  await type(byTestId("input-contact-name"), "Acme Trading");
  await type(byTestId("input-contact-email"), "acme@example.com");

  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await flush();

  expect(onSubmit).toHaveBeenCalledTimes(1);
}, 60_000);

it("allows a second submit after settle releases the gate", async () => {
  const { onSubmit, form } = await mountContactForm(false);
  await type(byTestId("input-contact-name"), "Acme Trading");
  await type(byTestId("input-contact-email"), "acme@example.com");

  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await flush();
  expect(onSubmit).toHaveBeenCalledTimes(1);

  const settle = onSubmit.mock.calls[0]?.[1] as (() => void) | undefined;
  expect(typeof settle).toBe("function");
  settle!();

  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await flush();

  expect(onSubmit).toHaveBeenCalledTimes(2);
}, 60_000);

it("does not hold the gate when validation rejects an empty required name", async () => {
  const { onSubmit, form } = await mountContactForm(false);
  await type(byTestId("input-contact-email"), "acme@example.com");

  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await flush();
  expect(onSubmit).toHaveBeenCalledTimes(0);

  await type(byTestId("input-contact-name"), "Acme Trading");
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await flush();
  expect(onSubmit).toHaveBeenCalledTimes(1);
}, 60_000);

it("blocks submit while pending is true", async () => {
  const { onSubmit, form } = await mountContactForm(true);
  await type(byTestId("input-contact-name"), "Acme Trading");
  await type(byTestId("input-contact-email"), "acme@example.com");

  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await flush();

  expect(onSubmit).toHaveBeenCalledTimes(0);
}, 60_000);
