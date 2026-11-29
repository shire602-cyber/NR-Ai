/**
 * The reference the public enquiry form shows the visitor (public-enquiries.routes.ts) and NR staff
 * see on the admin growth screen. Pure: no drizzle or zod imports, so client code may import it.
 */
export const enquiryReference = (touchId: string): string =>
  `ENQ-${touchId.replace(/-/g, "").slice(0, 10).toUpperCase()}`;

/**
 * Parses what a person types for an enquiry reference ("ENQ-0123ABCDEF", any case, spaces allowed)
 * into the lower-case 10-hex-digit touch id prefix it was built from, or null when it is not one.
 */
export const parseEnquiryReference = (input: string): string | null => {
  const m = /^ENQ-([0-9A-F]{10})$/i.exec(input.trim());
  return m ? m[1].toLowerCase() : null;
};
