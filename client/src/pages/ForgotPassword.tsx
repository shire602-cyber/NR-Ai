import { T } from "@/components/layout/T";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@/lib/zod-resolver";
import { z } from "zod";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { apiUrl } from "@/lib/api";
import { serverErrorMessage, VALIDATION_NAMESPACES } from "@/lib/validation-messages";
import { CaptchaField } from "@/components/security/CaptchaField";
import { useCaptchaGate } from "@/components/security/useCaptchaGate";
import { AuthLayout } from "@/components/auth/AuthLayout";
import {
  AUTH_BUTTON,
  AUTH_INPUT,
  AuthAlert,
  AuthBackToSignIn,
  AuthHeader,
  AuthSwitch,
} from "@/components/auth/AuthBlocks";
import { UPGRADE_CONTACT_EMAIL } from "@shared/trial";
import { formatMessage, useTranslation } from "@/lib/i18n";

const forgotSchema = z.object({
  email: z.string().email("components.validation.emailInvalid"),
});

type ForgotFormData = z.infer<typeof forgotSchema>;

export default function ForgotPassword() {
  const { t } = useTranslation(VALIDATION_NAMESPACES);
  const [isLoading, setIsLoading] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  // E1 (J2-r2): the API says when no email provider is configured; the page must not promise a
  // message that cannot arrive.
  const [emailUnavailable, setEmailUnavailable] = useState(false);
  const [devResetUrl, setDevResetUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const captchaGate = useCaptchaGate();
  const captchaToken = captchaGate.token;

  const form = useForm<ForgotFormData>({
    resolver: zodResolver(forgotSchema),
    defaultValues: { email: "" },
  });

  const onSubmit = async (data: ForgotFormData) => {
    setIsLoading(true);
    setError(null);
    try {
      const res = await fetch(apiUrl("/api/auth/forgot-password"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(captchaToken ? { ...data, captchaToken } : data),
      });
      if (!res.ok) {
        captchaGate.reset();
        const err = await res.json().catch(() => ({}));
        throw new Error(serverErrorMessage(err, t["marketing.forgotErrorBody"]));
      }
      const body = await res.json();
      // Server returns devResetUrl outside of production so QA can verify
      // the flow without a wired-up email service.
      if (body?.devResetUrl) setDevResetUrl(body.devResetUrl);
      setEmailUnavailable(body?.emailDelivery === "unavailable");
      // Spec 3.2: one customer sentence whatever the delivery set-up; it never claims a link
      // was sent and never mentions how email is delivered.
      setSubmitted(true);
    } catch (failure: any) {
      setError(failure?.message || t["marketing.forgotErrorBody"]);
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <AuthLayout variant="forgot">
      <AuthBackToSignIn>
        <T k="pages.backToSignIn" />
      </AuthBackToSignIn>
      <AuthHeader
        title={<T k="pageLabels.forgotPassword" />}
        description={t["marketing.forgotDescription"]}
      />
      {error ? (
        <AuthAlert tone="danger" title={t["marketing.forgotErrorTitle"]}>
          {error}
        </AuthAlert>
      ) : null}
      {submitted ? (
        <div data-testid="text-forgot-result">
          {emailUnavailable ? (
            <AuthAlert tone="info" title={t["marketing.forgotNoProviderTitle"]}>
              {t["marketing.forgotNoProvider"]}
            </AuthAlert>
          ) : (
            <AuthAlert tone="info" title={t["marketing.forgotDoneTitle"]}>
              {formatMessage(t["marketing.forgotDoneBody"], { email: UPGRADE_CONTACT_EMAIL })}
            </AuthAlert>
          )}
          {devResetUrl && (
            <div className="break-all rounded-lg border border-border p-3 text-caption text-muted-foreground">
              <p className="mb-1 font-medium text-foreground">{t["marketing.forgotDevLink"]}</p>
              <a href={devResetUrl} className="text-accent underline" data-testid="link-dev-reset">
                {devResetUrl}
              </a>
            </div>
          )}
        </div>
      ) : (
        <Form {...form}>
          <form
            onSubmit={form.handleSubmit(onSubmit)}
            className="space-y-5"
            aria-busy={isLoading}
            noValidate
          >
            <FormField
              control={form.control}
              name="email"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>
                    <T k="pages.email" />
                  </FormLabel>
                  <FormControl>
                    <Input
                      {...field}
                      type="email"
                      autoComplete="email"
                      inputMode="email"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      enterKeyHint="send"
                      ltr
                      placeholder="you@example.com"
                      className={AUTH_INPUT}
                      disabled={isLoading}
                      data-testid="input-email"
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <CaptchaField gate={captchaGate} />
            <Button
              type="submit"
              className={AUTH_BUTTON}
              disabled={isLoading || captchaGate.blocked}
              data-testid="button-send-reset"
            >
              {isLoading ? t["marketing.forgotSending"] : t["marketing.forgotSubmit"]}
            </Button>
          </form>
        </Form>
      )}
      <AuthSwitch>
        {t["marketing.forgotRemembered"]}{" "}
        <Link href="/login" className="font-medium text-accent hover:underline">
          {t["marketing.authSignIn"]}
        </Link>
      </AuthSwitch>
    </AuthLayout>
  );
}
