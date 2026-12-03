// T-406: shown instead of figures when the company's base currency is not AED (the server answers
// 409 CT_FUNCTIONAL_CURRENCY_NOT_AED). Shared by the Corporate tax page and the Reports tab.
import { Alert } from "@/components/ui/alert";
import { useTranslation } from "@/lib/i18n";

export function CtNonAedNotice({ testId = "ct-non-aed-notice" }: { testId?: string }) {
  const { t } = useTranslation();
  return (
    <Alert tone="warning" title={t["corporateTax.nonAedBaseTitle"]} data-testid={testId}>
      {t["corporateTax.nonAedBaseBody"]}
    </Alert>
  );
}
