/**
 * The reference the public enquiry form shows the visitor (public-enquiries.routes.ts) and NR staff
 * see on the admin growth screen. Pure: no drizzle or zod imports, so client code may import it.
 */
export const enquiryReference = (touchId: string): string =>
  `ENQ-${touchId.replace(/-/g, "").slice(0, 10).toUpperCase()}`;
