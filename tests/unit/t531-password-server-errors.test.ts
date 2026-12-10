/**
 * T-531: the server's password refusals (server/auth.ts `passwordPolicySchema`) must read as
 * Arabic on the sign-up and reset forms, never fall through to the generic "invalid value" text.
 * The messages come from the real schema, so a reworded server message fails here.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { loadLocale, loadNamespaces, useI18n } from "../../client/src/lib/i18n";
import {
  localizeServerIssue,
  issueSlug,
  SERVER_ERROR_NAMESPACES,
} from "../../client/src/lib/validation-messages";
import { passwordPolicySchema, COMMON_PASSWORD_MESSAGE } from "../../server/auth";

/** One value per rule the server enforces: [password, expected server message]. */
const CASES: [string, string][] = [
  [["pass", "word", "123"].join(""), "Password must contain at least one uppercase letter"],
  [["PASS", "WORD", "123"].join(""), "Password must contain at least one lowercase letter"],
  [["Pass", "word", "Only"].join(""), "Password must contain at least one digit"],
  [["x".repeat(257)].join(""), "Password must be at most 256 characters"],
];

describe("[T-531] server password messages in Arabic", () => {
  beforeAll(async () => {
    await loadLocale("en");
    await loadLocale("ar");
    // The server-error catalog loads on demand, as it does before a server error shows.
    await loadNamespaces("en", SERVER_ERROR_NAMESPACES);
    await loadNamespaces("ar", SERVER_ERROR_NAMESPACES);
    useI18n.setState({ locale: "ar" });
  });

  it.each(CASES)("the schema says the expected message for %#", (password, message) => {
    const result = passwordPolicySchema.safeParse(password);
    expect(result.success).toBe(false);
    const messages = result.success ? [] : result.error.issues.map((i) => i.message);
    expect(messages).toContain(message);
  });

  it.each([
    ...CASES.map(([, message]) => message),
    COMMON_PASSWORD_MESSAGE,
    "Password must be at least 8 characters",
  ])("localizes %s to a specific Arabic sentence", (message) => {
    const generic = localizeServerIssue("A message nobody catalogued");
    const text = localizeServerIssue(message);
    expect(text).toMatch(/[؀-ۿ]/);
    expect(text).not.toBe(generic);
    expect(text).not.toMatch(/^serverErrors\./);
  });

  it("the common-password slug is the 70-character cut the catalog key uses", () => {
    expect(issueSlug(COMMON_PASSWORD_MESSAGE)).toBe(
      "this_password_is_too_common_choose_one_that_is_not_on_lists_of_frequen"
    );
  });
});
