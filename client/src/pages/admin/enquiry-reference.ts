/** The reference the public enquiry form shows the visitor (public-enquiries.routes.ts). */
export const enquiryReference = (touchId: string) =>
  `ENQ-${touchId.replace(/-/g, "").slice(0, 10).toUpperCase()}`;
