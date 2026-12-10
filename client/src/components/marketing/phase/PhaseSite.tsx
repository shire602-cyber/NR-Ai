import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ComponentType,
} from "react";
import { ArrowLeft } from "lucide-react";
import { useLightPublicTheme, usePageMeta } from "../hooks";
import { hasAuthHint } from "@/lib/authHint";
import { useI18n } from "@/lib/i18n";
import { loadWithChunkRetry } from "@/lib/lazyWithReload";
import { Link, useLocation } from "wouter";
import { featureBySlug, features, tools, type Bilingual } from "./content";
import { MARKETING_BRAND } from "@shared/marketing-brand";
import { isLocaleSwitch, siteLocale, type SiteLocale } from "./routes";
import {
  editorialPages,
  editorialPath,
  launchPagePath,
  launchPages,
  type LaunchPagePath,
} from "./editorial/pages";
import { SiteHeader } from "./SiteHeader";
import { audiences } from "./audiences";
import { Home } from "./home/Home";
import { FinalCta } from "./home/FinalCta";
import { SiteFooter } from "./home/SiteFooter";
import { useMarketingText } from "./home/text";
import type { SectionProps } from "./home/types";
import { Picture, type Translate } from "./shared";
import { metaText, type MetaKey } from "./meta-text";
import { fragmentId } from "./fragment";
import {
  canonicalMarketingPath,
  demoTitle,
  featurePath,
  homeLead,
  homeTitle,
  hubLead,
  hubTitle,
  marketingMetadata,
  pricingLead,
} from "./route-content";
import "@fontsource/noto-sans-arabic/arabic-400.css";
import "@fontsource/noto-sans-arabic/arabic-700.css";
import "./phase.css";
import "./pages/pages.css";
// Last on purpose: layers elevation and micro-interactions over the section files above.
import "./home/depth.css";

const EditorialContent = lazy(() =>
  loadWithChunkRetry(() => import("./editorial/EditorialContent"), {
    key: "marketing-editorial",
    reload: false,
  }).catch(() => ({ default: EditorialUnavailable }))
);

/** The inner pages load on demand so the homepage chunk does not grow. */
function lazyPage<P extends object>(
  key: string,
  load: { (): Promise<{ default: ComponentType<P> }> },
  Unavailable: ComponentType<never> = EditorialUnavailable
) {
  return lazy(() =>
    loadWithChunkRetry(load, { key, reload: false }).catch(() => ({
      default: Unavailable as unknown as ComponentType<P>,
    }))
  );
}

type CompareProps = ComponentProps<typeof import("./pages/ComparePage").CompareTop>;
type DemoRequestProps = ComponentProps<typeof import("./Forms").DemoRequest>;
type FreeToolProps = ComponentProps<typeof import("./Forms").FreeTool>;
type LaunchPagesProps = ComponentProps<typeof import("./LaunchPages").LaunchPages>;
type PricingLeadProps = ComponentProps<typeof import("./pages/PricingPage").PricingLead>;
type PricingPageProps = ComponentProps<typeof import("./pages/PricingPage").PricingPage>;
const EinvoicingHub = lazyPage("marketing-einvoicing-hub", () => import("./pages/EinvoicingHub"));
const ToolsIndex = lazyPage("marketing-tools-index", () => import("./pages/ToolsIndex"));
const SavingsCalculator = lazyPage<SectionProps>("marketing-savings-calculator", () =>
  import("./home/SavingsCalculator").then((m) => ({ default: m.SavingsCalculator }))
);
const SolutionPage = lazyPage("marketing-solution", () => import("./pages/SolutionPage"));
const CompareTop = lazyPage<CompareProps>("marketing-compare", () =>
  import("./pages/ComparePage").then((m) => ({ default: m.CompareTop }))
);
const CompareAll = lazyPage<Omit<CompareProps, "vendor">>("marketing-compare-all", () =>
  import("./pages/ComparePage").then((m) => ({ default: m.CompareAll }))
);
const CompareMigration = lazyPage<CompareProps>("marketing-compare-migration", () =>
  import("./pages/ComparePage").then((m) => ({ default: m.CompareMigration }))
);
const loadForms = () => import("./Forms");
const loadLaunchPages = () => import("./LaunchPages");
const loadPricing = () => import("./pages/PricingPage");

// /tools is drawn by the lazy ToolsIndex; LaunchPages renders nothing for it, so it must not
// preload the chunk or show its placeholder.
function rendersLaunchPages(page: LaunchPagePath | undefined): page is LaunchPagePath {
  return page !== undefined && page !== "/tools";
}

