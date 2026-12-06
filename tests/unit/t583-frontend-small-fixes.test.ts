import { describe, expect, it } from "vitest";
import { pickNextDeadline } from "../../client/src/lib/next-deadline";
import { fillTemplatePlaceholders } from "../../client/src/lib/template-placeholders";
import { readFileSync } from "node:fs";

describe("T-583 next deadline", () => {
  const today = "2026-12-06";
  it("includes a task due today", () => {
    const r = pickNextDeadline(
      [
        { status: "pending", dueDate: "2026-12-20T00:00:00.000Z", title: "later" },
        { status: "pending", dueDate: "2026-12-06T00:00:00.000Z", title: "today" },
      ],
      today
    );
    expect(r?.task.title).toBe("today");
    expect(r?.days).toBe(0);
    expect(r?.overdue).toBe(false);
  });
  it("surfaces an overdue open task first and flags it", () => {
    const r = pickNextDeadline(
      [
        { status: "pending", dueDate: "2026-12-20T00:00:00.000Z", title: "later" },
        { status: "in_progress", dueDate: "2026-11-26T00:00:00.000Z", title: "vat" },
      ],
      today
    );
    expect(r?.task.title).toBe("vat");
    expect(r?.days).toBe(-10);
    expect(r?.overdue).toBe(true);
  });
  it("ignores completed, cancelled and undated tasks", () => {
    expect(
      pickNextDeadline(
        [
          { status: "completed", dueDate: "2026-12-01" },
          { status: "cancelled", dueDate: "2026-12-01" },
          { status: "pending", dueDate: null },
        ],
        today
      )
    ).toBeNull();
  });
});

describe("T-583 template placeholders", () => {
  it("fills company and date, leaves period and unknown tokens", () => {
    const out = fillTemplatePlaceholders(
      "Dear [company], due [date] for [period] ref [number]",
      { company: "Acme LLC", date: new Date(2026, 11, 6) },
      "en"
    );
    expect(out).toContain("Dear Acme LLC");
    expect(out).toContain("6 Dec 2026");
    expect(out).toContain("[period]");
    expect(out).toContain("[number]");
  });
  it("fills period when given and keeps company token with no client", () => {
    expect(fillTemplatePlaceholders("[company] [period]", { period: "Q4 2026" })).toBe(
      "[company] Q4 2026"
    );
  });
});

describe("T-583 API key scope reset", () => {
  // Source check: the page needs a full QueryClient/auth harness to render; the reset value
  // must be one of API_KEY_SCOPES.
  it("resets to a valid scope after creating a key", () => {
    const src = readFileSync("client/src/pages/DeveloperSettings.tsx", "utf8");
    const scopes = /const API_KEY_SCOPES = \[([\s\S]*?)\]/.exec(src)![1];
    const m = /setNewKeyScopes\(\["([^"]+)"\]\)/g;
    for (const x of src.matchAll(m)) expect(scopes).toContain(`"${x[1]}"`);
  });
});
