import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getCompaniesByUserId = vi.fn();
const sendEmail = vi.fn();

vi.mock("../../server/storage", () => ({ storage: { getCompaniesByUserId } }));
vi.mock("../../server/services/email.service", () => ({ sendEmail }));

const { buildLockoutEmail, lockoutEmailLanguage, sendLockoutEmail } =
  await import("../../server/services/lockout-email");
const { notificationCopy } = await import("../../shared/server-copy");

const ARABIC = /[؀-ۿ]/;

describe("T-279 lockout email language and surface", () => {
  beforeEach(() => {
    getCompaniesByUserId.mockReset();
    sendEmail.mockReset();
    sendEmail.mockResolvedValue({ queued: true, sent: false });
  });

  it("sends Arabic subject and body to a user whose company locale is ar", async () => {
    getCompaniesByUserId.mockResolvedValue([{ id: "c1", locale: "ar" }]);
    await sendLockoutEmail({ id: "u1", email: "a@example.test" }, "login", 15);
    const [to, subject, text, options] = sendEmail.mock.calls[0];
    expect(to).toBe("a@example.test");
    expect(subject).toMatch(ARABIC);
    expect(subject).not.toMatch(/Failed/);
    expect(text).toMatch(ARABIC);
    expect(text).not.toMatch(/paused sign-in/i);
    expect(options).toMatchObject({ category: "security", sensitive: true });
  });

  it("sends English only to a user whose company locale is en", async () => {
    getCompaniesByUserId.mockResolvedValue([{ id: "c1", locale: "en" }]);
    await sendLockoutEmail({ id: "u1", email: "a@example.test" }, "login", 15);
    const [, subject, text] = sendEmail.mock.calls[0];
    expect(subject).toBe("Failed sign-in attempts on your account");
    expect(text).toContain("paused sign-in");
    expect(`${subject}${text}`).not.toMatch(ARABIC);
  });

  it("a change-password lockout never says sign-in is paused (email and notification)", () => {
    for (const language of ["en", "ar"] as const) {
      const m = buildLockoutEmail("change-password", 15, language);
      expect(m.text).not.toMatch(/paused sign-in/i);
      expect(m.text).toMatch(language === "en" ? /Signing in is not affected/ : /غير متأثر/);
    }
    const n = notificationCopy(
      "notification.passwordCheckLocked.title",
      "notification.passwordCheckLocked.message",
      { minutes: 15 }
    );
    expect(`${n.title} ${n.message}`).not.toMatch(/sign-in is paused|Sign-in temporarily/i);
    const mfa = buildLockoutEmail("mfa", 15, "en");
    expect(mfa.text).not.toMatch(/paused sign-in/i);
  });

  it("uses en or ar only when every company agrees; otherwise bilingual (mixed, none, throw)", async () => {
    const cases: Array<() => void> = [
      () => getCompaniesByUserId.mockResolvedValue([{ locale: "ar" }, { locale: "en" }]),
      () => getCompaniesByUserId.mockResolvedValue([{ locale: "en" }, { locale: "en" }, {}]),
      () => getCompaniesByUserId.mockResolvedValue([]),
      () => getCompaniesByUserId.mockRejectedValue(new Error("db down")),
    ];
    for (const arrange of cases) {
      getCompaniesByUserId.mockReset();
      arrange();
      expect(await lockoutEmailLanguage("u1")).toBe("bilingual");
    }
    getCompaniesByUserId.mockReset();
    getCompaniesByUserId.mockResolvedValue([{ locale: "ar" }, { locale: "ar" }]);
    expect(await lockoutEmailLanguage("u1")).toBe("ar");
  });

  it("a mixed-locale user gets the bilingual email", async () => {
    getCompaniesByUserId.mockResolvedValue([{ locale: "ar" }, { locale: "en" }]);
    await sendLockoutEmail({ id: "u1", email: "a@example.test" }, "login", 15);
    const [, , text] = sendEmail.mock.calls[0];
    expect(text).toMatch(ARABIC);
    expect(text).toContain("paused sign-in");
  });

  it("the mfa surface says two-factor codes (email and notification)", () => {
    for (const language of ["en", "ar"] as const) {
      const m = buildLockoutEmail("mfa", 15, language);
      expect(m.text).toMatch(language === "en" ? /two-factor code checks/ : /المصادقة الثنائية/);
    }
    const n = notificationCopy(
      "notification.mfaCodesLocked.title",
      "notification.mfaCodesLocked.message",
      { minutes: 15 }
    );
    expect(`${n.title} ${n.message}`).toMatch(/two-factor/i);
    expect(n.message).toContain("15");
    expect(n.message).not.toMatch(/sign-in is paused/i);
  });

  it("en and ar catalogs carry the four new notification keys", () => {
    const load = (lang: string) =>
      JSON.parse(readFileSync(`client/src/locales/${lang}/components.json`, "utf8")) as Record<
        string,
        string
      >;
    const en = load("en");
    const ar = load("ar");
    for (const base of ["passwordCheckLocked", "mfaCodesLocked"]) {
      for (const part of ["title", "message"]) {
        const key = `components.srv.notification.${base}.${part}`;
        expect(en[key], key).toBeTruthy();
        expect(ar[key], key).toMatch(ARABIC);
      }
    }
  });
});
