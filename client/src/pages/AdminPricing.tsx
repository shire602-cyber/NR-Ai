import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageHeader } from "@/components/ui/page-header";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { formatDateTime } from "@/lib/format-date";
import { formatMoneyText } from "@/lib/format-money";
import { applyCatalogPrices } from "@/lib/priceBook";
import { formatMessage, translateNow, useTranslation } from "@/lib/i18n";
import { apiRequest } from "@/lib/queryClient";

type Cycle = "monthly" | "yearly";

interface PriceRow {
  planId: string;
  cycle: Cycle;
  amountFils: number;
  amountAed: number;
  stripePriceId: string | null;
  stripeVerified: boolean;
  source: "database" | "default";
  effectiveFrom: string | null;
  checkout: boolean;
  nextChange: { effectiveFrom: string; amountFils: number } | null;
}

interface Overview {
  stripeConfigured: boolean;
  prices: PriceRow[];
  warnings: { planId: string; cycle: Cycle; code: "NO_STRIPE_PRICE_ID" | "STRIPE_NOT_VERIFIED" }[];
}

interface HistoryRow {
  id: string;
  amountFils: number;
  previousAmountFils: number | null;
  stripePriceId: string | null;
  stripeVerified: boolean;
  effectiveFrom: string;
  createdAt: string;
  createdByEmail: string | null;
  reason: string;
}

const planName = (t: Record<string, string>, planId: string) => t[`marketing.prPlan_${planId}`];
const cycleName = (t: Record<string, string>, cycle: Cycle) =>
  t[cycle === "yearly" ? "marketing.prCycleYearly" : "marketing.prCycleMonthly"];
const keyOf = (planId: string, cycle: Cycle) => `${planId}:${cycle}`;
const filsText = (fils: number, locale: string) =>
  formatMoneyText(fils / 100, "AED", locale, { fractionDigits: 2 });

