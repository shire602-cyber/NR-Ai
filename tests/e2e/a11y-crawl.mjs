#!/usr/bin/env node
/**
 * Accessibility + RTL crawl (R18-14, R18-01, R18-11).
 *
 *   BASE_URL=http://127.0.0.1:5000 node tests/e2e/a11y-crawl.mjs          # axe + keyboard crawl
 *   BASE_URL=http://127.0.0.1:5000 node tests/e2e/a11y-crawl.mjs --rtl    # Arabic/RTL layout assertions
 *   ... node tests/e2e/a11y-crawl.mjs --multi-company  # user with two companies (shell switcher)
 *
 * Default mode: registers a fresh synthetic customer, completes express
 * onboarding, then for every customer route runs axe-core (WCAG 2 A/AA) and a
 * keyboard Tab crawl. The run fails on any critical/serious axe violation or a
 * keyboard trap.
 *
 * --rtl mode: switches the UI to Arabic and, on 20 pages, asserts that the
 * sidebar sits on the right edge (left edge >= clientWidth - sidebarWidth - 1)
 * and that the main content does not intersect it.
 *
 * It also asserts the welcome tour appears at most once across the whole crawl
 * (R18-03).
 *
 * Environment:
 *   BASE_URL                 target app (default http://127.0.0.1:5000)
 *   A11Y_ALLOW_REMOTE=true   required to run against a non-local BASE_URL
 *                            (registers a synthetic customer there)
 *   A11Y_EMAIL/A11Y_PASSWORD sign in as an existing user instead of registering
 *   A11Y_ROUTES=/a,/b        override the route list
 *   A11Y_MULTI_COMPANY=true  same as --multi-company: the crawl user gets a second company, so the
 *                            shell company switcher (hidden for one-company users) is rendered
 *                            and audited (axe label-content-name-mismatch regression, D4)
 *   A11Y_VERBOSE=true        include node HTML + fix summaries in failures
 *   CHROMIUM_PATH            existing Chromium binary (else Playwright's own)
 *   AXE_CORE_PATH            path to axe.min.js when neither
 *                            @axe-core/playwright nor axe-core is resolvable
 *
 * Dependency: @axe-core/playwright (preferred) or axe-core. Run
 * `npm install --no-save @axe-core/playwright` if neither is installed.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { LAUNCH_ROUTES } from "./launch-routes.mjs";

// Wait until the page has settled instead of sleeping a fixed time: network quiet (when networkMs
// is set), no busy or loading regions, and content rendered. maxMs is the old fixed wait and the
// upper bound, so a page that never settles is checked after the same delay as before.
async function settlePage(page, { networkMs = 0, maxMs }) {
  const deadline = Date.now() + maxMs;
  const left = () => Math.max(1, deadline - Date.now());
  if (networkMs > 0) {
    await page
      .waitForLoadState("networkidle", { timeout: Math.min(networkMs, left()) })
      .catch(() => {});
  }
  await page
    .waitForFunction(
      () => {
        const content = document.querySelector("main") ?? document.body;
        return (
          content.innerText.trim() !== "" &&
          document.querySelector(
            '[aria-busy="true"], [data-testid*="skeleton"], [data-testid$="-loading"]'
          ) === null
        );
      },
      undefined,
      { timeout: left(), polling: 100 }
    )
    .catch(() => {});
}

async function finishExpressOnboarding(page) {
  const express = page.locator('[data-testid="onboarding-express"]');
  // The redirect to /onboarding can land after a fixed wait on a cold build.
  await express.waitFor({ timeout: 10000 }).catch(() => undefined);
  if (!(await express.count())) return;
  await express.click();
  // WP-B: onboarding is three screens; skip the starting point, then look around.
  const skip = page.locator('[data-testid="onboarding-skip"]');
  await skip.waitFor({ timeout: 10000 }).catch(() => undefined);
  if (await skip.count()) await skip.click();
  const explore = page.locator('[data-testid="onboarding-task-explore"]');
  await explore.waitFor({ timeout: 10000 }).catch(() => undefined);
  if (await explore.count()) {
    await Promise.all([
      page
        .waitForResponse(
          (res) =>
            res.request().method() === "POST" &&
            /\/onboarding\/complete$/.test(new URL(res.url()).pathname),
          { timeout: 15000 }
        )
        .catch(() => undefined),
      explore.click(),
    ]);
  }
}

const BASE = (process.env.BASE_URL || "http://127.0.0.1:5000").replace(/\/$/, "");
// Fable N1: browse in UAE time so a business date formatted as a browser-zone instant (a 30 Sep
// period end shown as 1 Oct) shows up here. Override with E2E_TIMEZONE.
const BROWSER_TIMEZONE = process.env.E2E_TIMEZONE || "Asia/Dubai";
const RTL_MODE = process.argv.includes("--rtl");
const MULTI_COMPANY =
  process.argv.includes("--multi-company") || process.env.A11Y_MULTI_COMPANY === "true";
const ALLOW_REMOTE = process.env.A11Y_ALLOW_REMOTE === "true";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ARTIFACT_DIR = path.join(__dirname, ".artifacts");

// The Reports "Advanced tools" workspace tabs are separate URLs that render different panels
// (F14), so each one is crawled in addition to the 22 launch routes.
const ADVANCED_REPORT_ROUTES = [
  "home",
  "suites",
  "comparisons",
  "automation",
  "delivery",
  "setup",
].map((workspace) => `/reports?workspace=${workspace}`);

const CUSTOMER_ROUTES = [...LAUNCH_ROUTES, ...ADVANCED_REPORT_ROUTES];

const ROUTES = process.env.A11Y_ROUTES
  ? process.env.A11Y_ROUTES.split(",").map((route) => route.trim())
  : CUSTOMER_ROUTES;

const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(BASE);
if (!isLocal && !ALLOW_REMOTE) {
  console.error(
    `Refusing to register a synthetic customer on ${BASE}. Set A11Y_ALLOW_REMOTE=true only for disposable targets.`
  );
  process.exit(2);
}

// WCAG 2.5.3 "label in name" is an experimental axe rule (off by default); the shell company
// switcher regressed it for multi-company users (D4), so the crawl always turns it on.
const EXTRA_AXE_RULES = { "label-content-name-mismatch": { enabled: true } };

async function loadAxe() {
  const require = createRequire(import.meta.url);
  try {
    const { AxeBuilder } = await import("@axe-core/playwright");
    return {
      run: async (page) =>
        new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
          .options({ rules: EXTRA_AXE_RULES })
          .analyze(),
    };
  } catch {
    /* fall through to bare axe-core */
  }
  let source = null;
  try {
    source = await readFile(require.resolve("axe-core/axe.min.js"), "utf8");
  } catch {
    if (process.env.AXE_CORE_PATH) source = await readFile(process.env.AXE_CORE_PATH, "utf8");
  }
  if (!source) {
    console.error(
      "DEP-REQUEST: @axe-core/playwright (or axe-core) is not installed. Run `npm install --no-save @axe-core/playwright`."
    );
    process.exit(2);
  }
  return {
    run: async (page) => {
      await page.evaluate(source);
      return page.evaluate(() =>
        // eslint-disable-next-line no-undef
        axe.run(document, {
          runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
          rules: EXTRA_AXE_RULES,
        })
      );
    },
  };
}

