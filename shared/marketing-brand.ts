import { PRODUCT_NAME } from "./product-brand";

/** Website host and the domain of every official mailbox (owner decision 2026-12-06). */
const domain = "ticked.ae";

export const MARKETING_BRAND = {
  name: { en: PRODUCT_NAME, ar: PRODUCT_NAME },
  domain,
  origin: `https://${domain}`,
  supportEmail: `support@${domain}`,
  contactEmail: `hello@${domain}`,
  billingEmail: `billing@${domain}`,
  salesEmail: `sales@${domain}`,
  legalEmail: `legal@${domain}`,
  privacyEmail: `privacy@${domain}`,
  securityEmail: `security@${domain}`,
} as const;

export const marketingBrand = MARKETING_BRAND.name.en;
export const supportEmail = MARKETING_BRAND.supportEmail;