/** Local date-time input value ("YYYY-MM-DDTHH:mm") for an hour from now. */
function defaultSchedule(): string {
  const d = new Date(Date.now() + 60 * 60 * 1000);
  d.setMinutes(0, 0, 0);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:00`;
}

function EditDialog({ row, onClose }: { row: PriceRow | null; onClose: (saved: boolean) => void }) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [amount, setAmount] = useState(() => (row ? String(row.amountAed) : ""));
  const [stripeId, setStripeId] = useState(row?.stripePriceId ?? "");
  const [when, setWhen] = useState<"now" | "later">("now");
  const [scheduled, setScheduled] = useState(defaultSchedule);
  const [reason, setReason] = useState("");

  const save = useMutation({
    mutationFn: () =>
      apiRequest("POST", "/api/admin/pricing", {
        planId: row!.planId,
        billingCycle: row!.cycle,
        amountAed: amount.trim(),
        ...(row!.planId !== "managed" ? { stripePriceId: stripeId.trim() } : {}),
        ...(when === "later" ? { effectiveFrom: new Date(scheduled).toISOString() } : {}),
        reason: reason.trim(),
      }),
    onSuccess: (res: { stripeVerification: string }) => {
      toast({
        title: translateNow("adminConsole.pricingSaved"),
        description: translateNow(
          res.stripeVerification === "verified"
            ? "adminConsole.pricingStripeVerified"
            : "adminConsole.pricingStripeNotVerified"
        ),
      });
      onClose(true);
    },
    onError: (e: Error) =>
      toast({
        title: translateNow("toasts.error"),
        description: e.message,
        variant: "destructive",
      }),
  });

  if (!row) return null;
  const isManaged = row.planId === "managed";
  const ready =
    amount.trim() !== "" &&
    reason.trim() !== "" &&
    (isManaged || stripeId.trim() !== "") &&
    (when === "now" || scheduled !== "");

  return (
    <Dialog open onOpenChange={(open) => !open && onClose(false)}>
      <DialogContent size="md" data-testid="admin-pricing-edit">
        <DialogHeader>
          <DialogTitle>
            {formatMessage(t["adminConsole.pricingEditTitle"], {
              plan: planName(t, row.planId),
              cycle: cycleName(t, row.cycle),
            })}
          </DialogTitle>
          <DialogDescription>{t["adminConsole.pricingEditHelp"]}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="pricing-amount">{t["adminConsole.pricingAmount"]}</Label>
            <Input
              id="pricing-amount"
              inputMode="decimal"
              dir="ltr"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              data-testid="admin-pricing-amount"
            />
            <p className="text-caption text-muted-foreground">
              {t["adminConsole.pricingAmountHelp"]}
            </p>
          </div>
          {isManaged ? (
            <p className="text-small text-muted-foreground">
              {t["adminConsole.pricingManagedNote"]}
            </p>
          ) : (
            <div className="space-y-1.5">
              <Label htmlFor="pricing-stripe">{t["adminConsole.pricingStripeId"]}</Label>
              <Input
                id="pricing-stripe"
                dir="ltr"
                placeholder="price_..."
                value={stripeId}
                onChange={(e) => setStripeId(e.target.value)}
                data-testid="admin-pricing-stripe"
              />
              <p className="text-caption text-muted-foreground">
                {t["adminConsole.pricingStripeHelp"]}
              </p>
            </div>
          )}
          <fieldset className="space-y-2">
            <legend className="text-small font-medium">{t["adminConsole.pricingEffective"]}</legend>
            <label className="flex items-center gap-2 text-small">
              <input
                type="radio"
                name="pricing-when"
                checked={when === "now"}
                onChange={() => setWhen("now")}
                data-testid="admin-pricing-now"
              />
              {t["adminConsole.pricingEffectiveNow"]}
            </label>
            <label className="flex items-center gap-2 text-small">
              <input
                type="radio"
                name="pricing-when"
                checked={when === "later"}
                onChange={() => setWhen("later")}
                data-testid="admin-pricing-later"
              />
              {t["adminConsole.pricingEffectiveLater"]}
            </label>
            {when === "later" ? (
              <Input
                type="datetime-local"
                dir="ltr"
                value={scheduled}
                onChange={(e) => setScheduled(e.target.value)}
                data-testid="admin-pricing-date"
              />
            ) : null}
          </fieldset>
          <div className="space-y-1.5">
            <Label htmlFor="pricing-reason">{t["adminConsole.pricingReason"]}</Label>
            <Textarea
              id="pricing-reason"
              rows={3}
              maxLength={1000}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              data-testid="admin-pricing-reason"
            />
          </div>
          <p className="text-caption text-muted-foreground">
            {t["adminConsole.pricingExistingNote"]}
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onClose(false)}>
            {t["common.cancel"]}
          </Button>
          <Button
            disabled={!ready || save.isPending}
            onClick={() => save.mutate()}
            data-testid="admin-pricing-save"
          >
            {t["adminConsole.pricingSave"]}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function History({ planId, cycle }: { planId: string; cycle: Cycle }) {
  const { t, locale } = useTranslation();
  const { data, isLoading } = useQuery<HistoryRow[]>({
    queryKey: ["/api/admin/pricing/history", planId, cycle],
    queryFn: () =>
      apiRequest("GET", `/api/admin/pricing/history?planId=${planId}&billingCycle=${cycle}`),
    retry: false,
  });
  return (
    <Card data-testid="admin-pricing-history">
      <CardHeader>
        <CardTitle className="text-base">
          {formatMessage(t["adminConsole.pricingHistoryTitle"], {
            plan: planName(t, planId),
            cycle: cycleName(t, cycle),
          })}
        </CardTitle>
      </CardHeader>
      <CardContent>
        {isLoading ? null : !data || data.length === 0 ? (
          <EmptyState size="sm" title={t["adminConsole.pricingHistoryEmpty"]} />
        ) : (
          <ul className="divide-y">
            {data.map((h) => (
              <li key={h.id} className="space-y-1 py-3 text-small" data-testid="admin-price-event">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="font-medium tabular-nums">
                    {h.previousAmountFils === null
                      ? filsText(h.amountFils, locale)
                      : formatMessage(t["adminConsole.pricingChange"], {
                          from: filsText(h.previousAmountFils, locale),
                          to: filsText(h.amountFils, locale),
                        })}
                  </span>
                  <span className="text-muted-foreground">
                    {formatMessage(t["adminConsole.pricingChangedBy"], {
                      who: h.createdByEmail ?? "",
                      when: formatDateTime(h.createdAt, locale),
                    })}
                  </span>
                </div>
                <p className="text-muted-foreground">
                  {formatMessage(t["adminConsole.pricingEffectiveOn"], {
                    date: formatDateTime(h.effectiveFrom, locale),
                  })}
                  {h.stripePriceId ? (
                    <>
                      {" · "}
                      <bdi dir="ltr">{h.stripePriceId}</bdi>
                    </>
                  ) : null}
                </p>
                <p>{h.reason}</p>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * NR platform admin: plan prices (A1). Prices live in plan_prices (append-only, audited) and apply
 * everywhere at once: the pricing pages, the subscription page and checkout. A change needs the
 * Stripe price id created in Stripe for that plan and cycle.
 */
export default function AdminPricing() {
  const { t, locale } = useTranslation();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<PriceRow | null>(null);
  const [history, setHistory] = useState<{ planId: string; cycle: Cycle } | null>(null);
  const { data, isError } = useQuery<Overview>({
    queryKey: ["/api/admin/pricing"],
    queryFn: () => apiRequest("GET", "/api/admin/pricing"),
    retry: false,
  });
  const rows = data?.prices ?? [];
  const warningFor = (r: PriceRow) =>
    data?.warnings.find((w) => w.planId === r.planId && w.cycle === r.cycle)?.code;

  const closeEdit = (saved: boolean) => {
    const was = editing;
    setEditing(null);
    if (!saved) return;
    void queryClient.invalidateQueries({ queryKey: ["/api/admin/pricing"] });
    void queryClient.invalidateQueries({ queryKey: ["/api/admin/pricing/history"] });
    // The public catalog feeds every price shown in this browser: refresh it too.
    void apiRequest("GET", "/api/billing/plans").then(applyCatalogPrices, () => undefined);
    if (was) setHistory({ planId: was.planId, cycle: was.cycle });
  };

  return (
    <div className="space-y-6" data-testid="admin-pricing">
      <PageHeader
        title={t["adminConsole.pricingTitle"]}
        description={t["adminConsole.pricingSub"]}
      />

      {data && data.warnings.length > 0 ? (
        <Card className="border-warning" data-testid="admin-pricing-warnings">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <AlertTriangle className="size-4" aria-hidden="true" />
              {t["adminConsole.pricingWarningsTitle"]}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="list-disc space-y-1 ps-5 text-small">
              {data.warnings.map((w) => (
                <li key={keyOf(w.planId, w.cycle)}>
                  {formatMessage(
                    t[
                      w.code === "NO_STRIPE_PRICE_ID"
                        ? "adminConsole.pricingWarnMissing"
                        : "adminConsole.pricingWarnUnverified"
                    ],
                    { plan: planName(t, w.planId), cycle: cycleName(t, w.cycle) }
                  )}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardContent className="pt-6">
          {isError ? (
            <EmptyState size="sm" title={t["adminConsole.pricingLoadFailed"]} />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm" data-testid="admin-pricing-table">
                <thead>
                  <tr className="border-b text-muted-foreground">
                    <th className="py-2 pe-3 text-start font-medium">
                      {t["adminConsole.pricingColPlan"]}
                    </th>
                    <th className="py-2 pe-3 text-start font-medium">
                      {t["adminConsole.pricingColCycle"]}
                    </th>
                    <th className="py-2 pe-3 text-start font-medium">
                      {t["adminConsole.pricingColPrice"]}
                    </th>
                    <th className="py-2 pe-3 text-start font-medium">
                      {t["adminConsole.pricingColStripe"]}
                    </th>
                    <th className="py-2 pe-3 text-start font-medium">
                      {t["adminConsole.pricingColStatus"]}
                    </th>
                    <th className="py-2" />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => {
                    const warn = warningFor(r);
                    return (
                      <tr
                        key={keyOf(r.planId, r.cycle)}
                        className="border-b last:border-0"
                        data-testid={`admin-price-${r.planId}-${r.cycle}`}
                      >
                        <td className="py-2 pe-3 font-medium">
                          {planName(t, r.planId)}
                          {r.planId === "managed" ? (
                            <span className="ms-2 text-caption text-muted-foreground">
                              {t["adminConsole.pricingDisplayOnly"]}
                            </span>
                          ) : null}
                        </td>
                        <td className="py-2 pe-3">{cycleName(t, r.cycle)}</td>
                        <td className="py-2 pe-3 whitespace-nowrap tabular-nums">
                          {filsText(r.amountFils, locale)}
                          {r.nextChange ? (
                            <div className="text-caption text-muted-foreground">
                              {formatMessage(t["adminConsole.pricingScheduled"], {
                                price: filsText(r.nextChange.amountFils, locale),
                                date: formatDateTime(r.nextChange.effectiveFrom, locale),
                              })}
                            </div>
                          ) : null}
                        </td>
                        <td className="py-2 pe-3">
                          {r.stripePriceId ? <bdi dir="ltr">{r.stripePriceId}</bdi> : "–"}
                        </td>
                        <td className="py-2 pe-3 whitespace-nowrap">
                          {r.planId === "managed" ? (
                            <Badge variant="secondary">{t["adminConsole.pricingNoCheckout"]}</Badge>
                          ) : warn === "NO_STRIPE_PRICE_ID" ? (
                            <Badge dot variant="danger">
                              {t["adminConsole.pricingStatusMissing"]}
                            </Badge>
                          ) : warn === "STRIPE_NOT_VERIFIED" ? (
                            <Badge dot variant="warning">
                              {t["adminConsole.pricingStatusUnverified"]}
                            </Badge>
                          ) : (
                            <Badge dot variant="success">
                              {t["adminConsole.pricingStatusVerified"]}
                            </Badge>
                          )}
                        </td>
                        <td className="py-2 text-end whitespace-nowrap">
                          <Button
                            size="sm"
                            variant="outline"
                            className="min-h-9"
                            onClick={() => setEditing(r)}
                            data-testid={`admin-price-edit-${r.planId}-${r.cycle}`}
                          >
                            {t["adminConsole.pricingEdit"]}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="ms-2 min-h-9"
                            onClick={() => setHistory({ planId: r.planId, cycle: r.cycle })}
                            data-testid={`admin-price-history-${r.planId}-${r.cycle}`}
                          >
                            {t["adminConsole.pricingHistory"]}
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                  <tr className="border-b last:border-0" data-testid="admin-price-practice">
                    <td className="py-2 pe-3 font-medium">{planName(t, "practice")}</td>
                    <td className="py-2 pe-3">–</td>
                    <td className="py-2 pe-3">{t["adminConsole.pricingCustomQuote"]}</td>
                    <td className="py-2 pe-3">–</td>
                    <td className="py-2 pe-3">
                      <Badge variant="secondary">{t["adminConsole.pricingNoCheckout"]}</Badge>
                    </td>
                    <td className="py-2" />
                  </tr>
                </tbody>
              </table>
            </div>
          )}
          <p className="mt-4 text-caption text-muted-foreground">
            {data?.stripeConfigured
              ? t["adminConsole.pricingStripeOn"]
              : t["adminConsole.pricingStripeOff"]}
          </p>
          <p className="mt-1 text-caption text-muted-foreground">
            {t["adminConsole.pricingExistingNote"]}
          </p>
        </CardContent>
      </Card>

      {history ? <History planId={history.planId} cycle={history.cycle} /> : null}
      {editing ? (
        <EditDialog key={keyOf(editing.planId, editing.cycle)} row={editing} onClose={closeEdit} />
      ) : null}
    </div>
  );
}