function preloadForPath(path: string) {
  const localPath = canonicalMarketingPath(
    path.replace(/^\/(?:en|ar)(?=\/|$)/, "").replace(/\/+$/, "")
  );
  if (localPath === "/pricing") {
    void loadPricing().catch(() => undefined);
  } else if (rendersLaunchPages(launchPagePath(localPath))) {
    void loadLaunchPages().catch(() => undefined);
  } else if (localPath === "/book-demo" || tools.some((t) => localPath === `/tools/${t.slug}`)) {
    void loadForms().catch(() => undefined);
  }
}

const DemoRequest = lazyPage<DemoRequestProps>(
  "marketing-demo-request",
  () => loadForms().then((m) => ({ default: m.DemoRequest })),
  FormUnavailable
);
const FreeTool = lazyPage<FreeToolProps>(
  "marketing-free-tool",
  () => loadForms().then((m) => ({ default: m.FreeTool })),
  FormUnavailable
);
const LaunchPages = lazyPage<LaunchPagesProps>("marketing-launch-pages", () =>
  loadLaunchPages().then((m) => ({ default: m.LaunchPages }))
);
const PricingLead = lazyPage<PricingLeadProps>(
  "marketing-pricing-lead",
  () => loadPricing().then((m) => ({ default: m.PricingLead })),
  LeadUnavailable
);
const PricingPage = lazyPage<PricingPageProps>("marketing-pricing", () =>
  loadPricing().then((m) => ({ default: m.PricingPage }))
);

function EditorialUnavailable({ locale }: { locale: SiteLocale }) {
  const ar = locale === "ar";
  return (
    <div className="phase-editorial">
      <p role="alert">{ar ? "تعذّر تحميل محتوى الصفحة." : "This page’s content couldn’t load."}</p>
      <button
        className="phase-button phase-primary"
        type="button"
        onClick={() => window.location.reload()}
      >
        {ar ? "أعِد المحاولة" : "Retry"}
      </button>
    </div>
  );
}

function FormUnavailable({ tr }: { tr: Translate }) {
  return (
    <div className="phase-editorial">
      <p role="alert">{tr(["This form couldn’t load.", "تعذّر تحميل النموذج."])}</p>
      <button
        className="phase-button phase-primary"
        type="button"
        onClick={() => window.location.reload()}
      >
        {tr(["Retry", "أعِد المحاولة"])}
      </button>
    </div>
  );
}

function LeadUnavailable({ fallback }: { fallback: string }) {
  return <p className="phase-lead">{fallback}</p>;
}

// Placeholders hold height while a lazy section loads so the footer does not move.
function SectionPlaceholder({ className }: { className: string }) {
  return <div aria-busy="true" className={className} />;
}

const demo = demoTitle;
const pricing: Bilingual = [metaText("en", "hxNavPricing"), metaText("ar", "hxNavPricing")];

