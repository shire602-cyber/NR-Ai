import { MARKETING_BRAND } from "../shared/marketing-brand";
import { marketingMetadata } from "../client/src/components/marketing/phase/route-content";

const entities: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
};
const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (value) => entities[value]);

/** Crawlers (WhatsApp, LinkedIn, Slack, X) need an absolute image URL. */
const SOCIAL_IMAGE = `${MARKETING_BRAND.origin}/og-image.png`;

/**
 * Keep a non-marketing SPA document (sign-in, app, portal, firm) out of search engines. The
 * header (`NOINDEX_HEADER`) is the authority; the tag covers copies served without it.
 */
export const NOINDEX_HEADER = "noindex, nofollow";
export function markNoindex(html: string): string {
  if (/<meta\s+name="robots"/.test(html)) return html;
  return html.replace(
    "</head>",
    () => `    <meta name="robots" content="${NOINDEX_HEADER}" />\n  </head>`
  );
}

export function renderMarketingDocument(html: string, pathname: string) {
  const meta = marketingMetadata(pathname === "/" ? "/en" : pathname);
  if (!meta) return html;
  const { locale, canonical, en, ar } = meta;
  const arabic = locale === "ar";
  const title = escapeHtml(meta.title);
  const heading = escapeHtml(meta.heading);
  const description = escapeHtml(meta.description);
  const brand = escapeHtml(MARKETING_BRAND.name[locale]);
  const languageLinks = [
    `<link rel="canonical" href="${canonical}">`,
    `<link rel="alternate" hreflang="en-AE" href="${en}">`,
    `<link rel="alternate" hreflang="ar-AE" href="${ar}">`,
    `<link rel="alternate" hreflang="x-default" href="${en}">`,
  ].join("\n    ");

  const pageMeta: Record<string, string> = {
    description,
    "og:title": title,
    "og:description": description,
    "og:site_name": brand,
    "og:locale": arabic ? "ar_AE" : "en_AE",
    "og:locale:alternate": arabic ? "en_AE" : "ar_AE",
    "twitter:title": title,
    "twitter:description": description,
    "og:image": SOCIAL_IMAGE,
    "twitter:image": SOCIAL_IMAGE,
    "og:url": canonical,
    author: brand,
  };
  // Tags the shell lacks (og:url never existed; test shells have no image tags) are added, so
  // every rewritten page carries the full set with absolute URLs.
  const missing = Object.keys(pageMeta)
    .filter((key) => ["og:image", "twitter:image", "og:url"].includes(key))
    .filter((key) => !new RegExp(`<meta\\s+(?:name|property)="${key}"`).test(html))
    .map(
      (key) =>
        `<meta ${key.startsWith("og:") ? "property" : "name"}="${key}" content="${pageMeta[key]}" />`
    );

  return html
    .replace(/<html[^>]*>/, `<html lang="${locale}" dir="${arabic ? "rtl" : "ltr"}">`)
    .replace(/<title>[^<]*<\/title>/, () => `<title>${title}</title>`)
    .replace(/<meta\s+(name|property)="([^"]+)"[^>]*>/g, (tag, attribute, key: string) =>
      Object.hasOwn(pageMeta, key)
        ? `<meta ${attribute}="${key}" content="${pageMeta[key]}" />`
        : tag
    )
    .replace("</head>", () => `    ${[languageLinks, ...missing].join("\n    ")}\n  </head>`)
    .replace(
      '<div id="root"></div>',
      () =>
        `<div id="root"><main class="phase-site"><section class="phase-section phase-subpage"><div class="phase-wrap">` +
        `<h1>${heading}</h1><p class="phase-lead">${description}</p>` +
        `<noscript><a href="/${locale}/product">${arabic ? "المنتج" : "Product"}</a> · ` +
        `<a href="/${locale}/pricing">${arabic ? "الأسعار" : "Pricing"}</a> · ` +
        `<a href="/${locale}/contact">${arabic ? "تواصل معنا" : "Contact"}</a></noscript>` +
        `</div></section></main></div>`
    );
}
