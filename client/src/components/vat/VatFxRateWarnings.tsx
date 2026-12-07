import { AlertTriangle } from "lucide-react";
import { formatMessage, useTranslation } from "@/lib/i18n";
import type { VatIssueLike } from "./VatInputTrnWarnings";

/**
 * T-634: a VAT 201 is never blocked by a missing official exchange rate, but the accountant must
 * see which rate was used before filing. The engine (server/tax/vat-engine.ts) adds
 * VAT_FX_RATE_STALE (latest official CBUAE rate within 7 days) or VAT_FX_RATE_UNOFFICIAL (the
 * company's own rate) as warnings, one per supply date.
 */
const FX_CODES = ["VAT_FX_RATE_STALE", "VAT_FX_RATE_UNOFFICIAL"];

export function VatFxRateWarnings({ issues }: { issues: VatIssueLike[] | null | undefined }) {
  const { t } = useTranslation();
  const list = (issues ?? []).filter((i) => FX_CODES.includes(i.code));
  if (list.length === 0) return null;
  const unofficial = list.some((i) => i.code === "VAT_FX_RATE_UNOFFICIAL");
  return (
    <div
      className="space-y-1 rounded-md border border-warning/30 bg-warning-subtle p-3 text-small text-warning-subtle-foreground"
      data-testid="vat-fx-rate-warnings"
      role="status"
    >
      <p className="flex items-center gap-1.5 font-medium">
        <AlertTriangle aria-hidden className="h-4 w-4 shrink-0" />
        {formatMessage(t["compliance.vatFxRate.title"], { count: list.length })}
      </p>
      <p>
        {formatMessage(
          unofficial ? t["compliance.vatFxRate.unofficial"] : t["compliance.vatFxRate.stale"],
          { count: list.length }
        )}
      </p>
      <ul className="list-disc space-y-0.5 ps-5">
        {list.map((i) => (
          <li key={`${i.code}:${i.supplyDate}`} dir="auto">
            {formatMessage(t["compliance.vatFxRate.item"], {
              supplyDate: i.supplyDate ?? "—",
              currency: i.baseCurrency ?? "",
              rate: i.rate ?? "—",
              source: i.rateSource ?? "—",
              rateDate: i.rateDate ?? "—",
              ageDays: i.rateAgeDays ?? 0,
            })}
          </li>
        ))}
      </ul>
    </div>
  );
}
