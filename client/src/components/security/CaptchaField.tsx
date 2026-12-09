import { Button } from "@/components/ui/button";
import { AuthAlert } from "@/components/auth/AuthBlocks";
import { useTranslation } from "@/lib/i18n";
import { TurnstileWidget } from "@/components/security/TurnstileWidget";
import type { CaptchaGate } from "@/components/security/useCaptchaGate";

/** The widget plus its own failure alert (script load failed, challenge error, expired). */
export function CaptchaField({ gate }: { gate: CaptchaGate }) {
  const { t } = useTranslation(["security"]);
  return (
    <>
      <TurnstileWidget
        key={gate.key}
        onToken={gate.setToken}
        onRequired={gate.setRequired}
        onState={gate.setProblem}
      />
      {gate.problem ? (
        <AuthAlert tone="danger" testId="captcha-problem">
          <p>
            {gate.problem === "failed"
              ? t["security.captchaLoadFailed"]
              : t["security.captchaExpired"]}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-2"
            onClick={gate.reset}
            data-testid="button-captcha-retry"
          >
            {t["security.captchaRetry"]}
          </Button>
        </AuthAlert>
      ) : null}
    </>
  );
}
