/**
 * WQ5: Settings › Company "E-invoicing identity" card: stored TIN (prefilled from the CT TRN),
 * seller ID type and number, structured address, Arabic legal name and address. Saves through
 * PUT /api/companies/:id/einvoicing/identity (validated on the server).
 */
import { useEffect, useRef, useState } from "react";
import { Save } from "lucide-react";
import { SectionCard } from "@/components/ui/section-card";
import { StatusBadge } from "@/components/ui/status-badge";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@/lib/i18n";
import { useToast } from "@/hooks/use-toast";
import { useCompanyPermission } from "@/hooks/useCompanyPermission";
import { TaxIdentityFields, type IdentityGroup } from "./TaxIdentityFields";
import {
  bodyFromForm,
  formFromIdentity,
  useSaveTaxIdentity,
  useTaxIdentity,
  type TaxIdentityForm,
} from "./tax-identity";
import { identityErrorFor } from "./identity-errors";

const ALL_KEYS: (keyof TaxIdentityForm)[] = [
  "legalName",
  "legalNameAr",
  "einvoiceTin",
  "sellerIdType",
  "sellerIdNumber",
  "sellerIdCountry",
  "tradeLicenceAuthority",
  "addressStreet",
  "addressDistrict",
  "addressCity",
  "addressPoBox",
  "addressAr",
  "emirate",
];

const GROUP_KEYS: Record<IdentityGroup, (keyof TaxIdentityForm)[]> = {
  legalName: ["legalName"],
  arabic: ["legalNameAr", "addressAr"],
  tin: ["einvoiceTin"],
  sellerId: ["sellerIdType", "sellerIdNumber", "sellerIdCountry", "tradeLicenceAuthority"],
  addressStreet: ["addressStreet", "addressDistrict"],
  addressDistrict: ["addressDistrict"],
  addressCity: ["addressCity"],
  emirate: ["emirate"],
  poBox: ["addressPoBox"],
};

/** Form keys the card does not render for the given groups (edited elsewhere on the page). */
function hiddenKeys(groups: IdentityGroup[] | undefined): (keyof TaxIdentityForm)[] {
  if (!groups) return [];
  const visible = new Set(groups.flatMap((g) => GROUP_KEYS[g]));
  return ALL_KEYS.filter((k) => !visible.has(k));
}

export function CompanyTaxIdentityCard({
  companyId,
  groups,
}: {
  companyId: string;
  groups?: IdentityGroup[];
}) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { gate } = useCompanyPermission();
  const identity = useTaxIdentity(companyId);
  const save = useSaveTaxIdentity(companyId);
  const [form, setForm] = useState<TaxIdentityForm>(() => formFromIdentity(undefined));
  const [dirty, setDirty] = useState(false);
  const touched = useRef<Set<keyof TaxIdentityForm>>(new Set());
  const [errors, setErrors] = useState<Partial<Record<keyof TaxIdentityForm, string>>>({});

  useEffect(() => {
    if (identity.data && !dirty) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- hydrates local form state from fetched data
      setForm(formFromIdentity(identity.data));
    }
  }, [identity.data, dirty]);

  useEffect(() => {
    const target = window.location.hash.slice(1);
    if (["company-tax-id-tin", "company-tax-id-seller-id-country"].includes(target)) {
      document.getElementById(target)?.scrollIntoView({ block: "center" });
    }
  }, [form.sellerIdType]);

  const missing = identity.data?.missing ?? [];
  const hidden = hiddenKeys(groups);
  const hiddenMissing = missing.some((m) => (hidden as string[]).includes(m));

  return (
    <SectionCard
      testId="company-tax-identity-card"
      title={t["einvoicing.taxId.cardTitle"]}
      description={t["einvoicing.taxId.cardDescription"]}
      actions={
        identity.data ? (
          <StatusBadge tone={missing.length ? "warning" : "success"} data-testid="tax-id-status">
            {missing.length
              ? t["einvoicing.taxId.statusMissing"]
              : t["einvoicing.taxId.statusReady"]}
          </StatusBadge>
        ) : undefined
      }
    >
      {hiddenMissing && (
        <p className="mb-3 text-sm text-muted-foreground" data-testid="tax-id-hidden-missing">
          {t["einvoicing.taxId.missingInCompanyForm"]}
        </p>
      )}
      <form
        noValidate
        className="space-y-5"
        onSubmit={(e) => {
          e.preventDefault();
          setErrors({});
          // PUT is a partial update: send only the keys the user touched in this card, never a
          // hidden key (legal name, street, city belong to the main company form), so a stale card
          // cannot revert another form's save or copy the identity view's fallbacks into a column.
          const hiddenNow = hiddenKeys(groups);
          // The seller ID is one unit: its type, number, country and authority are prefilled from
          // a fallback (the profile trade licence) and validated and synced together on the
          // server, so touching any of them sends all four from the form.
          const unit = (GROUP_KEYS.sellerId as string[]).some((k) =>
            touched.current.has(k as keyof TaxIdentityForm)
          );
          const keys = ALL_KEYS.filter(
            (k) =>
              (touched.current.has(k) || (unit && (GROUP_KEYS.sellerId as string[]).includes(k))) &&
              !hiddenNow.includes(k)
          );
          if (keys.length === 0) return;
          save.mutate(bodyFromForm(form, keys), {
            onSuccess: () => {
              setDirty(false);
              touched.current.clear();
              toast({ title: t["einvoicing.taxId.saved"] });
            },
            onError: (err) => {
              const mapped = identityErrorFor(err, t);
              if (mapped) setErrors({ [mapped.field]: mapped.message });
              toast({
                variant: "destructive",
                title: t["einvoicing.taxId.saveFailed"],
                description: mapped?.message ?? err.message,
              });
            },
          });
        }}
      >
        <TaxIdentityFields
          idPrefix="company-tax-id"
          form={form}
          view={identity.data}
          groups={groups}
          errors={errors}
          onChange={(patch) => {
            setDirty(true);
            for (const k of Object.keys(patch)) touched.current.add(k as keyof TaxIdentityForm);
            setForm((f) => ({ ...f, ...patch }));
          }}
        />
        <div className="flex justify-end">
          <Button
            type="submit"
            disabled={!dirty || save.isPending}
            data-testid="button-save-tax-identity"
            {...gate("settings.company")}
          >
            <Save className="h-4 w-4" aria-hidden />
            {save.isPending ? t["forms.saving"] : t["einvoicing.taxId.save"]}
          </Button>
        </div>
      </form>
    </SectionCard>
  );
}
