/**
 * T-746: the two operator exits from a needs_link e-invoice. Neither sends anything: linking checks
 * the id the operator types with the provider through a read-only lookup, and releasing only makes
 * the document ordinary again after the operator confirmed the provider does not hold it.
 */
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";
import { apiRequest } from "@/lib/queryClient";
import { useTranslation } from "@/lib/i18n";

export default function NeedsLinkActions({
  invoiceId,
  onDone,
}: {
  invoiceId: string;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const permission = useCompanyPermission();
  const submitAccess = permission.gate("tax.submit");
  const blocked = !permission.known || "disabled" in submitAccess;
  const [providerMessageId, setProviderMessageId] = useState("");
  const [confirming, setConfirming] = useState(false);
  const link = useMutation({
    mutationFn: () =>
      apiRequest("POST", `/api/invoices/${invoiceId}/einvoice/link`, {
        providerMessageId: providerMessageId.trim(),
      }),
    onSettled: onDone,
  });
  const release = useMutation({
    mutationFn: () =>
      apiRequest("POST", `/api/invoices/${invoiceId}/einvoice/release`, { confirmNotHeld: true }),
    onSettled: () => {
      setConfirming(false);
      onDone();
    },
  });
  const failed = link.error ?? release.error;
  const inputId = `einvoice-link-id-${invoiceId}`;

  return (
    <div className="mt-3 space-y-3" data-testid="einvoice-needs-link-actions">
      <form
        className="space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!blocked && providerMessageId.trim()) link.mutate();
        }}
      >
        <label htmlFor={inputId} className="block text-small font-medium text-foreground">
          {t["einvoicing.linkLabel"]}
        </label>
        <p className="text-small text-muted-foreground">{t["einvoicing.linkHelp"]}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id={inputId}
            dir="ltr"
            className="max-w-xs"
            value={providerMessageId}
            maxLength={200}
            onChange={(event) => setProviderMessageId(event.target.value)}
            disabled={blocked || link.isPending}
            data-testid="einvoice-link-input"
          />
          <Button
            type="submit"
            size="sm"
            {...submitAccess}
            disabled={blocked || link.isPending || !providerMessageId.trim()}
            data-testid="einvoice-link-submit"
          >
            {link.isPending && (
              <Loader2 aria-hidden className="h-3.5 w-3.5 motion-safe:animate-spin" />
            )}
            {t["einvoicing.linkAction"]}
          </Button>
        </div>
      </form>

      <div className="space-y-2">
        <p className="text-small text-muted-foreground">{t["einvoicing.releaseHelp"]}</p>
        {confirming ? (
          <div className="space-y-2" data-testid="einvoice-release-confirm">
            <p className="text-small font-medium text-foreground">
              {t["einvoicing.releaseConfirm"]}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="destructive"
                {...submitAccess}
                disabled={blocked || release.isPending}
                onClick={() => release.mutate()}
                data-testid="einvoice-release-confirm-action"
              >
                {release.isPending && (
                  <Loader2 aria-hidden className="h-3.5 w-3.5 motion-safe:animate-spin" />
                )}
                {t["einvoicing.releaseConfirmAction"]}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={release.isPending}
                onClick={() => setConfirming(false)}
              >
                {t["einvoicing.releaseCancel"]}
              </Button>
            </div>
          </div>
        ) : (
          <Button
            size="sm"
            variant="outline"
            {...submitAccess}
            disabled={blocked}
            onClick={() => setConfirming(true)}
            data-testid="einvoice-release"
          >
            {t["einvoicing.releaseAction"]}
          </Button>
        )}
      </div>

      {failed && (
        <p className="text-small text-danger-subtle-foreground" role="alert">
          {failed.message}
        </p>
      )}
    </div>
  );
}
