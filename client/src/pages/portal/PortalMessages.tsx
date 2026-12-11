import { usePortalAccountScope } from "@/lib/portal-scope";
import { useTranslation } from "@/lib/i18n";
import { T } from "@/components/layout/T";
import { useQuery } from "@tanstack/react-query";
import { MessageSquare, Loader2 } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { StatusBadge } from "@/components/ui/status-badge";
import { portalQuery } from "@/lib/queryClient";
import { PortalLoadNotice } from "@/components/portal/PortalLoadNotice";
import { usePortalRetry } from "@/hooks/usePortalRetry";
import { formatDate } from "@/lib/format-date";

/** "17 Nov 2026 · 14:05" in the reader's language (Latin digits). */
function formatStamp(value: string, locale: string): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  const time = d.toLocaleTimeString(locale === "ar" ? "ar-AE-u-nu-latn" : "en-AE", {
    hour: "numeric",
    minute: "2-digit",
  });
  return `${formatDate(d, locale)} · ${time}`;
}

/**
 * Client portal messages: existing threads stay readable, oldest first. Writing is closed (T-1119):
 * no staff screen shows these messages, so the page sends the customer to their supplier directly.
 */
export default function PortalMessages() {
  const supplier = usePortalAccountScope();
  const { t, locale } = useTranslation();

  const messagesQuery = portalQuery("/api/client-portal/messages", supplier);
  const query = useQuery<any[]>({ ...messagesQuery });
  const { data: loaded, isPaused, isFetching } = query;
  const messages = loaded ?? [];
  const { error, isLoading, retryPending, retry } = usePortalRetry(messagesQuery.queryKey, query);
  const showNotice = !isLoading && Boolean(error || isPaused || (retryPending && isFetching));

  const thread = [...messages].sort(
    (a, b) => new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime()
  );

  return (
    <div className="mx-auto max-w-[760px] space-y-6">
      <PageHeader
        title={t["portal.doc.messagesTitle"]}
        description={t["portal.doc.messagesHint"]}
      />

      <p
        role="status"
        data-testid="portal-messages-closed"
        className="rounded-md border border-border bg-surface-sunken p-4 text-small text-foreground"
      >
        {t["portal.doc.messagesClosed"]}
      </p>

      <Card>
        <CardContent className="p-0">
          {showNotice ? (
            <PortalLoadNotice
              error={error}
              paused={isPaused}
              retrying={isFetching}
              retryPending={retryPending}
              onRetry={retry}
              compact={loaded !== undefined}
              resource="messages"
            />
          ) : null}
          {isLoading ? (
            <div className="flex h-32 items-center justify-center">
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" aria-hidden />
            </div>
          ) : loaded === undefined ? null : thread.length === 0 ? (
            <EmptyState
              headingLevel="h2"
              icon={MessageSquare}
              title={t["portal.doc.noMessagesTitle"]}
              description={t["portal.doc.noMessagesBody"]}
            />
          ) : (
            <ol className="divide-y divide-border" aria-label={t["portal.doc.messagesTitle"]}>
              {thread.map((msg: any) => (
                <li key={msg.id} className="space-y-1 px-5 py-4">
                  <div className="flex items-baseline justify-between gap-3">
                    <p
                      className="min-w-0 truncate text-small font-semibold text-foreground"
                      dir="auto"
                    >
                      {msg.subject ?? ""}
                    </p>
                    <span className="shrink-0 text-caption text-muted-foreground">
                      {msg.createdAt ? formatStamp(msg.createdAt, locale) : ""}
                    </span>
                  </div>
                  <p className="whitespace-pre-wrap text-small text-foreground" dir="auto">
                    {msg.content}
                  </p>
                  {!msg.isRead && (
                    <StatusBadge tone="accent">
                      <T k="portal.doc.unread" />
                    </StatusBadge>
                  )}
                </li>
              ))}
            </ol>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
