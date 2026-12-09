import { useEffect, useRef } from "react";
import { MARKETING_BRAND } from "@shared/marketing-brand";
import { useI18n } from "@/lib/i18n";

/** The slice of an element the announcer touches (a real Element satisfies it). */
export interface AnnouncerElement {
  textContent: string | null;
  setAttribute(name: string, value: string): void;
  focus(options?: { preventScroll?: boolean }): void;
  querySelector?(selector: string): AnnouncerElement | null;
}

/** The slice of a Document the announcer touches, so a node test can pass a fake. */
export interface AnnouncerDocument {
  title: string;
  getElementById(id: string): AnnouncerElement | null;
}

export const ROUTE_MAIN_ID = "main-content";

/** "<heading> | <brand>", or the brand alone when the page has no heading text. */
export function buildRouteTitle(headingText: string | null | undefined, brand: string): string {
  const heading = (headingText ?? "").replace(/\s+/g, " ").trim();
  return heading ? `${heading} | ${brand}` : brand;
}

export interface RouteAnnouncement {
  title: string;
  focused: boolean;
}

/**
 * Name the page for the tab, history and screen readers (WCAG 2.4.2) and move focus into it
 * after an in-app navigation (WCAG 2.4.3). The first paint only sets the title: stealing focus
 * on load would skip the user past the skip link and the header.
 */
export function applyRouteAnnouncement(
  doc: AnnouncerDocument,
  brand: string,
  isFirstLoad: boolean
): RouteAnnouncement {
  const main = doc.getElementById(ROUTE_MAIN_ID);
  const heading = main?.querySelector?.("h1") ?? null;
  const title = buildRouteTitle(heading?.textContent, brand);
  doc.title = title;
  let focused = false;
  if (!isFirstLoad) {
    const target = heading ?? main;
    if (target) {
      // A heading is not focusable by default; -1 allows script focus without a tab stop.
      if (heading) heading.setAttribute("tabindex", "-1");
      target.focus({ preventScroll: true });
      focused = true;
    }
  }
  return { title, focused };
}

/** Pages are lazy: wait this long for an h1 to appear before settling for the brand alone. */
const HEADING_WAIT_MS = 3000;

/**
 * Call once in the signed-in shell with the per-route key. After each route change it sets
 * document.title from the page's h1 and focuses it; a locale switch re-applies the title.
 */
export function useRouteAnnouncer(pageKey: string): void {
  const locale = useI18n((s) => s.locale);
  const previousKey = useRef<string | null>(null);

  useEffect(() => {
    const brand = MARKETING_BRAND.name[locale];
    const isFirstLoad = previousKey.current === null;
    const routeChanged = previousKey.current !== pageKey;
    previousKey.current = pageKey;
    if (!routeChanged) {
      // Locale change on the same route: refresh the title only, never move focus.
      applyRouteAnnouncement(document, brand, true);
      return;
    }
    const main = document.getElementById(ROUTE_MAIN_ID);
    const settle = () => applyRouteAnnouncement(document, brand, isFirstLoad);
    if (!main || main.querySelector("h1")) {
      settle();
      return;
    }
    // The lazy page has not rendered its heading yet: wait for it, then announce once.
    let timer = 0;
    const observer = new MutationObserver(() => {
      if (!main.querySelector("h1")) return;
      cleanup();
      settle();
    });
    const cleanup = () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
    observer.observe(main, { childList: true, subtree: true });
    timer = window.setTimeout(() => {
      cleanup();
      settle();
    }, HEADING_WAIT_MS);
    return cleanup;
  }, [pageKey, locale]);
}
