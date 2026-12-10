import { Link } from "wouter";
import { MARKETING_BRAND } from "@shared/marketing-brand";
import { features, type Bilingual, type SiteLocale } from "./content";
import { EnquiryForm } from "./EnquiryForm";
import type { LaunchPagePath } from "./editorial/pages";
import { SHOW_DATA_RESIDENCY } from "./home/flags";
import { useMarketingText } from "./home/text";
import { featurePath } from "./route-content";

const invoiceSample = "/samples/muhasib-sample-invoice.pdf";
type Translate = (text: Bilingual) => string;

function MailLink({ email }: { email: string }) {
  return (
    <a className="phase-textlink" href={`mailto:${email}`} dir="ltr">
      {email}
    </a>
  );
}

function TrustWhoSection({ base, locale }: { base: string; locale: SiteLocale }) {
  const text = useMarketingText(locale);
  return (
    <section className="phase-product-detail" aria-labelledby="trust-who-title">
      <div className="phase-heading">
        <p className="mz-eyebrow">{text("trustWhoEyebrow")}</p>
        <h2 id="trust-who-title">{text("trustWhoTitle")}</h2>
      </div>
      <div className="phase-split" data-testid="trust-facts">
        <article className="phase-card">
          <h3>{text("trustOperatorLabel")}</h3>
          <p>{text("trustOperatorBody")}</p>
          <Link className="phase-textlink" href={`${base}/services`}>
            {text("trustOperatorLink")}
          </Link>
        </article>
        {/* Hosting claim stays off until the owner confirms it (flags.ts). */}
        {SHOW_DATA_RESIDENCY && (
          <article className="phase-card" data-testid="trust-data-residency">
            <h3>{text("trustResidencyLabel")}</h3>
            <p>{text("trustResidencyBody")}</p>
            <Link className="phase-textlink" href={`${base}/privacy`}>
              {text("trustResidencyLink")}
            </Link>
          </article>
        )}
        <article className="phase-card" data-testid="trust-support-contact">
          <h3>{text("trustSupportLabel")}</h3>
          <p>
            {text("trustSupportContact")} <MailLink email={MARKETING_BRAND.supportEmail} />
          </p>
          <p>{text("trustSupportBody")}</p>
        </article>
        <article className="phase-card">
          <h3>{text("trustPrivacyLabel")}</h3>
          <p>
            {text("trustPrivacyContact")} <MailLink email={MARKETING_BRAND.privacyEmail} />
          </p>
        </article>
        <article className="phase-card">
          <h3>{text("trustSecurityLabel")}</h3>
          <p>
            {text("trustSecurityContact")} <MailLink email={MARKETING_BRAND.securityEmail} />
          </p>
        </article>
      </div>
    </section>
  );
}

export function LaunchPages({
  path,
  base,
  tr,
  locale,
}: {
  path: LaunchPagePath;
  base: string;
  tr: Translate;
  locale: SiteLocale;
}) {
  // /tools is rendered by pages/ToolsIndex (lazy), not here.
  if (path === "/product") {
    return (
      <div className="phase-feature-grid">
        {features.map((feature) => (
          <Link
            className="phase-card phase-feature-card"
            key={feature.slug}
            href={base + featurePath(feature.slug)}
          >
            <h2>{tr(feature.title)}</h2>
            <p>{tr(feature.lead)}</p>
          </Link>
        ))}
      </div>
    );
  }
  if (path === "/tools/invoice-template") {
    return (
      <div className="phase-form">
        <a className="phase-button phase-primary" href={invoiceSample} download>
          {tr(["Download the sample PDF", "حمّل نموذج PDF"])}
        </a>
        <p>
          {tr([
            "The sample uses fictional records. A structured e-invoice uses machine-readable data and a separate provider workflow.",
            "يستخدم النموذج بيانات افتراضية. وتعتمد الفاتورة الإلكترونية المهيكلة على بيانات قابلة للقراءة آليًا ومسار عمل منفصل عبر مزوّد الخدمة.",
          ])}
        </p>
        <Link className="phase-textlink" href={`${base}/product/invoicing`}>
          {tr(["See the invoicing workflow", "اطّلع على طريقة إصدار الفواتير"])}
        </Link>
      </div>
    );
  }
  if (path === "/about" || path === "/contact") {
    return (
      <div className="phase-split">
        <article className="phase-card">
          <h2>{tr(["Software and support", "البرنامج والدعم"])} </h2>
          <p>
            {tr([
              "For help with your workspace or a question about a plan, email our team.",
              "للمساعدة في استخدام مساحة عملك أو للاستفسار عن إحدى الباقات، راسل فريقنا.",
            ])}
          </p>
          <a className="phase-textlink" href={`mailto:${MARKETING_BRAND.supportEmail}`} dir="ltr">
            {MARKETING_BRAND.supportEmail}
          </a>
        </article>
        <article className="phase-card">
          <h2>{tr(["Demos and accounting services", "العروض التوضيحية والخدمات المحاسبية"])}</h2>
          <div className="phase-cta-row">
            <Link className="phase-button phase-primary" href={`${base}/book-demo`}>
              {tr(["Request a demo", "اطلب عرضًا توضيحيًا"])}
            </Link>
            <Link className="phase-button phase-outline" href={`${base}/services`}>
              {tr(["Accounting services", "الخدمات المحاسبية"])}
            </Link>
          </div>
        </article>
        {path === "/contact" && <EnquiryForm tr={tr} locale={locale} />}
      </div>
    );
  }
  if (path === "/trust") {
    return <TrustWhoSection base={base} locale={locale} />;
  }
  return null;
}
