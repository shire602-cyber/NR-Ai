import { useEffect, useState } from "react";
import { Link } from "wouter";
import { Loader2, MailCheck, MailX } from "lucide-react";
import { Button } from "@/components/ui/button";
import { apiUrl } from "@/lib/api";
import { fetchCurrentUser, removeToken } from "@/lib/auth";
import { apiRequest } from "@/lib/queryClient";
import { formatMessage, useTranslation } from "@/lib/i18n";
import { formatMoneyText } from "@/lib/format-money";
import { planNameKey } from "@/components/marketing/plans";
import type { BillingCycle, PaidPlanId } from "@shared/plans";
import { AuthAlert, AuthState } from "./AuthBlocks";

type VerifyState = "working" | "done" | "failed" | "signin";

/** The plan and cycle chosen at sign-up, handed back by POST /api/auth/verify-email. */
export interface VerifiedChoice {
  planId: PaidPlanId;
  billingCycle: BillingCycle;
  price: number;
}

/** W5-E: consumes /verify-email?token=… links. */
function useEmailVerificationLink(): { state: VerifyState; choice: VerifiedChoice | null } {
  const [state, setState] = useState<VerifyState>(() =>
    new URLSearchParams(window.location.search).get("token") ? "working" : "failed"
  );
  const [choice, setChoice] = useState<VerifiedChoice | null>(null);
  useEffect(() => {
    const token = new URLSearchParams(window.location.search).get("token");
    if (!token) return;
    fetch(apiUrl("/api/auth/verify-email"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ token }),
    })
      .then(async (r) => {
        if (r.ok) {
          // The choice is informational; a body that is not JSON must not undo the verification.
          const body = (await r.json().catch(() => null)) as { chosenPlan?: VerifiedChoice } | null;
          setChoice(body?.chosenPlan ?? null);
        }
        if (r.ok) return setState("done");
        // The link is only redeemed in a session of the account it was sent to.
        const failure = (await r.json().catch(() => null)) as { code?: string } | null;
        setState(failure?.code === "VERIFY_SIGN_IN_REQUIRED" ? "signin" : "failed");
      })
      .catch(() => setState("failed"));
  }, []);
  return { state, choice };
}

/** "Starter, billed yearly: AED 468 per year" from the stored choice (price from shared/plans.ts). */
function ChosenPlanNote({ choice }: { choice: VerifiedChoice }) {
  const { t, locale } = useTranslation();
  return (
    <span
      className="mt-3 block rounded-md border border-border bg-muted/40 p-3 text-small"
      data-testid="verify-chosen-plan"
      data-plan={choice.planId}
      data-cycle={choice.billingCycle}
    >
      <span className="block font-medium">{t["marketing.authVerifyChosenTitle"]}</span>
      <span className="block text-muted-foreground">
        {formatMessage(t["marketing.authVerifyChosenLine"], {
          plan: t[planNameKey(choice.planId)],
          cycle:
            t[
              choice.billingCycle === "yearly"
                ? "marketing.prCycleYearly"
                : "marketing.prCycleMonthly"
            ],
          amount: formatMoneyText(choice.price, "AED", locale, { fractionDigits: 0 }),
          period:
            t[
              choice.billingCycle === "yearly"
                ? "marketing.pricingPerYear"
                : "marketing.pricingPerMonth"
            ],
        })}
      </span>
    </span>
  );
}

/**
 * /verify-email (spec 3.2): its own states instead of the sign-in form with a note on top.
 * Checking · confirmed · invalid or expired (with "Send a new link" when signed in).
 */
export function VerifyEmailState() {
  const { t } = useTranslation();
  const { state, choice } = useEmailVerificationLink();
  const [signedIn, setSignedIn] = useState(false);
  const [resent, setResent] = useState<"idle" | "busy" | "sent" | "error">("idle");

  useEffect(() => {
    fetchCurrentUser()
      .then((u) => setSignedIn(!!u))
      .catch(() => undefined);
  }, []);

  if (state === "working") {
    return (
      <p
        className="flex items-center gap-3 text-small text-muted-foreground"
        role="status"
        data-testid="text-verify-email"
      >
        <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
        {t["security.verifyEmailWorking"]}
      </p>
    );
  }

  if (state === "done") {
    return (
      <AuthState
        icon={MailCheck}
        tone="success"
        testId="text-verify-email"
        title={t["marketing.authVerifyDoneTitle"]}
        body={
          choice ? (
            <>
              {t["security.verifyEmailDone"]}
              <ChosenPlanNote choice={choice} />
            </>
          ) : (
            t["security.verifyEmailDone"]
          )
        }
        actions={
          <Button asChild className="h-11">
            <Link href={signedIn ? "/dashboard" : "/login"}>
              {signedIn ? t["marketing.authOpenDashboard"] : t["marketing.authSignIn"]}
            </Link>
          </Button>
        }
      />
    );
  }

  if (state === "signin") {
    const back = `/verify-email${window.location.search}`;
    const loginUrl = `/login?next=${encodeURIComponent(back)}`;
    // Signed in as a different account: sign out first so the link can be used.
    const signOutAndContinue = async () => {
      try {
        await apiRequest("POST", "/api/auth/logout");
      } catch {
        // A failed request must not block local sign-out; the cookies still expire.
      }
      removeToken();
      window.location.assign(loginUrl);
    };
    return (
      <AuthState
        icon={MailX}
        testId="text-verify-email"
        title={t["marketing.authVerifySignInFirstTitle"]}
        body={t["marketing.authVerifySignInFirstBody"]}
        actions={
          signedIn ? (
            <Button
              className="h-11"
              onClick={signOutAndContinue}
              data-testid="button-verify-sign-out"
            >
              {t["marketing.authVerifySignOutAction"]}
            </Button>
          ) : (
            <Button asChild className="h-11">
              <Link href={loginUrl} data-testid="button-verify-sign-in">
                {t["marketing.authVerifySignInFirstAction"]}
              </Link>
            </Button>
          )
        }
      />
    );
  }

  const resend = async () => {
    setResent("busy");
    try {
      await apiRequest("POST", "/api/auth/verify-email/resend", {});
      setResent("sent");
    } catch {
      setResent("error");
    }
  };

  return (
    <div>
      {resent === "sent" ? (
        <AuthAlert tone="success">{t["marketing.authVerifyResent"]}</AuthAlert>
      ) : resent === "error" ? (
        <AuthAlert tone="danger">{t["marketing.authVerifyResendFailed"]}</AuthAlert>
      ) : null}
      <AuthState
        icon={MailX}
        testId="text-verify-email"
        title={t["marketing.authVerifyFailedTitle"]}
        body={
          signedIn ? t["marketing.authVerifyFailedBody"] : t["marketing.authVerifySignedOutBody"]
        }
        actions={
          signedIn ? (
            <Button
              className="h-11"
              onClick={resend}
              disabled={resent === "busy" || resent === "sent"}
              data-testid="button-verify-resend"
            >
              {t["marketing.authVerifyResend"]}
            </Button>
          ) : (
            <Button asChild className="h-11">
              <Link
                href={`/login?next=${encodeURIComponent("/settings/security")}`}
                data-testid="button-verify-sign-in"
              >
                {t["marketing.authVerifySignInToResend"]}
              </Link>
            </Button>
          )
        }
      />
    </div>
  );
}
