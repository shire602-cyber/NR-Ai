// Reports > delivery: subscriptions table, folded run history and settings dialog.
// Split out of DeliveryPanel.tsx (R20-09); state comes from useReportsPage via context.
import { Fragment, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  Save,
  Send,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { T } from "@/components/layout/T";
import { Textarea } from "@/components/ui/textarea";
import { DeliveryRunFiles } from "../../DeliveryRunFiles";
import {
  type ReportDeliverySettingsDraft,
  deliveryRunStatusVariant,
  formatDeliveryRunTimestamp,
  normalizeDeliverySetting,
} from "../../shared";
import { useReportsPageContext } from "../../context";
import { formatMessage, translateNow, useTranslation } from "@/lib/i18n";
import { useCatalogText } from "@/lib/reportCatalogText";
import { localizeDeliverySubscriptionTitle } from "@/lib/notification-display";

function DeliverySettingsEditorDialogContent({
  subscription,
  title,
  draft,
  isSaving,
  canSave,
  onFieldChange,
  onCancel,
  onSave,
}: {
  subscription: { id: string };
  title: string;
  draft: ReportDeliverySettingsDraft;
  isSaving: boolean;
  canSave: boolean;
  onFieldChange: (field: keyof ReportDeliverySettingsDraft, value: string) => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T k="reportCenter.editSettings" />
        </DialogTitle>
        <DialogDescription>{title}</DialogDescription>
      </DialogHeader>
      <div
        className="grid gap-3 sm:grid-cols-2"
        data-testid={`report-delivery-settings-editor-${subscription.id}`}
      >
        <div className="space-y-1.5">
          <Label htmlFor={`report-delivery-cadence-${subscription.id}`} className="text-xs">
            <T k="reportCenter.cadence" />
          </Label>
          <Input
            id={`report-delivery-cadence-${subscription.id}`}
            data-testid={`report-delivery-cadence-${subscription.id}`}
            maxLength={500}
            value={draft.cadence}
            onChange={(event) => onFieldChange("cadence", event.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`report-delivery-channel-${subscription.id}`} className="text-xs">
            <T k="reportCenter.channel" />
          </Label>
          <Input
            id={`report-delivery-channel-${subscription.id}`}
            data-testid={`report-delivery-channel-${subscription.id}`}
            maxLength={500}
            value={draft.channel}
            onChange={(event) => onFieldChange("channel", event.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`report-delivery-format-${subscription.id}`} className="text-xs">
            <T k="reportCenter.format" />
          </Label>
          <Input
            id={`report-delivery-format-${subscription.id}`}
            data-testid={`report-delivery-format-${subscription.id}`}
            maxLength={500}
            value={draft.format}
            onChange={(event) => onFieldChange("format", event.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`report-delivery-recipients-${subscription.id}`} className="text-xs">
            <T k="reportCenter.recipients" />
          </Label>
          <Input
            id={`report-delivery-recipients-${subscription.id}`}
            data-testid={`report-delivery-recipients-${subscription.id}`}
            maxLength={500}
            value={draft.recipients}
            onChange={(event) => onFieldChange("recipients", event.target.value)}
          />
        </div>
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor={`report-delivery-guardrail-${subscription.id}`} className="text-xs">
            <T k="reportCenter.guardrail" />
          </Label>
          <Textarea
            id={`report-delivery-guardrail-${subscription.id}`}
            data-testid={`report-delivery-guardrail-${subscription.id}`}
            maxLength={500}
            rows={3}
            value={draft.deliveryGuardrail}
            onChange={(event) => onFieldChange("deliveryGuardrail", event.target.value)}
          />
        </div>
      </div>
      <DialogFooter>
        <Button type="button" size="sm" variant="outline" disabled={isSaving} onClick={onCancel}>
          <X className="h-4 w-4" />
          <T k="pages.cancel" />
        </Button>
        <Button type="button" size="sm" disabled={!canSave || isSaving} onClick={onSave}>
          <Save className="h-4 w-4" />
          <T k="reportCenter.saveDeliverySettings" />
        </Button>
      </DialogFooter>
    </>
  );
}

export function DeliverySubscriptionsSection() {
  const { t } = useTranslation();
  const ct = useCatalogText();
  const [expandedRunHistoryIds, setExpandedRunHistoryIds] = useState<Record<string, boolean>>({});
  const toggleRunHistory = (subscriptionId: string) => {
    setExpandedRunHistoryIds((current) => ({
      ...current,
      [subscriptionId]: !current[subscriptionId],
    }));
  };
  const subscriptionTitle = (title: string) =>
    ct.cx(localizeDeliverySubscriptionTitle(title, t as Record<string, string>));
  const runStatusLabel = (status: string) =>
    t[`reportCenter.run${status.charAt(0).toUpperCase()}${status.slice(1)}`] ?? status;
  const subscriptionStatusLabel = (status: string) =>
    t[`reportCenter.subStatus${status.charAt(0).toUpperCase()}${status.slice(1)}`] ?? status;
  const {
    automationLoading,
    editingReportDeliverySubscriptionId,
    isReportDeliveryHandoffAcknowledged,
    personaScopeDescription,
    queueReportDeliverySubscription,
    queueReportDeliverySubscriptionWithHandoffGuard,
    reportDeliveryHandoffPreviewByPersona,
    reportDeliverySettingsDraft,
    reportWorkspacePanelClass,
    retryReportDeliveryRun,
    saveReportDeliverySubscriptionSettings,
    selectedCompanyId,
    setEditingReportDeliverySubscriptionId,
    startEditingReportDeliverySubscription,
    updateReportDeliverySettingsDraft,
    visibleReportDeliverySubscriptions,
  } = useReportsPageContext();

  const editingSubscription =
    visibleReportDeliverySubscriptions.find(
      (item) => item.id === editingReportDeliverySubscriptionId
    ) ?? null;
  const isSavingEditingSubscription = Boolean(
    editingSubscription &&
    saveReportDeliverySubscriptionSettings.isPending &&
    saveReportDeliverySubscriptionSettings.variables?.subscriptionId === editingSubscription.id
  );

  return (
    <>
      <section
        className={reportWorkspacePanelClass("delivery", "space-y-4")}
        aria-labelledby="report-delivery-subscriptions-title"
      >
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h2 id="report-delivery-subscriptions-title" className="text-xl font-semibold">
              <T k="reportCenter.deliverySubscriptions" />
            </h2>
            <p className="text-sm text-muted-foreground">
              {formatMessage(t["reportCenter.dsIntro"], { scope: personaScopeDescription })}
            </p>
          </div>
          <Badge
            variant={
              visibleReportDeliverySubscriptions.some(
                (subscription) => subscription.status !== translateNow("reportCenter.readyToSend")
              )
                ? "warning"
                : "success"
            }
            dot
          >
            {formatMessage(t["reportCenter.nSubscriptions"], {
              n: visibleReportDeliverySubscriptions.length,
            })}
          </Badge>
        </div>

        {automationLoading ? (
          <Skeleton className="h-56 w-full" />
        ) : (
          <Card>
            <CardContent className="p-0">
              <Table
                aria-label={t["reportCenter.deliverySubscriptions"]}
                data-testid="report-delivery-subscriptions-table"
              >
                <TableHeader>
                  <TableRow>
                    <TableHead>
                      <T k="reportCenter.deliveryColName" />
                    </TableHead>
                    <TableHead>
                      <T k="reportCenter.deliveryColFrequency" />
                    </TableHead>
                    <TableHead>
                      <T k="reportCenter.recipients" />
                    </TableHead>
                    <TableHead>
                      <T k="reportCenter.deliveryColLastSent" />
                    </TableHead>
                    <TableHead>
                      <T k="reportCenter.status" />
                    </TableHead>
                    <TableHead className="text-end">
                      <T k="reportCenter.actions" />
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visibleReportDeliverySubscriptions.length === 0 ? (
                    <TableRow>
                      <TableCell
                        colSpan={6}
                        className="py-8 text-center text-sm text-muted-foreground"
                      >
                        <T k="reportCenter.deliveryNoSubscriptions" />
                      </TableCell>
                    </TableRow>
                  ) : (
                    visibleReportDeliverySubscriptions.map((subscription) => {
                      const subscriptionHandoffRows =
                        reportDeliveryHandoffPreviewByPersona[subscription.persona] ??
                        subscription.preview.handoffRows ??
                        [];
                      const subscriptionRequiresHandoffAcknowledgement =
                        subscriptionHandoffRows.some((row) => row.status === "review") &&
                        !isReportDeliveryHandoffAcknowledged(subscription.id);
                      const run = subscription.latestDeliveryRun;
                      const isRunHistoryExpanded = Boolean(expandedRunHistoryIds[subscription.id]);
                      const hasAdditionalRuns = subscription.deliveryRuns.length > 1;

                      return (
                        <Fragment key={subscription.id}>
                          <TableRow
                            id={`report-delivery-subscription-${subscription.id}`}
                            data-testid={`report-delivery-subscription-${subscription.id}`}
                          >
                            <TableCell className="align-top">
                              <div className="font-medium text-foreground">
                                {subscriptionTitle(subscription.title)}
                              </div>
                              <div className="mt-0.5 text-xs text-muted-foreground">
                                {subscription.audience}
                              </div>
                            </TableCell>
                            <TableCell className="w-56 align-top">
                              <div className="font-medium text-foreground">
                                {subscription.cadence}
                              </div>
                              {subscription.enabled && subscription.nextRunLabel ? (
                                <div className="mt-0.5 text-xs text-muted-foreground">
                                  {ct.cx(subscription.nextRunLabel)}
                                </div>
                              ) : null}
                            </TableCell>
                            <TableCell className="max-w-[260px] align-top">
                              <div className="text-foreground">{subscription.recipients}</div>
                            </TableCell>
                            <TableCell
                              className="align-top"
                              data-testid={`report-delivery-run-history-${subscription.id}`}
                            >
                              {run ? (
                                <div className="space-y-1 text-xs">
                                  <div className="whitespace-nowrap font-medium text-foreground">
                                    {formatDeliveryRunTimestamp(run.sentAt ?? run.createdAt)}
                                  </div>
                                  {run.status === "failed" || run.status === "blocked" ? (
                                    <div className="text-destructive">
                                      {run.errorMessage ??
                                        ct.cx(
                                          "Retry after fixing delivery settings or guardrails."
                                        )}
                                    </div>
                                  ) : null}
                                  <DeliveryRunFiles
                                    companyId={selectedCompanyId}
                                    runId={run.id}
                                    artifactCount={run.artifactCount}
                                  />
                                  {hasAdditionalRuns ? (
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="ghost"
                                      className="h-6 px-1.5 text-xs text-muted-foreground"
                                      aria-expanded={isRunHistoryExpanded}
                                      onClick={() => toggleRunHistory(subscription.id)}
                                      data-testid={`report-delivery-runs-toggle-${subscription.id}`}
                                    >
                                      {isRunHistoryExpanded ? (
                                        <ChevronUp className="h-3.5 w-3.5" />
                                      ) : (
                                        <ChevronDown className="h-3.5 w-3.5" />
                                      )}
                                      {formatMessage(t["reportCenter.deliveryRunHistoryToggle"], {
                                        count: subscription.deliveryRuns.length,
                                      })}
                                    </Button>
                                  ) : null}
                                </div>
                              ) : (
                                <span className="text-xs text-muted-foreground">
                                  <T k="reportCenter.noRunsYet" />
                                </span>
                              )}
                            </TableCell>
                            <TableCell className="align-top">
                              <div className="flex flex-col items-start gap-1.5">
                                <Badge variant={subscription.statusVariant} dot>
                                  {subscriptionStatusLabel(subscription.status)}
                                </Badge>
                                {run ? (
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <Badge variant={deliveryRunStatusVariant(run.status)} dot>
                                      {runStatusLabel(run.status)}
                                    </Badge>
                                    {run.status === "failed" || run.status === "blocked" ? (
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="ghost"
                                        className="h-6 px-1.5 text-xs"
                                        disabled={
                                          !selectedCompanyId || retryReportDeliveryRun.isPending
                                        }
                                        onClick={() => retryReportDeliveryRun.mutate(run.id)}
                                        data-testid={`report-delivery-retry-${run.id}`}
                                      >
                                        <RotateCcw className="h-3 w-3" />
                                        <T k="reportCenter.retryDelivery" />
                                      </Button>
                                    ) : null}
                                  </div>
                                ) : null}
                                {subscriptionRequiresHandoffAcknowledgement ? (
                                  <Badge
                                    variant="warning"
                                    className="max-w-full whitespace-normal rounded-xl"
                                    data-testid={`report-delivery-handoff-acknowledgement-${subscription.id}`}
                                  >
                                    <T k="reportCenter.acknowledgeHandoffGapsBeforeQueueing" />
                                  </Badge>
                                ) : null}
                              </div>
                            </TableCell>
                            <TableCell className="align-top text-end" data-nowrap>
                              <div className="flex flex-col items-end gap-1.5">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  disabled={
                                    !selectedCompanyId ||
                                    saveReportDeliverySubscriptionSettings.isPending
                                  }
                                  onClick={() =>
                                    startEditingReportDeliverySubscription(subscription)
                                  }
                                  data-testid={`report-delivery-edit-${subscription.id}`}
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                  <T k="reportCenter.deliveryActionEdit" />
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  disabled={
                                    !selectedCompanyId ||
                                    !subscription.enabled ||
                                    queueReportDeliverySubscription.isPending
                                  }
                                  onClick={() =>
                                    queueReportDeliverySubscriptionWithHandoffGuard(subscription.id)
                                  }
                                  data-testid={`report-delivery-send-now-${subscription.id}`}
                                >
                                  <Send className="h-3.5 w-3.5" />
                                  {subscriptionRequiresHandoffAcknowledgement
                                    ? t["components.launchAcknowledgeHandoff"]
                                    : t["reportCenter.deliveryActionSendNow"]}
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  disabled={
                                    !selectedCompanyId ||
                                    saveReportDeliverySubscriptionSettings.isPending
                                  }
                                  onClick={() =>
                                    saveReportDeliverySubscriptionSettings.mutate({
                                      subscriptionId: subscription.id,
                                      enabled: !subscription.enabled,
                                    })
                                  }
                                  data-testid={`report-delivery-toggle-${subscription.id}`}
                                >
                                  {subscription.enabled ? (
                                    <>
                                      <Pause className="h-3.5 w-3.5" />
                                      <T k="reportCenter.deliveryActionPause" />
                                    </>
                                  ) : (
                                    <>
                                      <Play className="h-3.5 w-3.5" />
                                      <T k="reportCenter.deliveryActionResume" />
                                    </>
                                  )}
                                </Button>
                              </div>
                            </TableCell>
                          </TableRow>
                          {isRunHistoryExpanded && hasAdditionalRuns ? (
                            <TableRow className="bg-muted/20 hover:bg-muted/20">
                              <TableCell colSpan={6} className="py-3">
                                <div className="space-y-2 text-xs">
                                  <div className="font-medium text-muted-foreground">
                                    <T k="reportCenter.recentDeliveryRuns" />
                                  </div>
                                  <div className="grid gap-2">
                                    {subscription.deliveryRuns.slice(0, 5).map((historyRun) => (
                                      <div
                                        key={historyRun.id}
                                        className="flex flex-col gap-2 rounded-md border bg-background/80 p-2 sm:flex-row sm:items-start sm:justify-between"
                                      >
                                        <div className="min-w-0 space-y-1">
                                          <div className="flex flex-wrap items-center gap-1.5">
                                            <Badge
                                              variant={deliveryRunStatusVariant(historyRun.status)}
                                              dot
                                            >
                                              {runStatusLabel(historyRun.status)}
                                            </Badge>
                                            <span className="font-medium text-foreground">
                                              {formatDeliveryRunTimestamp(
                                                historyRun.sentAt ?? historyRun.createdAt
                                              )}
                                            </span>
                                          </div>
                                          <div className="text-muted-foreground">
                                            {formatMessage(t["reportCenter.dsRunLine"], {
                                              when: formatDeliveryRunTimestamp(
                                                historyRun.scheduledFor
                                              ),
                                              ready: historyRun.readyReportCount,
                                              total: historyRun.reportCount,
                                              channel: historyRun.channel,
                                            })}
                                          </div>
                                          {historyRun.status === "failed" ||
                                          historyRun.status === "blocked" ? (
                                            <div className="text-destructive">
                                              {historyRun.errorMessage ??
                                                ct.cx(
                                                  "Retry after fixing delivery settings or guardrails."
                                                )}
                                            </div>
                                          ) : null}
                                          <DeliveryRunFiles
                                            companyId={selectedCompanyId}
                                            runId={historyRun.id}
                                            artifactCount={historyRun.artifactCount}
                                          />
                                          {historyRun.retriedFromRunId ? (
                                            <div className="text-muted-foreground">
                                              <T k="reportCenter.requeuedFromAFailedDeliveryRun" />
                                            </div>
                                          ) : null}
                                        </div>
                                        {historyRun.status === "failed" ||
                                        historyRun.status === "blocked" ? (
                                          <Button
                                            type="button"
                                            size="sm"
                                            variant="outline"
                                            disabled={
                                              !selectedCompanyId || retryReportDeliveryRun.isPending
                                            }
                                            onClick={() =>
                                              retryReportDeliveryRun.mutate(historyRun.id)
                                            }
                                          >
                                            <RotateCcw className="h-3.5 w-3.5" />
                                            <T k="reportCenter.retryDelivery" />
                                          </Button>
                                        ) : null}
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              </TableCell>
                            </TableRow>
                          ) : null}
                        </Fragment>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        )}
      </section>

      <Dialog
        open={Boolean(editingSubscription)}
        onOpenChange={(open) => {
          if (!open && !isSavingEditingSubscription) {
            setEditingReportDeliverySubscriptionId(null);
          }
        }}
      >
        <DialogContent size="md">
          {editingSubscription ? (
            <DeliverySettingsEditorDialogContent
              subscription={editingSubscription}
              title={subscriptionTitle(editingSubscription.title)}
              draft={reportDeliverySettingsDraft}
              isSaving={isSavingEditingSubscription}
              canSave={Boolean(selectedCompanyId)}
              onFieldChange={updateReportDeliverySettingsDraft}
              onCancel={() => setEditingReportDeliverySubscriptionId(null)}
              onSave={() =>
                saveReportDeliverySubscriptionSettings.mutate({
                  subscriptionId: editingSubscription.id,
                  enabled: editingSubscription.enabled,
                  cadence: normalizeDeliverySetting(reportDeliverySettingsDraft.cadence),
                  channel: normalizeDeliverySetting(reportDeliverySettingsDraft.channel),
                  format: normalizeDeliverySetting(reportDeliverySettingsDraft.format),
                  recipients: normalizeDeliverySetting(reportDeliverySettingsDraft.recipients),
                  deliveryGuardrail: normalizeDeliverySetting(
                    reportDeliverySettingsDraft.deliveryGuardrail
                  ),
                })
              }
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