export default function PhaseSite() {
  const [location] = useLocation();
  const path = location.split(/[?#]/, 1)[0] || "/";
  useState(() => {
    preloadForPath(path);
    return true;
  });
  const previousPath = useRef(path);
  const main = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (previousPath.current === path) return;
    const switchedLanguage = isLocaleSwitch(previousPath.current, path);
    previousPath.current = path;
    // The language toggle shows the same page in the other language: keep the reader's place.
    if (switchedLanguage) return;
    window.scrollTo(0, 0);
    main.current?.focus({ preventScroll: true });
  }, [path]);
  useEffect(() => {
    // "#product" is the old id of the homepage tour section.
    const id = fragmentId(window.location.hash);
    if (!id) return;
    const target = id === "product" ? "tour" : id;
    const scrollToTarget = () => {
      const el = document.getElementById(target);
      if (!el) return false;
      el.scrollIntoView();
      return true;
    };
    if (scrollToTarget() || typeof MutationObserver === "undefined") return;
    const inputEvents = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
    const stop = () => {
      observer.disconnect();
      window.clearTimeout(timer);
      for (const event of inputEvents) {
        window.removeEventListener(event, stop);
      }
    };
    const observer = new MutationObserver(() => {
      if (scrollToTarget()) stop();
    });
    const timer = window.setTimeout(stop, 3000);
    for (const event of inputEvents) {
      window.addEventListener(event, stop, { once: true, passive: true });
    }
    observer.observe(document.body, { childList: true, subtree: true });
    return stop;
  }, [path]);
  useLightPublicTheme();
  const preference = useI18n((state) => state.locale);
  const explicitLocale = siteLocale(path);
  const locale = explicitLocale ?? preference;
  useEffect(() => {
    if (explicitLocale && useI18n.getState().locale !== explicitLocale) {
      useI18n.getState().setLocale(explicitLocale);
    }
  }, [explicitLocale]);
  const tr: Translate = (content) => content[locale === "ar" ? 1 : 0];
  const nav = (key: MetaKey) => metaText(locale, key);
  const text = useMarketingText(locale);
  const signedIn = hasAuthHint();
  const base = `/${locale}`;
  // Alias URLs (/e-invoicing, /free-tools, /compare/zoho-books ...) render their target page; the
  // server gives them the target's canonical URL (see `aliases` in route-content.ts).
  const localPath = canonicalMarketingPath(path.slice(base.length).replace(/\/+$/, ""));
  const [, route, slug, extra] = localPath.split("/");
  const section = extra ? "404" : route;
  const editorial = editorialPath(localPath);
  const launchPage = launchPagePath(localPath);
  const page = editorial
    ? editorialPages[editorial]
    : launchPage
      ? launchPages[launchPage]
      : undefined;
  const parent = editorial && slug ? editorialPath(`/${section}`) : undefined;
  const feature = features.find(
    (f) => localPath === featurePath(f.slug) || localPath === `/product/${f.slug}`
  );
  const audience = section === "solutions" ? audiences.find((a) => a.slug === slug) : undefined;
  const tool = section === "tools" ? tools.find((t) => t.slug === slug) : undefined;
  const home = !section;
  const booking = section === "book-demo" && !slug;
  const plans = section === "pricing" && !slug;
  const hub = feature?.slug === "e-invoicing";
  const toolsIndex = launchPage === "/tools";
  const vendor =
    editorial === "/compare/wafeq" ? "wafeq" : editorial === "/compare/zoho" ? "zoho" : undefined;
  const rich = hub || toolsIndex || plans || !!audience || !!vendor;
  const notFound = !home && !feature && !audience && !tool && !page && !booking && !plans;
  const title = notFound
    ? text("nfTitle") || nav("hxNavNotFound")
    : tr(
        home
          ? homeTitle
          : hub
            ? hubTitle
            : (feature?.title ??
              audience?.title ??
              tool?.title ??
              page?.title ??
              (booking ? demo : pricing))
      );
  const lead = notFound
    ? text("nfBody")
    : tr(
        home
          ? homeLead()
          : hub
            ? hubLead
            : plans
              ? pricingLead
              : (feature?.lead ?? audience?.lead ?? page?.lead ?? ["", ""])
      );
  const meta = marketingMetadata(home ? base : path);
  usePageMeta(
    meta?.title ?? `${title} | ${MARKETING_BRAND.name[locale]}`,
    meta?.description ?? lead,
    meta
  );
  return (
    <div className="phase-site" lang={locale} dir={locale === "ar" ? "rtl" : "ltr"}>
      <a className="phase-skip" href="#phase-main">
        {nav("hxNavSkip")}
      </a>
      <SiteHeader key={path} base={base} tr={tr} path={path} />
      <main ref={main} id="phase-main" tabIndex={-1}>
        {home ? (
          <Home base={base} locale={locale} tr={tr} />
        ) : notFound ? (
          <section
            className="mz-band mz-band--light flex min-h-[60vh] items-center"
            aria-labelledby="phase-nf-title"
          >
            <span
              className="pointer-events-none absolute inset-0 -z-10 bg-ledger-ruling"
              aria-hidden="true"
            />
            <div className="phase-wrap">
              <p className="mz-eyebrow" dir="ltr">
                {"404"}
              </p>
              <h1 id="phase-nf-title" className="mz-h2" data-testid="public-404">
                {title}
              </h1>
              {lead && <p className="phase-lead">{lead}</p>}
              <div className="phase-cta-row">
                <Link
                  className="phase-button phase-primary"
                  href={base}
                  data-testid="button-404-home"
                >
                  <ArrowLeft aria-hidden="true" />
                  {text("nfHome")}
                </Link>
                {signedIn && (
                  <Link
                    className="phase-button phase-outline"
                    href="/dashboard"
                    data-testid="button-404-dashboard"
                  >
                    {text("nfDashboard")}
                  </Link>
                )}
              </div>
            </div>
          </section>
        ) : (
          <>
            <section
              className={
                rich ? "phase-section phase-subpage mz-page-head" : "phase-section phase-subpage"
              }
            >
              <div className="phase-wrap">
                <nav className="phase-breadcrumb" aria-label={nav("hxNavBreadcrumb")}>
                  <Link className="phase-textlink" href={base}>
                    {nav("hxNavHome")}
                  </Link>
                  {parent && (
                    <>
                      <span aria-hidden="true">/</span>
                      <Link className="phase-textlink" href={`${base}${parent}`}>
                        {tr(editorialPages[parent].title)}
                      </Link>
                    </>
                  )}
                </nav>
                <h1>{title}</h1>
                {plans ? (
                  <Suspense fallback={<p className="phase-lead">{lead}</p>}>
                    <PricingLead locale={locale} fallback={lead} />
                  </Suspense>
                ) : (
                  lead && <p className="phase-lead">{lead}</p>
                )}
                {feature && !hub && (
                  <div
                    className={
                      feature.image ? "phase-split phase-product-detail" : "phase-product-detail"
                    }
                  >
                    <div>
                      <h2>{tr(["How it works", "طريقة العمل"])}</h2>
                      <ol>
                        {feature.steps.map((step) => (
                          <li key={step[0]}>{tr(step)}</li>
                        ))}
                      </ol>
                    </div>
                    {feature.image && (
                      <Picture image={feature.image} locale={locale} alt={title} high />
                    )}
                  </div>
                )}
                {feature?.slug === "invoicing" && (
                  <Link className="phase-textlink" href={`${base}/tools/invoice-template`}>
                    {tr(["View a sample tax invoice", "اطّلع على نموذج فاتورة ضريبية"])}
                  </Link>
                )}
                {feature?.slug === "vat" && (
                  <Link className="phase-textlink" href={`${base}/tools/vat-calculator`}>
                    {tr(["Try the VAT calculator", "جرّب حاسبة ضريبة القيمة المضافة"])}
                  </Link>
                )}
                {audience && (
                  <div className="phase-split phase-product-detail">
                    {audience.links.map((link) => {
                      const f = featureBySlug(link);
                      return (
                        <Link
                          className="phase-card phase-feature-card"
                          key={f.slug}
                          href={`${base}${featurePath(f.slug)}`}
                        >
                          <h3>{tr(f.title)}</h3>
                          <p>{tr(f.lead)}</p>
                        </Link>
                      );
                    })}
                  </div>
                )}
                {rendersLaunchPages(launchPage) && (
                  <Suspense
                    fallback={<SectionPlaceholder className="min-h-[40rem] md:min-h-[48rem]" />}
                  >
                    <LaunchPages path={launchPage} base={base} tr={tr} locale={locale} />
                  </Suspense>
                )}
                {editorial && !vendor && (
                  <Suspense fallback={null}>
                    <EditorialContent path={editorial} locale={locale} />
                  </Suspense>
                )}
                {tool && (
                  <Suspense
                    fallback={<SectionPlaceholder className="min-h-[32rem] md:min-h-[40rem]" />}
                  >
                    <FreeTool key={tool.slug} slug={tool.slug} tr={tr} locale={locale} />
                  </Suspense>
                )}
                {booking && (
                  <Suspense
                    fallback={<SectionPlaceholder className="min-h-[32rem] md:min-h-[40rem]" />}
                  >
                    <DemoRequest tr={tr} />
                  </Suspense>
                )}
              </div>
            </section>
            <Suspense fallback={null}>
              {hub && <EinvoicingHub base={base} locale={locale} tr={tr} />}
              {toolsIndex && (
                <>
                  <ToolsIndex base={base} locale={locale} tr={tr} />
                  <SavingsCalculator base={base} locale={locale} />
                </>
              )}
              {audience && (
                <SolutionPage slug={audience.slug} base={base} locale={locale} tr={tr} />
              )}
              {editorial === "/compare" && <CompareAll base={base} locale={locale} />}
              {vendor && editorial && (
                <>
                  <CompareTop base={base} locale={locale} vendor={vendor} />
                  <section className="phase-section">
                    <div className="phase-wrap">
                      <EditorialContent path={editorial} locale={locale} />
                    </div>
                  </section>
                  <CompareMigration base={base} locale={locale} vendor={vendor} />
                </>
              )}
            </Suspense>
            {plans && (
              <Suspense
                fallback={<SectionPlaceholder className="min-h-[80rem] md:min-h-[90rem]" />}
              >
                <PricingPage base={base} locale={locale} tr={tr} />
              </Suspense>
            )}
          </>
        )}
        {(feature || audience || plans || toolsIndex || vendor) && (
          <FinalCta base={base} locale={locale} />
        )}
      </main>
      <SiteFooter base={base} locale={locale} tr={tr} />
    </div>
  );
}
