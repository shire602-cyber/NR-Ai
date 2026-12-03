import { formatMessage, translateNow } from "@/lib/i18n";

/**
 * Report-delivery copy built at runtime (outside React render, e.g. inside a mutation). Keyed,
 * interpolated catalog messages replace English template literals, which `ct.cx` cannot match.
 */
export type DeliveryAction = "update" | "queue" | "retry";

const NEEDS_COMPANY_KEY: Record<DeliveryAction, string> = {
  update: "reportCenter.deliveryNeedsCompanyUpdate",
  queue: "reportCenter.deliveryNeedsCompanyQueue",
  retry: "reportCenter.deliveryNeedsCompanyRetry",
};

/** Message for a delivery mutation attempted before a company is selected. */
export function deliveryNeedsCompanyMessage(action: DeliveryAction): string {
  return translateNow(NEEDS_COMPANY_KEY[action]);
}

/** Subscription title, or the localised generic fallback when the server sent none. */
export function deliveryTitleOrFallback(title: string | null | undefined): string {
  return title || translateNow("shell.cmdReportDeliveryFallback");
}

/** "N synced reports" badge on the dashboard report workspace. */
export function syncedReportsLabel(count: number): string {
  return formatMessage(translateNow("components.launchSyncedReports"), { count });
}

/** Dashboard toast body after a failed delivery run was requeued. */
export function retryRequeuedFromDashboardMessage(title: string): string {
  return formatMessage(translateNow("dashboard.modelRetryRequeuedFromDashboard"), { title });
}

/** Reports toast body asking the user to queue again after acknowledging handoff gaps. */
export function handoffGapsQueueAgainMessage(title: string | null | undefined): string {
  return formatMessage(translateNow("reportCenter.deliveryHandoffGapsQueueAgain"), {
    title: title || translateNow("reportCenter.thisReportDelivery"),
  });
}
