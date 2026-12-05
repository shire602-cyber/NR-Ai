import { useEffect, useRef, useState } from "react";
import { fetchSecurityConfig, loadTurnstile } from "@/lib/securityApi";
import { useTranslation } from "@/lib/i18n";

/**
 * W5-E (R17-24): renders Cloudflare Turnstile only when the server reports CAPTCHA as
 * live; otherwise renders nothing and reports `required = false`.
 */
export type TurnstileProblem = "failed" | "expired";

export function TurnstileWidget({
  onToken,
  onRequired,
  onState,
}: {
  onToken: (token: string | null) => void;
  onRequired?: (required: boolean) => void;
  /** Reports 'failed' (script or challenge error) or 'expired'; null once a token is issued. */
  onState?: (state: TurnstileProblem | null) => void;
}) {
  const onStateRef = useRef(onState);
  useEffect(() => {
    onStateRef.current = onState;
  });
  const { t, locale } = useTranslation();
  const ref = useRef<HTMLDivElement | null>(null);
  const [siteKey, setSiteKey] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    fetchSecurityConfig().then((cfg) => {
      if (!alive) return;
      const key = cfg?.captcha.status === "live" ? cfg.captcha.siteKey : null;
      setSiteKey(key);
      onRequired?.(cfg?.captcha.status === "live");
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!siteKey || !ref.current) return;
    let widgetId: string | null = null;
    let alive = true;
    loadTurnstile()
      .then(() => {
        if (!alive || !ref.current || !window.turnstile) return;
        widgetId = window.turnstile.render(ref.current, {
          sitekey: siteKey,
          language: locale,
          callback: (token) => {
            onStateRef.current?.(null);
            onToken(token);
          },
          "expired-callback": () => {
            onToken(null);
            onStateRef.current?.("expired");
          },
          "timeout-callback": () => {
            onToken(null);
            onStateRef.current?.("expired");
          },
          "error-callback": () => {
            onToken(null);
            onStateRef.current?.("failed");
            return true;
          },
        });
      })
      .catch(() => {
        if (!alive) return;
        onToken(null);
        onStateRef.current?.("failed");
      });
    return () => {
      alive = false;
      if (widgetId && window.turnstile?.remove) {
        window.turnstile.remove(widgetId);
        // The removed widget's token is no longer valid; the new widget must issue a fresh one.
        onToken(null);
      }
    };
  }, [siteKey, onToken, locale]);

  if (!siteKey) return null;
  return <div ref={ref} aria-label={t["security.captchaLabel"]} data-testid="captcha-widget" />;
}
