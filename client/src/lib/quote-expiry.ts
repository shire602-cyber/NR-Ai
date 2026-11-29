import { isDueDayPast, type CalendarInput } from "@shared/uae-date";

/**
 * A sent quote is valid through its whole Dubai expiry day and expired once that day is before
 * Dubai today: the same rule the server applies when the customer answers
 * (`respondToQuote` in server/services/quote-state.service.ts). A quote with no expiry date never
 * expires. Used by the customer portal so an expired quote shows "Expired" instead of an answer
 * button that would only fail with a 409.
 */
export function isQuoteExpired(expiryDate: CalendarInput, now: Date = new Date()): boolean {
  return isDueDayPast(expiryDate, now);
}
