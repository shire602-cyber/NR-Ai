import { formatMessage } from "@/lib/i18n";

/**
 * Toast copy for a queued report-delivery pack. Uses keyed, interpolated messages
 * (shell.cmdPackQueued / shell.cmdPackQueuedFor, same as the command palette) so Arabic
 * does not receive an English template. `cx` resolves the subscription title through the
 * report catalog overlay.
 */
export function buildPackQueuedToast(
  t: Record<string, string>,
  cx: (english: string) => string,
  result: { subscription?: { title?: string; nextRunLabel?: string } } | null | undefined
): { title: string; description: string } {
  const title = cx(result?.subscription?.title ?? "Report delivery");
  const nextRunLabel = result?.subscription?.nextRunLabel;
  return {
    title: formatMessage(t["shell.cmdPackQueued"], {}),
    description: nextRunLabel
      ? formatMessage(t["shell.cmdPackQueuedFor"], { title, when: nextRunLabel })
      : formatMessage(t["dashboard.modelPackQueuedFromDashboard"], { title }),
  };
}
