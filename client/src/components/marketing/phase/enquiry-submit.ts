/** Public enquiry submission (T-030): CSRF token, requestId, honeypot, outcome mapping. */
export type EnquiryFields = {
  companyName: string;
  contactName: string;
  email: string;
  jurisdiction: string;
  consent: boolean;
};
export type EnquiryOutcome =
  | { kind: "success"; reference?: string }
  | { kind: "validation"; fields: string[] }
  | { kind: "rate-limited"; retryAfterSeconds?: number }
  | { kind: "captcha" }
  | { kind: "error" };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Client-side check mirroring the server schema; returns the invalid field names. */
export function validateEnquiry(f: EnquiryFields): string[] {
  const bad: string[] = [];
  if (f.companyName.trim().length < 2) bad.push("companyName");
  if (f.contactName.trim().length < 2) bad.push("contactName");
  if (!EMAIL.test(f.email.trim()) || f.email.trim().length > 254) bad.push("email");
  if (!f.consent) bad.push("consent");
  return bad;
}

export async function submitEnquiry(
  f: EnquiryFields,
  opts: {
    requestId: string;
    language: "en" | "ar";
    honeypot?: string;
    captchaToken?: string | null;
    fetchImpl?: typeof fetch;
  }
): Promise<EnquiryOutcome> {
  const doFetch = opts.fetchImpl ?? fetch;
  try {
    const tokenRes = await doFetch("/api/csrf-token", { cache: "no-store" });
    if (!tokenRes.ok) return { kind: "error" };
    const { csrfToken } = (await tokenRes.json()) as { csrfToken: string };
    const res = await doFetch("/api/public/enquiries", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
      body: JSON.stringify({
        requestId: opts.requestId,
        companyName: f.companyName.trim(),
        contactName: f.contactName.trim(),
        email: f.email.trim(),
        jurisdiction: f.jurisdiction.trim() || undefined,
        language: opts.language,
        marketingConsent: f.consent,
        website: opts.honeypot ?? "",
        ...(opts.captchaToken ? { captchaToken: opts.captchaToken } : {}),
      }),
    });
    if (res.status === 201) {
      const body = (await res.json().catch(() => ({}))) as { reference?: string };
      return { kind: "success", reference: body.reference };
    }
    if (res.status === 429) {
      const retry = Number(res.headers.get("Retry-After"));
      return { kind: "rate-limited", retryAfterSeconds: retry > 0 ? retry : undefined };
    }
    if (res.status === 400) {
      const body = (await res.json().catch(() => ({}))) as {
        code?: string;
        fields?: Record<string, string[]>;
      };
      if (body.code === "CAPTCHA_FAILED") return { kind: "captcha" };
      if (body.code === "VALIDATION_ERROR") {
        return { kind: "validation", fields: Object.keys(body.fields ?? {}) };
      }
    }
    return { kind: "error" };
  } catch {
    return { kind: "error" };
  }
}
