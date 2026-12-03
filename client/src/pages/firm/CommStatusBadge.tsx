import { Badge } from "@/components/ui/badge";
import { useTranslation } from "@/lib/i18n";
import { commStatusKey, commStatusVariant } from "./commsStatus";

/** Status badge for a firm communication; every status has an en and ar catalog label. */
export function CommStatusBadge({ status }: { status: string }) {
  const { t } = useTranslation();
  return <Badge variant={commStatusVariant(status)}>{t[commStatusKey(status)]}</Badge>;
}
