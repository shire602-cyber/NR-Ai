import { beforeEach, describe, expect, it, vi } from "vitest";

const getCompaniesByUserId = vi.fn();
const sendEmail = vi.fn();

vi.mock("../../server/storage", () => ({ storage: { getCompaniesByUserId } }));
vi.mock("../../server/services/email.service", () => ({ sendEmail }));

const { buildLockoutEmail, sendLockoutEmail } = await import("../../server/services/lockout-email");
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
});
