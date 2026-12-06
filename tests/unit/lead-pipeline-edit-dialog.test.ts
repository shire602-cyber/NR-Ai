// @vitest-environment jsdom
// T-579: the edit dialog must show the opened lead, not the first-render (null) state.
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import {
  apiCalls,
  buttonByText,
  click,
  flushUntil,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import LeadPipeline from "../../client/src/pages/firm/LeadPipeline";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());

const lead = (id: string, over: Record<string, unknown>) => ({
  id,
  userId: `u-${id}`,
  companyId: null,
  stage: "prospect",
  source: "manual",
  notes: null,
  score: 50,
  convertedAt: null,
  createdAt: "2026-11-01T00:00:00Z",
  updatedAt: "2026-11-01T00:00:00Z",
  userEmail: `${id}@example.test`,
  userName: id,
  companyName: null,
  ...over,
});
const A = lead("lead-a", { stage: "converted", notes: "Signed in November", score: 80 });
const B = lead("lead-b", { stage: "contacted", notes: "Call back Monday", score: 30 });

const emptyStages = { prospect: [], contacted: [], interested: [], converted: [], lost: [] };
const pipeline = {
  leads: [A, B],
  byStage: { ...emptyStages, converted: [A], contacted: [B] },
  stageCounts: { prospect: 0, contacted: 1, interested: 0, converted: 1, lost: 0 },
  conversionRate: 50,
  avgDaysToConvert: null,
  totalLeads: 2,
};

const editButtonFor = (email: string) => {
  const card = [...document.querySelectorAll("p")].find((p) => p.textContent === email)!;
  return card.closest("div.group")!.querySelector("button")!;
};
const notesField = () => document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea');

describe("LeadPipeline edit dialog (T-579)", () => {
  afterEach(async () => {
    await unmountPage();
    resetHarness();
  });

  it("shows the opened lead's notes and saves its score", async () => {
    await loadLocale("en");
    useI18n.getState().setLocale("en");
    setFixtures({ "/api/firm/pipeline": pipeline });
    await renderPage(LeadPipeline);
    await flushUntil(
      () => !!document.body.textContent?.includes("a@") || !!document.querySelector("p.font-medium")
    );

    await click(editButtonFor("lead-a@example.test"));
    await flushUntil(() => !!notesField());
    expect(notesField()!.value).toBe("Signed in November");
    await click(buttonByText(/^save$/i));
    expect(apiCalls("PUT").at(-1)).toMatchObject({
      url: "/api/firm/pipeline/leads/lead-a",
      body: { stage: "converted", notes: "Signed in November", score: 80 },
    });
    await flushUntil(() => !notesField());

    await click(editButtonFor("lead-b@example.test"));
    await flushUntil(() => !!notesField());
    expect(notesField()!.value).toBe("Call back Monday");
    await click(buttonByText(/^save$/i));
    expect(apiCalls("PUT").at(-1)).toMatchObject({
      url: "/api/firm/pipeline/leads/lead-b",
      body: { stage: "contacted", notes: "Call back Monday", score: 30 },
    });
  }, 60_000);
});
