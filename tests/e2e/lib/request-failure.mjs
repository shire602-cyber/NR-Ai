/**
 * Classifier for Playwright `requestfailed` events in the e2e crawls.
 *
 * A request the browser cancels because the crawl navigated away (Chromium
 * `net::ERR_ABORTED`, Firefox `NS_BINDING_ABORTED`) is not an app failure, for
 * API calls as much as for assets. Connection refused, DNS, reset and so on
 * still count. HTTP 4xx/5xx are reported separately by the `response` handler.
 */
const ABORT_REASONS = new Set(["net::ERR_ABORTED", "NS_BINDING_ABORTED"]);

export function isIgnorableRequestFailure(errorText) {
  return ABORT_REASONS.has(String(errorText ?? "").trim());
}
