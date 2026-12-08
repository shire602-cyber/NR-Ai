import { Button } from "@/components/ui/button";
import { formatMessage, useTranslation } from "@/lib/i18n";
import type { LimitedList } from "./limitedList";

/**
 * "Showing N of M" with an expand/collapse control. Renders nothing when the whole list is
 * already visible, so a short list is unchanged.
 */
export function ListLimitFooter({
  list,
  onToggle,
  testId,
}: {
  list: LimitedList<unknown>;
  onToggle: () => void;
  testId: string;
}) {
  const { t } = useTranslation();
  if (!list.truncated) return null;
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-3 text-sm text-muted-foreground"
      data-testid={testId}
    >
      <span data-testid={`${testId}-count`}>
        {formatMessage(t["evidenceCenter.list.showing"], {
          shown: String(list.shown),
          total: String(list.total),
        })}
      </span>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={onToggle}
        aria-expanded={list.expanded}
        data-testid={`${testId}-toggle`}
      >
        {list.expanded
          ? t["evidenceCenter.list.showFewer"]
          : formatMessage(t["evidenceCenter.list.showAll"], { total: String(list.total) })}
      </Button>
    </div>
  );
}
