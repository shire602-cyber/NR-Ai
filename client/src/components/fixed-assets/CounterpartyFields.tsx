import { SupplierPicker } from "@/components/bills/SupplierPicker";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useTranslation } from "@/lib/i18n";
import {
  counterpartyTrnError,
  pickSupplier,
  typeSupplierName,
  type SupplierState,
} from "@/lib/fixed-asset-counterparty";

/**
 * T-2013: optional supplier of a paid fixed asset. Pick a vendor (name and TRN fill in, TRN
 * read-only) or type a name and TRN; typing a different name unlinks the vendor.
 */
export function SupplierSection({
  companyId,
  value,
  onChange,
  idPrefix = "fa-supplier",
}: {
  companyId: string | undefined;
  value: SupplierState;
  onChange: (next: SupplierState) => void;
  idPrefix?: string;
}) {
  const { t } = useTranslation();
  const errorKey = value.trnFromVendor ? null : counterpartyTrnError(value.trn);
  return (
    <fieldset className="space-y-3 rounded-md border p-3" data-testid={`${idPrefix}-section`}>
      <legend className="px-1 text-sm font-medium">{t["forms.asset.supplier.title"]}</legend>
      <p className="text-xs text-muted-foreground">{t["forms.asset.supplier.help"]}</p>
      <div className="space-y-2">
        <Label htmlFor={`${idPrefix}-name`}>{t["forms.asset.supplier.name"]}</Label>
        <SupplierPicker
          id={`${idPrefix}-name`}
          testId={`${idPrefix}-name`}
          companyId={companyId}
          vendorId={value.vendorId}
          vendorName={value.name}
          onPick={(v) => onChange(pickSupplier(v))}
          onFreeText={(name) => onChange(typeSupplierName(value, name))}
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor={`${idPrefix}-trn`}>{t["forms.asset.supplier.trn"]}</Label>
        <Input
          id={`${idPrefix}-trn`}
          ltr
          inputMode="numeric"
          placeholder="100XXXXXXXXX003"
          data-testid={`${idPrefix}-trn`}
          value={value.trn}
          readOnly={value.trnFromVendor}
          aria-invalid={errorKey ? true : undefined}
          onChange={(e) => onChange({ ...value, trn: e.target.value })}
        />
        {value.trnFromVendor && (
          <p className="text-xs text-muted-foreground">{t["forms.asset.supplier.trnLinked"]}</p>
        )}
        {errorKey && (
          <p className="text-xs text-destructive" role="alert">
            {t[errorKey]}
          </p>
        )}
      </div>
    </fieldset>
  );
}

/** T-2013: optional buyer TRN of a cash disposal; renders nothing for a credit sale. */
export function BuyerTrnField({
  onCredit,
  value,
  onChange,
}: {
  onCredit: boolean;
  value: string;
  onChange: (next: string) => void;
}) {
  const { t } = useTranslation();
  if (onCredit) return null;
  const errorKey = counterpartyTrnError(value);
  return (
    <div className="space-y-2">
      <Label htmlFor="fa-buyer-trn">{t["forms.asset.buyerTrn"]}</Label>
      <Input
        id="fa-buyer-trn"
        ltr
        inputMode="numeric"
        placeholder="100XXXXXXXXX003"
        data-testid="input-dispose-buyer-trn"
        value={value}
        aria-invalid={errorKey ? true : undefined}
        onChange={(e) => onChange(e.target.value)}
      />
      <p className="text-xs text-muted-foreground">{t["forms.asset.buyerTrnHelp"]}</p>
      {errorKey && (
        <p className="text-xs text-destructive" role="alert">
          {t[errorKey]}
        </p>
      )}
    </div>
  );
}
