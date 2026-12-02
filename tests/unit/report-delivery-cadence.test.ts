import { describe, expect, it } from "vitest";
import { reportDeliverySubscriptions } from "../../client/src/lib/reportCatalog";
import arabicReportCatalog from "../../client/src/locales/ar-catalog/reportCatalog.json";
import { getReportDeliveryPlan } from "../../server/services/report-delivery.service";
import { getReportDeliveryScheduleDecision } from "../../server/services/report-delivery-scheduler.service";

it("preserves the Monday delivery when the saved cadence is the Arabic catalog label", () => {
  const subscriptionId = "owner-weekly-executive-delivery";
  const friday = new Date("2026-11-20T12:00:00.000Z");
  const monday = new Date("2026-11-23T08:00:00.000Z");
  const plan = getReportDeliveryPlan(subscriptionId, friday, [
    {
      subscriptionId,
      enabled: true,
      cadenceOverride:
        arabicReportCatalog["reportCatalog.delivery.owner-weekly-executive-delivery.cadence"],
      channelOverride: null,
      formatOverride: null,
      recipientsOverride: null,
      deliveryGuardrailOverride: null,
      updatedAt: friday,
    },
  ])!;

  expect(plan.nextRunAt).toBe(monday.toISOString());
  expect(getReportDeliveryScheduleDecision(plan, null, monday).shouldQueue).toBe(true);
});

const HOUR_MS = 60 * 60 * 1000;
const WINDOW_MS = 35 * 24 * HOUR_MS;

function settingFor(subscriptionId: string, cadenceOverride: string | null, at: Date) {
  return {
    subscriptionId,
    enabled: true,
    cadenceOverride,
    channelOverride: null,
    formatOverride: null,
    recipientsOverride: null,
    deliveryGuardrailOverride: null,
    updatedAt: at,
  };
}

const arabicCadences = arabicReportCatalog as Record<string, string>;
const cadenceCases = [
  ...reportDeliverySubscriptions.flatMap((subscription) => {
    const arabic = arabicCadences[`reportCatalog.delivery.${subscription.id}.cadence`];
    return [
      { id: subscription.id, label: subscription.cadence, override: null as string | null },
      ...(arabic ? [{ id: subscription.id, label: `ar:${arabic}`, override: arabic }] : []),
    ];
  }),
  // A cadence that names no weekday, used by catalog packs, that the scheduler once ignored.
  {
    id: "freelancer-client-chase-delivery",
    label: "Weekly client follow-up",
    override: "Weekly client follow-up",
  },
];

describe("every catalog delivery cadence schedules", () => {
  it.each(cadenceCases)("$id: $label", ({ id, override }) => {
    const start = new Date("2026-11-20T12:00:00.000Z");
    const settings = [settingFor(id, override, start)];
    // Begin where the window is closed, so nextRunAt is a future window start.
    let t0 = start;
    while (
      getReportDeliveryScheduleDecision(getReportDeliveryPlan(id, t0, settings)!, null, t0)
        .shouldQueue
    ) {
      t0 = new Date(t0.getTime() + HOUR_MS);
    }
    const plan = getReportDeliveryPlan(id, t0, settings)!;
    expect(plan.status).toBe("ready");

    let firstDue: Date | null = null;
    for (let t = t0.getTime(); t <= t0.getTime() + WINDOW_MS; t += HOUR_MS) {
      const at = new Date(t);
      if (getReportDeliveryScheduleDecision(plan, null, at).shouldQueue) {
        firstDue = at;
        break;
      }
    }
    expect(firstDue).not.toBeNull();
    expect(plan.nextRunAt).toBe(firstDue!.toISOString());
  });
});
