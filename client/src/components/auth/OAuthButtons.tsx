import { useEffect, useState } from "react";
import { FcGoogle } from "react-icons/fc";
import { FaMicrosoft } from "react-icons/fa";
import { Button } from "@/components/ui/button";
import { apiUrl } from "@/lib/api";
import { formatMessage, useTranslation } from "@/lib/i18n";

type OAuthProvider = "google" | "microsoft";
type OAuthProviderInfo = {
  id: OAuthProvider;
  label: string;
  configured: boolean;
};

const PROVIDER_ICONS = {
  google: FcGoogle,
  microsoft: FaMicrosoft,
} as const;

const PROVIDER_ICON_CLASS = {
  google: "h-4 w-4",
  microsoft: "h-4 w-4 text-[#00a4ef]",
} as const;

function safeNextPath(): string {
  if (typeof window === "undefined") return "/dashboard";
  const params = new URLSearchParams(window.location.search);
  const next = params.get("next");
  if (next?.startsWith("/") && !next.startsWith("//")) return next;
  return "/dashboard";
}

export function OAuthButtons({
  nextPath,
  referralCode,
}: { nextPath?: string; referralCode?: string } = {}) {
  const { t, locale } = useTranslation();
  const [pendingProvider, setPendingProvider] = useState<OAuthProvider | null>(null);
  const [providers, setProviders] = useState<OAuthProviderInfo[]>([]);

  useEffect(() => {
    let cancelled = false;

    fetch(apiUrl("/api/auth/oauth/providers"), { credentials: "include" })
      .then(async (response) => {
        if (!response.ok) return [];
        const body = await response.json();
        if (!Array.isArray(body?.providers)) return [];
        return body.providers.filter(
          (provider: Partial<OAuthProviderInfo>) =>
            (provider.id === "google" || provider.id === "microsoft") &&
            provider.configured === true
        ) as OAuthProviderInfo[];
      })
      .then((configuredProviders) => {
        if (!cancelled) setProviders(configuredProviders);
      })
      .catch(() => {
        if (!cancelled) setProviders([]);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const startOAuth = (provider: OAuthProvider) => {
    setPendingProvider(provider);
    const next = encodeURIComponent(nextPath ?? safeNextPath());
    // T-046: the sign-up referral code rides the stored OAuth state; the server validates it.
    const ref = referralCode ? `&ref=${encodeURIComponent(referralCode)}` : "";
    window.location.assign(
      apiUrl(
        `/api/auth/oauth/${provider}/start?next=${next}${locale === "ar" ? "&locale=ar" : ""}${ref}`
      )
    );
  };

  if (providers.length === 0) return null;

  return (
    <div className="space-y-3">
      <div className="relative">
        <div className="absolute inset-0 flex items-center">
          <span className="w-full border-t" />
        </div>
        <div className="relative flex justify-center text-caption">
          <span className="bg-background px-2 text-muted-foreground">
            {t["components.authOrContinueWith"]}
          </span>
        </div>
      </div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))] gap-2">
        {providers.map((provider) => {
          const Icon = PROVIDER_ICONS[provider.id];
          return (
            <Button
              key={provider.id}
              type="button"
              variant="outline"
              className="h-auto min-h-11 w-full gap-2 whitespace-normal text-center"
              disabled={pendingProvider !== null}
              onClick={() => startOAuth(provider.id)}
              data-testid={`button-oauth-${provider.id}`}
            >
              <Icon className={PROVIDER_ICON_CLASS[provider.id]} />
              {provider.label}
            </Button>
          );
        })}
      </div>
      {pendingProvider && (
        <p className="text-center text-xs text-muted-foreground" role="status">
          {formatMessage(t["marketing.authRedirecting"], {
            provider: pendingProvider === "google" ? "Google" : "Microsoft",
          })}
        </p>
      )}
    </div>
  );
}
