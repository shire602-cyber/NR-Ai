import { PRODUCT_NAME } from "./product-brand";

/** Website host (public URLs). Mailboxes live on other domains, see below. */
const domain = "ticked.ae";

/** Real mailboxes. The ticked.ae site domain has none; do not build addresses from it. */
const hello = "hello@helloticked.com";

export const MARKETING_BRAND = {
  name: { en: PRODUCT_NAME, ar: PRODUCT_NAME },
  domain,
  origin: `https://${domain}`,
  supportEmail: "support@helloticked.com",
  contactEmail: hello,
  billingEmail: "billing@helloticked.com",
  salesEmail: "sales@jointicked.com",
  // No dedicated mailboxes yet: these route to the general contact address.
  legalEmail: hello,
  privacyEmail: hello,
  securityEmail: hello,
} as const;

export const marketingBrand = MARKETING_BRAND.name.en;
export const supportEmail = MARKETING_BRAND.supportEmail;