function cleanPath(url) {
  const parsed = new URL(url);
  return parsed.pathname;
}

let crawlEmail = "";

async function main() {
  await mkdir(ARTIFACT_DIR, { recursive: true });
  const axe = RTL_MODE ? null : await loadAxe();
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    timezoneId: BROWSER_TIMEZONE,
  });
  const page = await context.newPage();
  const failures = [];
  const report = {
    base: BASE,
    mode: RTL_MODE ? "rtl" : "a11y",
    multiCompany: MULTI_COMPANY,
    routes: {},
    tourOpenings: 0,
  };

  // Session hint so the app boots as a signed-in user without anonymous probes.
  await context.addInitScript(
    ([rtl]) => {
      try {
        localStorage.setItem("muhasib_auth_hint", "1");
        if (rtl)
          localStorage.setItem(
            "i18n-storage",
            JSON.stringify({ state: { locale: "ar" }, version: 0 })
          );
      } catch {
        /* storage blocked */
      }
    },
    [RTL_MODE]
  );

  if (process.env.A11Y_EMAIL && process.env.A11Y_PASSWORD) {
    const login = await page.request.post(`${BASE}/api/auth/login`, {
      data: { email: process.env.A11Y_EMAIL, password: process.env.A11Y_PASSWORD },
    });
    if (login.status() >= 300) throw new Error(`login failed: ${login.status()}`);
  } else {
    const email = `a11y-crawl+${Date.now()}@test.local`;
    crawlEmail = email;
    const reg = await page.request.post(`${BASE}/api/auth/register`, {
      data: {
        email,
        password: "Password123!",
        name: "A11y Crawl",
        companyName: "A11y Crawl Trading LLC",
      },
    });
    if (reg.status() !== 200 && reg.status() !== 201) {
      throw new Error(`register failed: ${reg.status()} ${(await reg.text()).slice(0, 200)}`);
    }
    // W5-E: registration returns no session; sign in (sets the auth cookies).
    await page.request.post(`${BASE}/api/auth/login`, {
      data: { email, password: "Password123!" },
    });
  }

  // Express onboarding so protected routes render instead of redirecting.
  await page.goto(`${BASE}/dashboard`);
  await finishExpressOnboarding(page);

  // Multi-company variant: once the first company is onboarded, a second one makes the shell
  // company switcher render (it is hidden for one-company users).
  if (MULTI_COMPANY) {
    // The Free plan allows one company per user (a launch-offer cost cap, X6b). A disposable local
    // database lets the crawl move its own company to a plan that allows more; a real target must
    // run with COST_CAPS_ENFORCEMENT=false or an existing multi-company user (A11Y_EMAIL).
    if (crawlEmail && process.env.DATABASE_URL && isLocal) {
      const { default: pg } = await import("pg");
      const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await db.connect();
      await db.query(
        `UPDATE subscriptions SET plan_id = 'professional', plan_name = 'Professional'
          WHERE company_id IN (SELECT cu.company_id FROM company_users cu
                                 JOIN users u ON u.id = cu.user_id WHERE u.email = $1)`,
        [crawlEmail]
      );
      await db.end();
    }
    // Created from the page (the browser's own fetch, as the UI does): Playwright's API request
    // context does not send Secure (__Host-) cookies over plain http, so against a local
    // production build its POST had no session or CSRF cookie and was refused.
    const created = await page.evaluate(async (base) => {
      const csrf = await (await fetch(`${base}/api/csrf-token`, { credentials: "include" })).json();
      const r = await fetch(`${base}/api/companies`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json", "X-CSRF-Token": csrf.csrfToken },
        body: JSON.stringify({ name: "A11y Second Trading LLC" }),
      });
      return { status: r.status, text: await r.text() };
    }, BASE);
    if (created.status >= 300) {
      throw new Error(`second company failed: ${created.status} ${created.text.slice(0, 200)}`);
    }
    // The new company may become the active one: onboard it too so protected routes render.
    await page.goto(`${BASE}/dashboard`);
    await finishExpressOnboarding(page);
    // Eleven unread notifications make the bell badge show "9+" (its accessible name must
    // contain that visible text; D4).
    await page.evaluate(async (base) => {
      const csrf = await (await fetch(`${base}/api/csrf-token`, { credentials: "include" })).json();
      for (let i = 0; i < 11; i += 1) {
        await fetch(`${base}/api/notifications`, {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json", "X-CSRF-Token": csrf.csrfToken },
          body: JSON.stringify({
            type: "system",
            title: `A11y seed ${i}`,
            message: "Synthetic notification",
          }),
        });
      }
    }, BASE);
  }

  let tourSeen = false;
  const countTour = async () => {
    const open = await page
      .locator('[role="dialog"]:has([data-testid="button-continue-onboarding"])')
      .count();
    if (open > 0 && !tourSeen) {
      report.tourOpenings += 1;
      tourSeen = true;
    } else if (open === 0) {
      tourSeen = false;
    }
    return open > 0;
  };

  const closeTour = async () => {
    if (await countTour()) {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(400);
    }
  };

  for (const route of ROUTES) {
    await page.goto(`${BASE}${route}`, { timeout: 45000 });
    await settlePage(page, { networkMs: 1800, maxMs: 1800 });
    await countTour();
    await closeTour();
    const entry = { finalPath: cleanPath(page.url()) };
    report.routes[route] = entry;
    if (MULTI_COMPANY && !RTL_MODE) {
      const switcher = await page
        .locator(
          '[data-testid="button-company-switcher"], [data-testid="button-company-switcher-compact"]'
        )
        .count();
      entry.companySwitcher = switcher;
      if (switcher === 0 && entry.finalPath !== "/login") {
        failures.push({ route, rule: "company-switcher-missing-for-multi-company-user" });
      }
    }

    if (RTL_MODE) {
      const layout = await page.evaluate(() => {
        const sidebar = document.querySelector('[data-slot="sidebar-container"]');
        const main = document.querySelector("#main-content");
        if (!sidebar || !main) return { missing: true };
        const s = sidebar.getBoundingClientRect();
        const m = main.getBoundingClientRect();
        const clientWidth = document.documentElement.clientWidth;
        return {
          dir: document.documentElement.dir,
          side: sidebar.closest("[data-side]")?.getAttribute("data-side") ?? null,
          sidebarLeft: s.left,
          sidebarRight: s.right,
          sidebarWidth: s.width,
          mainLeft: m.left,
          mainRight: m.right,
          clientWidth,
        };
      });
      entry.layout = layout;
      if (layout.missing) {
        failures.push({ route, rule: "rtl-shell-missing" });
        continue;
      }
      if (layout.dir !== "rtl") failures.push({ route, rule: "rtl-dir", layout });
      if (!(layout.sidebarLeft >= layout.clientWidth - layout.sidebarWidth - 1)) {
        failures.push({ route, rule: "rtl-sidebar-not-on-right", layout });
      }
      // main content must not intersect the sidebar
      if (layout.mainRight > layout.sidebarLeft + 1 && layout.mainLeft < layout.sidebarRight - 1) {
        failures.push({ route, rule: "rtl-main-overlaps-sidebar", layout });
      }
      continue;
    }

    // axe-core: critical and serious violations fail the run.
    const result = await axe.run(page);
    const blocking = result.violations.filter((violation) =>
      ["critical", "serious"].includes(violation.impact)
    );
    entry.axe = {
      total: result.violations.length,
      blocking: blocking.map((violation) => ({
        id: violation.id,
        impact: violation.impact,
        nodes: violation.nodes.length,
        target: violation.nodes[0]?.target,
      })),
    };
    for (const violation of blocking) {
      failures.push({
        route,
        rule: `axe:${violation.id}`,
        impact: violation.impact,
        nodes: violation.nodes.length,
        target: violation.nodes[0]?.target,
        ...(process.env.A11Y_VERBOSE === "true"
          ? {
              details: violation.nodes.map((node) => ({
                html: node.html.slice(0, 160),
                summary: (node.failureSummary ?? "").replace(/\s+/g, " ").slice(0, 200),
              })),
            }
          : {}),
      });
    }

    // keyboard-tab crawl: focus must move, start at the skip link and never trap.
    const stops = [];
    await page.evaluate(() => {
      (document.activeElement instanceof HTMLElement
        ? document.activeElement
        : document.body
      ).blur();
    });
    for (let i = 0; i < 60; i += 1) {
      await page.keyboard.press("Tab");
      const stop = await page.evaluate(() => {
        const el = document.activeElement;
        if (!el || el === document.body) return null;
        const name =
          el.getAttribute("aria-label") || el.textContent?.trim().slice(0, 40) || el.tagName;
        return `${el.tagName.toLowerCase()}|${name}`;
      });
      stops.push(stop);
    }
    const distinct = new Set(stops.filter(Boolean));
    entry.keyboard = { distinctStops: distinct.size, first: stops[0] };
    if (distinct.size < 3)
      failures.push({ route, rule: "keyboard-trap-or-no-focusables", stops: [...distinct] });
    if (route === ROUTES[0] && !/skip|تخط/i.test(stops[0] ?? "")) {
      failures.push({ route, rule: "skip-link-not-first-tab-stop", first: stops[0] });
    }
  }

  if (report.tourOpenings > 1) {
    failures.push({ rule: "tour-shown-more-than-once", openings: report.tourOpenings });
  }

  await browser.close();
  report.failures = failures;
  const out = path.join(
    ARTIFACT_DIR,
    `${RTL_MODE ? "a11y-rtl" : "a11y"}${MULTI_COMPANY ? "-multi" : ""}-last-run.json`
  );
  await writeFile(out, JSON.stringify(report, null, 2));

  console.log(
    `\n=== ${RTL_MODE ? "RTL layout" : "Accessibility"}${MULTI_COMPANY ? " (multi-company)" : ""} crawl: ${ROUTES.length} routes · ${failures.length} failure(s) · tour shown ${report.tourOpenings}x ===`
  );
  for (const failure of failures) console.log(JSON.stringify(failure));
  console.log(`Report: ${out}`);
  process.exit(failures.length > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
