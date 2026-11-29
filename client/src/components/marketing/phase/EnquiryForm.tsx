import { useRef, useState, type FormEvent } from "react";
import { TurnstileWidget } from "@/components/security/TurnstileWidget";
import { supportEmail } from "@shared/marketing-brand";
import type { Bilingual, SiteLocale } from "./content";
import { submitEnquiry, validateEnquiry, type EnquiryOutcome } from "./enquiry-submit";

type Translate = (text: Bilingual) => string;

export function EnquiryForm({ tr, locale }: { tr: Translate; locale: SiteLocale }) {
  const [status, setStatus] = useState<"idle" | "sending" | EnquiryOutcome["kind"]>("idle");
  const [invalid, setInvalid] = useState<string[]>([]);
  const [reference, setReference] = useState<string>();
  const requestId = useRef<string>();
  const [captchaToken, setCaptchaToken] = useState<string | null>(null);
  const [captchaKey, setCaptchaKey] = useState(0);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (status === "sending" || status === "success") return;
    const data = new FormData(e.currentTarget);
    const text = (k: string) => String(data.get(k) ?? "");
    const fields = {
      companyName: text("companyName"),
      contactName: text("contactName"),
      email: text("email"),
      jurisdiction: text("jurisdiction"),
      consent: data.get("consent") === "on",
    };
    const bad = validateEnquiry(fields);
    setInvalid(bad);
    if (bad.length) {
      setStatus("validation");
      return;
    }
    requestId.current ??= crypto.randomUUID();
    setStatus("sending");
    const outcome = await submitEnquiry(fields, {
      requestId: requestId.current,
      language: locale,
      honeypot: text("website"),
      captchaToken,
    });
    if (outcome.kind === "captcha" || outcome.kind === "validation") {
      // A Turnstile token is single use: remount the widget for a fresh one.
      setCaptchaToken(null);
      setCaptchaKey((k) => k + 1);
    }
    if (outcome.kind === "validation") setInvalid(outcome.fields);
    if (outcome.kind === "success") setReference(outcome.reference);
    setStatus(outcome.kind);
  }
  const bad = (k: string) => (invalid.includes(k) ? true : undefined);
  return (
    <form className="phase-form" onSubmit={submit} noValidate data-testid="form-enquiry">
      <h2>{tr(["Send an enquiry", "أرسل استفسارًا"])}</h2>
      <p>
        {tr([
          "Tell us about your company and we will get back to you. Leave financial documents out of this form.",
          "أخبرنا عن شركتك وسنعاود التواصل معك. تجنّب إدراج المستندات المالية في هذا النموذج.",
        ])}
      </p>
      {status !== "success" && (
        <fieldset disabled={status === "sending"}>
          <label>
            {tr(["Company name", "اسم الشركة"])}
            <input
              name="companyName"
              autoComplete="organization"
              maxLength={200}
              aria-invalid={bad("companyName")}
            />
          </label>
          <label>
            {tr(["Contact name", "اسم المسؤول عن التواصل"])}
            <input
              name="contactName"
              autoComplete="name"
              maxLength={120}
              aria-invalid={bad("contactName")}
            />
          </label>
          <label>
            {tr(["Work email", "البريد الإلكتروني للعمل"])}
            <input
              name="email"
              type="email"
              dir="ltr"
              autoComplete="email"
              maxLength={254}
              aria-invalid={bad("email")}
            />
          </label>
          <label>
            {tr(["Jurisdiction (optional)", "الإمارة أو المنطقة (اختياري)"])}
            <select name="jurisdiction" defaultValue="">
              <option value="">{tr(["Select", "اختر"])}</option>
              <option value="Dubai">{tr(["Dubai", "دبي"])}</option>
              <option value="Abu Dhabi">{tr(["Abu Dhabi", "أبوظبي"])}</option>
              <option value="Sharjah">{tr(["Sharjah", "الشارقة"])}</option>
              <option value="Other emirate">{tr(["Other emirate", "إمارة أخرى"])}</option>
              <option value="Free zone">{tr(["Free zone", "منطقة حرة"])}</option>
            </select>
          </label>
          <label className="phase-check">
            <input name="consent" type="checkbox" aria-invalid={bad("consent")} />
            {tr([
              "I agree that Muhasib may contact me about this enquiry and about its services.",
              "أوافق على أن يتواصل معي فريق محاسب بشأن هذا الاستفسار وخدماته.",
            ])}
          </label>
          {/* Honeypot: hidden from people and assistive tech; bots fill it. */}
          <div aria-hidden="true" style={{ position: "absolute", insetInlineStart: "-9999px" }}>
            <label>
              {tr(["Leave this field empty", "اترك هذا الحقل فارغًا"])}
              <input name="website" tabIndex={-1} autoComplete="off" />
            </label>
          </div>
          {/* Renders only when the server reports Turnstile as live (same rule as sign-up). */}
          <TurnstileWidget key={captchaKey} onToken={setCaptchaToken} />
          <button type="submit" className="phase-button phase-primary">
            {status === "sending"
              ? tr(["Sending…", "جارٍ الإرسال…"])
              : tr(["Send enquiry", "أرسل الاستفسار"])}
          </button>
        </fieldset>
      )}
      <div role="status" aria-live="polite">
        {status === "success" && (
          <p>
            {tr([
              "Thank you. We received your enquiry and will be in touch.",
              "شكرًا لك. استلمنا استفسارك وسنتواصل معك.",
            ])}{" "}
            {reference && <bdi dir="ltr">{reference}</bdi>}
          </p>
        )}
        {status === "validation" && (
          <p role="alert">
            {tr([
              "Check your company name, contact name and email, and tick the consent box.",
              "تحقّق من اسم الشركة واسم المسؤول والبريد الإلكتروني، ثم أكّد الموافقة.",
            ])}
          </p>
        )}
        {status === "rate-limited" && (
          <p role="alert">
            {tr([
              "Too many enquiries from your network. Please try again in a few minutes.",
              "وردت استفسارات كثيرة من شبكتك. حاول مجددًا بعد دقائق.",
            ])}
          </p>
        )}
        {status === "captcha" && (
          <p role="alert">
            {tr([
              "Please complete the bot check and try again.",
              "يرجى إكمال التحقق من أنك لست روبوتًا ثم المحاولة مجددًا.",
            ])}
          </p>
        )}
        {status === "error" && (
          <p role="alert">
            {tr([
              "We couldn’t send your enquiry right now. Email us instead.",
              "تعذّر إرسال استفسارك الآن. راسلنا عبر البريد الإلكتروني.",
            ])}{" "}
            <a href={`mailto:${supportEmail}`} dir="ltr">
              {supportEmail}
            </a>
          </p>
        )}
      </div>
      <a href="/privacy">{tr(["Privacy policy", "سياسة الخصوصية"])}</a>
    </form>
  );
}
