import { useCallback, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useParams, useSearch } from "wouter";
import { AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { LoadErrorState } from "@/components/ui/load-error-state";
import { T } from "@/components/layout/T";
import { classifyLoadError } from "@/lib/loadError";
import { useTranslation } from "@/lib/i18n";
import type { BookkeeperDashboard, ClientWithStats } from "./portfolio/types";
import { VatWorkspaceView } from "./portfolio/VatWorkspace";

const BACK_PATH = "/firm/command-center?tab=plan";

/**
 * /firm/clients/:companyId/vat-workpaper: the firm VAT workpaper (it used to be a dialog on the
 * Service plan tab). It reads what the dialog was handed, from the same endpoints: the client in
 * the firm's client list (a client the user may not see is simply absent, so it shows the same
 * not-found state as the client profile) and the client's bookkeeper row. The open workpaper is
 * `?workpaper=<id>` so a refresh and a shared link land on the same one.
 */
export default function VatWorkpaperPage() {
  const { t } = useTranslation();
  const { companyId } = useParams<{ companyId: string }>();
  const [location, navigate] = useLocation();
  const search = useSearch();
  const workpaperParam = new URLSearchParams(search).get("workpaper");

  const {
    data: clients,
    isLoading,
    error: clientsError,
    refetch: refetchClients,
  } = useQuery<ClientWithStats[]>({ queryKey: ["/api/firm/clients"] });
  const { data: bookkeeperDashboard } = useQuery<BookkeeperDashboard>({
    queryKey: ["/api/firm/bookkeeper-dashboard"],
  });
  const client = useMemo(() => clients?.find((c) => c.id === companyId), [clients, companyId]);
  const ops = useMemo(
    () => bookkeeperDashboard?.clients.find((c) => c.companyId === companyId),
    [bookkeeperDashboard, companyId]
  );

  const basePath = location.split("?")[0];
  const pickWorkpaper = useCallback(
    (id: string | null) =>
      navigate(id ? `${basePath}?workpaper=${encodeURIComponent(id)}` : basePath, {
        replace: true,
      }),
    [navigate, basePath]
  );

  const back = (
    <Button variant="ghost" onClick={() => navigate(BACK_PATH)}>
      <T k="pages.backToServicePlan" />
    </Button>
  );

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64 text-muted-foreground">
        <T k="pages.loadingClientProfile" />
      </div>
    );
  }

  if (!clients) {
    const kind = classifyLoadError(clientsError);
    if (kind === "server" || kind === "offline") {
      return (
        <div className="space-y-3">
          <LoadErrorState error={clientsError} onRetry={() => void refetchClients()} />
          <div className="flex justify-center">{back}</div>
        </div>
      );
    }
  }

  if (!client) {
    return (
      <div
        className="flex flex-col items-center justify-center h-64 text-center"
        data-testid="vat-workpaper-not-found"
      >
        <AlertCircle className="w-10 h-10 text-muted-foreground mb-3" aria-hidden />
        <h1 className="font-medium">{t["clientProfile.notFound"]}</h1>
        <p className="text-sm text-muted-foreground mt-1 max-w-md">
          {t["clientProfile.linkOutdated"]}
        </p>
        {back}
      </div>
    );
  }

  return (
    <VatWorkspaceView
      client={client}
      ops={ops}
      pickedWorkpaperId={workpaperParam}
      onPickWorkpaper={pickWorkpaper}
      onBack={() => navigate(BACK_PATH)}
    />
  );
}
