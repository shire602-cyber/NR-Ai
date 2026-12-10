/* Ticked customer-launch browser E2E.
 *
 * Drives the running app as a real SaaS customer, not NR staff:
 *   1. checks public launch pages that ads will send buyers to
 *   2. registers a fresh customer account and completes express onboarding
 *   3. crawls launch-critical SaaS customer routes with no admin/firm role promotion
 *   4. posts customer-owned accounting artifacts: balanced journal, invoice, bank CSV import
 *   5. reruns mobile checks for invoices, receipts, banking, reports, and VAT
 *   6. verifies NR-only surfaces stay blocked, including WhatsApp and document chasing
 *
 * Env:
 *   BASE_URL (default http://127.0.0.1:5000)
 *   CUSTOMER_E2E_PUBLIC_ONLY=true to run the read-only public launch crawl
 *   CUSTOMER_E2E_ALLOW_REMOTE_MUTATION=true to allow full mode against a non-local URL
 *   CUSTOMER_E2E_ALLOW_REMOTE_WITHOUT_CLEANUP=true to permit a remote full run without cleanup
 *     credentials only when the target is already disposable
 *   CUSTOMER_E2E_CLEANUP_ADMIN_EMAIL / CUSTOMER_E2E_CLEANUP_ADMIN_PASS to soft-delete the
 *     created test company through existing admin APIs after full-mode checks
 *   CUSTOMER_E2E_CLEANUP_DELETE_USER=true to also delete the generated test user
 *   CHROMIUM_PATH (optional browser override)
 * Exit code 0 = every check passed. Screenshots and the last-run cleanup artifact land in
 * tests/e2e/.artifacts/.
 */
import fs from "node:fs";
import path from "node:path";
import { unsupportedStatementCopy } from "../helpers/statement-copy.mjs";
import { fileURLToPath } from "node:url";
import { chromium, request } from "playwright-core";
import { waitForRouteText } from "./lib/route-readiness.mjs";
import { isIgnorableRequestFailure } from "./lib/request-failure.mjs";
import { findBankFeedMention } from "./lib/bank-feed-claims.mjs";
import { dubaiToday } from "../helpers/dates.mjs";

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

const BASE = process.env.BASE_URL || "http://127.0.0.1:5000";
const PUBLIC_ONLY = process.env.CUSTOMER_E2E_PUBLIC_ONLY === "true";
const ALLOW_REMOTE_MUTATION = process.env.CUSTOMER_E2E_ALLOW_REMOTE_MUTATION === "true";
const ALLOW_REMOTE_WITHOUT_CLEANUP =
  process.env.CUSTOMER_E2E_ALLOW_REMOTE_WITHOUT_CLEANUP === "true";
const CLEANUP_ADMIN_EMAIL = process.env.CUSTOMER_E2E_CLEANUP_ADMIN_EMAIL;
const CLEANUP_ADMIN_PASS = process.env.CUSTOMER_E2E_CLEANUP_ADMIN_PASS;
const CLEANUP_DELETE_USER = process.env.CUSTOMER_E2E_CLEANUP_DELETE_USER === "true";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SHOT_DIR = path.join(__dirname, ".artifacts");
const RUN_ARTIFACT_PATH = path.join(SHOT_DIR, "customer-launch-last-run.json");

const LOCALIZED_HOMEPAGES = {
  "/en": {
    lang: "en",
    dir: "ltr",
    title: "From daily receipts to reviewed books.",
    includedEinvoicing: "Included on every plan. No separate e-invoicing subscription from us.",
    accreditedProvider: "E-invoices are exchanged through an accredited service provider",
  },
  "/ar": {
    lang: "ar",
    dir: "rtl",
    title: "من الإيصالات اليومية إلى دفاتر مُراجعة.",
    includedEinvoicing: "مشمولة في كل باقة، ولا نفرض اشتراكًا منفصلًا للفوترة الإلكترونية.",
    accreditedProvider: "تُتبادل الفواتير الإلكترونية عبر مزوّد خدمة معتمد",
  },
};

const STATEMENT_IMPORT_LOCALES = [
  {
    lang: "en",
    dir: "ltr",
    title: "Bank reconciliation",
    action: "Import statement",
    dialog: "Import Bank Statement",
  },
  {
    lang: "ar",
    dir: "rtl",
    title: "التسوية البنكية",
    action: "استيراد كشف",
    dialog: "استيراد كشف حساب البنك",
  },
];

const PUBLIC_ROUTES = [
  "/",
  ...Object.keys(LOCALIZED_HOMEPAGES),
  "/register",
  "/login",
  "/forgot-password",
  "/demo",
  "/trust",
  "/help",
  "/migration-guides",
  "/pricing",
  "/services",
  "/privacy",
  "/terms",
  "/cookies",
  "/en/product/bank-reconciliation",
  "/ar/product/bank-reconciliation",
];

// Bare marketing URLs that 301 to their language-prefixed page (client/src/components/marketing/
// phase/routes.ts, pinned by tests/unit/marketing-bare-routes.test.ts). Any other final URL fails.
const PUBLIC_REDIRECTS = { "/pricing": "/en/pricing", "/trust": "/en/trust" };

const CUSTOMER_ROUTES = [
  "/dashboard",
  "/invoices",
  "/receipts",
  "/bank-reconciliation",
  "/vat-filing",
  "/corporate-tax",
  "/reports",
  "/payment-chasing",
  "/contacts",
  "/integrations",
  "/document-vault",
  "/subscription",
];

const MOBILE_ROUTES = ["/invoices", "/receipts", "/bank-reconciliation", "/reports", "/vat-filing"];

const FORBIDDEN_ROUTES = [
  "/whatsapp",
  "/document-chasing",
  "/firm/document-chasing",
  "/firm/comms",
  "/firm/clients",
  "/firm/value-ops",
  "/admin",
  "/admin/dashboard",
];

const FORBIDDEN_API_STATUS_PATHS = [
  "/api/integrations/whatsapp/status",
  "/api/whatsapp/status",
  "/api/firm/clients",
  "/api/firm/comms/log",
  "/api/firm/value-ops",
  "/api/admin/integration-status",
];

const FAIL_TEXT = /something went wrong|an error occurred|failed to load|unexpected error/i;
const PRIVATE_TEXT = /WhatsApp|Document Chasing|Firm Command|NR Accountant|Value Ops/i;
const PUBLIC_UNSUPPORTED_CLAIMS =
  /SOC 2 Type II|FTA[-\s]?registered|FTA[-\s]?native|FTA Accredited|FTA VAT 201 filing|VAT 201 filing|Pre-filed|FTA · Live|bank-grade|bank-level|direct EmaraTax|VAT-compliant|UAE-compliant|No manual entry|Let AI Do the Rest|all data automatically|reports generated automatically|Untouched|Connect Your Bank|Securely link your.*bank account|via encrypted feeds|UAE bank\s+feeds|Photo, email forward, or bank\s+feed|sync a bank line|Trusted by 500\+ UAE businesses|Join 500\+ UAE businesses|500\+ UAE businesses|hundreds of UAE businesses|UAE businesses on Ticked|In VAT filed last quarter|AI categorisation accuracy|AI categorization accuracy|99(?:\.8)?%|99%\+|95%\+|50,000\+|25\+\s*hours|20\+\s*hours|filings meet every regulatory requirement/i;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

async function resolveExecutablePath() {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  try {
    return chromium.executablePath();
  } catch {
    return undefined;
  }
}

function cleanPath(url) {
  return url.replace(BASE, "").split("?")[0];
}

function isExpectedAnonymousAuthFailure(response) {
  const status = response.status();
  return response.url().includes("/api/auth/refresh") && (status === 400 || status === 401);
}

function isLocalBaseUrl() {
  try {
    const url = new URL(BASE);
    return LOCAL_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

function assertFullModeMayMutate() {
  if (PUBLIC_ONLY || isLocalBaseUrl()) return;
  if (!ALLOW_REMOTE_MUTATION) {
    throw new Error(
      [
        "Refusing to run full customer E2E against a non-local BASE_URL.",
        "This script registers a customer and creates accounting records.",
        "Use CUSTOMER_E2E_PUBLIC_ONLY=true for a read-only public launch crawl,",
        "or run against staging/local. Set CUSTOMER_E2E_ALLOW_REMOTE_MUTATION=true only for an approved disposable target.",
      ].join(" ")
    );
  }
  if (cleanupConfigured() || ALLOW_REMOTE_WITHOUT_CLEANUP) return;
  throw new Error(
    [
      "Refusing to run full customer E2E against a non-local BASE_URL without cleanup credentials.",
      "This script registers a customer and creates accounting records.",
      "Set CUSTOMER_E2E_CLEANUP_ADMIN_EMAIL and CUSTOMER_E2E_CLEANUP_ADMIN_PASS so the generated company/user can be removed,",
      "or set CUSTOMER_E2E_ALLOW_REMOTE_WITHOUT_CLEANUP=true only for an already-disposable target.",
    ].join(" ")
  );
}

function cleanupConfigured() {
  return Boolean(CLEANUP_ADMIN_EMAIL && CLEANUP_ADMIN_PASS);
}

async function writeRunArtifact(runState) {
  await fs.promises.writeFile(RUN_ARTIFACT_PATH, JSON.stringify(runState, null, 2));
}

async function cleanupCreatedCustomer(runState) {
  if (PUBLIC_ONLY) return { status: "skipped", reason: "public-only mode" };
  if (!runState.companyId && !runState.userId) {
    return { status: "skipped", reason: "no created company/user IDs captured" };
  }
  if (!cleanupConfigured()) {
    return {
      status: "skipped",
      reason: "CUSTOMER_E2E_CLEANUP_ADMIN_EMAIL/PASS not set",
      artifact: RUN_ARTIFACT_PATH,
    };
  }

  const loginContext = await request.newContext({ baseURL: BASE });
  let adminContext;
  try {
    const login = await loginContext.post("/api/auth/login", {
      data: {
        email: CLEANUP_ADMIN_EMAIL,
        password: CLEANUP_ADMIN_PASS,
      },
    });
    if (login.status() >= 300) {
      return {
        status: "failed",
        stage: "admin-login",
        detail: `status ${login.status()}: ${(await login.text()).slice(0, 200)}`,
      };
    }

    const loginBody = await login.json().catch(() => ({}));
    const token = loginBody?.token || loginBody?.accessToken;
    if (!token) {
      return { status: "failed", stage: "admin-login", detail: "missing bearer token" };
    }

    adminContext = await request.newContext({
      baseURL: BASE,
      extraHTTPHeaders: { Authorization: `Bearer ${token}` },
    });

    const results = [];
    if (runState.companyId) {
      const companyDelete = await adminContext.delete(`/api/admin/clients/${runState.companyId}`);
      results.push({
        target: "company",
        id: runState.companyId,
        status: companyDelete.status(),
        body: (await companyDelete.text().catch(() => "")).slice(0, 200),
      });
    }

    if (runState.userId) {
      if (CLEANUP_DELETE_USER) {
        const userDelete = await adminContext.delete(`/api/admin/users/${runState.userId}`);
        results.push({
          target: "user",
          id: runState.userId,
          status: userDelete.status(),
          body: (await userDelete.text().catch(() => "")).slice(0, 200),
        });
      } else {
        results.push({
          target: "user",
          id: runState.userId,
          status: "skipped",
          body: "Set CUSTOMER_E2E_CLEANUP_DELETE_USER=true to delete the generated user.",
        });
      }
    }

    const failed = results.filter(
      (result) => typeof result.status === "number" && result.status >= 300 && result.status !== 404
    );
    return { status: failed.length ? "failed" : "completed", results };
  } finally {
    await adminContext?.dispose().catch(() => undefined);
    await loginContext.dispose().catch(() => undefined);
  }
}

async function main() {
  assertFullModeMayMutate();
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const browser = await chromium.launch({
    executablePath: await resolveExecutablePath(),
    args: ["--no-sandbox"],
  });
  const ctx = await browser.newContext({
    locale: "en-AE",
    viewport: { width: 1440, height: 900 },
  });
  const page = await ctx.newPage();

  const failures = [];
  let routeErrors = [];
  let apiFailures = [];
  let signedIn = false;
  const runState = {
    baseUrl: BASE,
    publicOnly: PUBLIC_ONLY,
    startedAt: new Date().toISOString(),
    email: null,
    userId: null,
    companyId: null,
    companyName: null,
    cleanup: { status: "not_attempted" },
  };

  page.on("pageerror", (e) => routeErrors.push(`JS: ${e.message.slice(0, 200)}`));
  page.on("console", (event) => {
    if (event.type() !== "error") return;
    const message = event.text();
    // The response listener records HTTP failures and handles anonymous refresh.
    if (!message.startsWith("Failed to load resource: the server responded with a status")) {
      routeErrors.push(`Console: ${message.slice(0, 200)}`);
    }
  });
  page.on("requestfailed", (failed) => {
    const reason = failed.failure()?.errorText;
    if (failed.url().startsWith(BASE) && !isIgnorableRequestFailure(reason)) {
      routeErrors.push(`Network: ${failed.method()} ${cleanPath(failed.url())} (${reason})`);
    }
  });
  page.on("response", (r) => {
    const url = r.url();
    if (!url.startsWith(BASE) || r.status() < 400) return;
    if (!signedIn && isExpectedAnonymousAuthFailure(r)) return;
    const route = cleanPath(url);
    const failure = `${r.request().method()} ${route} -> ${r.status()}`;
    if (route.startsWith("/api/")) apiFailures.push(failure);
    else routeErrors.push(failure);
  });

  const fail = async (name, detail) => {
    failures.push({ name, ...detail });
    try {
      await page.screenshot({
        path: path.join(SHOT_DIR, `${name.replace(/[^a-z0-9-]+/gi, "_")}.png`),
      });
    } catch {
      /* page may be gone */
    }
  };

  async function crawlRoute(route, options = {}) {
    routeErrors = [];
    apiFailures = [];
    const response = await page.goto(`${BASE}${route}`, { timeout: 45000 });
    if (options.renderedData) {
      await options.renderedData.waitFor({ timeout: 15000 });
    } else {
      await page
        .waitForFunction(() => document.body.innerText.trim().length >= 40, undefined, {
          timeout: 15000,
        })
        .catch(() => undefined);
      await settlePage(page, { networkMs: options.waitMs ?? 1700, maxMs: options.waitMs ?? 1700 });
    }
    const bodyText = await waitForRouteText(page, "body");
    const finalUrl = cleanPath(page.url());
    const failText = bodyText.match(FAIL_TEXT)?.[0] ?? null;
    const blank = bodyText.trim().length < 40;
    const notFound = (await page.getByTestId("page-not-found").count()) > 0;
    const locale = signedIn
      ? await page.locator("html").evaluate((html) => ({ lang: html.lang, dir: html.dir }))
      : null;
    const expectedLocale = options.locale ?? "en";
    const expectedDirection = expectedLocale === "ar" ? "rtl" : "ltr";
    const wrongLocale =
      locale && (locale.lang !== expectedLocale || locale.dir !== expectedDirection);
    const expectedUrl = options.finalUrl ?? route;
    const redirected = options.expectPrefix
      ? !finalUrl.startsWith(expectedUrl)
      : finalUrl !== expectedUrl;
    if (
      !response?.ok() ||
      routeErrors.length ||
      apiFailures.length ||
      failText ||
      blank ||
      notFound ||
      wrongLocale ||
      redirected
    ) {
      await fail(`route ${route}`, {
        documentStatus: response?.status(),
        finalUrl: redirected ? finalUrl : undefined,
        failText,
        blank: blank || undefined,
        notFound: notFound || undefined,
        locale: wrongLocale ? locale : undefined,
        js: routeErrors.slice(0, 3),
        api: [...new Set(apiFailures)].slice(0, 5),
      });
    }
    return bodyText;
  }

  async function crawlMobileRoute(route) {
    await page.setViewportSize({ width: 390, height: 844 });
    await crawlRoute(route, { expectPrefix: true, waitMs: 1900 });
    const overflow = await page.evaluate(() => {
      const doc = document.documentElement;
      const body = document.body;
      const scrollWidth = Math.max(doc.scrollWidth, body?.scrollWidth ?? 0);
      const clientWidth = Math.max(doc.clientWidth, window.innerWidth);
      return {
        clientWidth,
        scrollWidth,
        overflowing: scrollWidth > clientWidth + 8,
      };
    });
    if (overflow.overflowing) {
      await fail(`mobile overflow ${route}`, overflow);
    }
  }

  // Public launch surface: these are the routes ads and prospects will hit first.
  for (const route of PUBLIC_ROUTES) {
    const bodyText = await crawlRoute(route, { finalUrl: PUBLIC_REDIRECTS[route] });
    const homepage = LOCALIZED_HOMEPAGES[route];
    if (homepage) {
      const actual = await page.locator("html").evaluate((html) => ({
        lang: html.lang,
        dir: html.dir,
        title: html.querySelector("h1")?.textContent,
      }));
      if (
        actual.lang !== homepage.lang ||
        actual.dir !== homepage.dir ||
        actual.title !== homepage.title
      ) {
        await fail(`localized homepage ${route}`, { expected: homepage, actual });
      }
      try {
        await page.getByText(homepage.includedEinvoicing, { exact: true }).waitFor();
        await page
          .locator("#e-invoicing-deadlines")
          .getByText(homepage.accreditedProvider)
          .waitFor();
      } catch (error) {
        await fail(`localized e-invoicing copy ${route}`, { detail: String(error) });
      }
    }
    const unsupportedClaim =
      bodyText.match(PUBLIC_UNSUPPORTED_CLAIMS)?.[0] ??
      bodyText.match(unsupportedStatementCopy)?.[0] ??
      findBankFeedMention(bodyText);
    if (unsupportedClaim) {
      await fail(`public claim ${route}`, { unsupportedClaim });
    }

    if (homepage || route === "/") {
      const question =
        /^\s*(?:How do I reconcile my bank statement\?|كيف أطابق كشف حسابي البنكي؟)\s*$/;
      const summary = page.locator("summary").filter({ hasText: question });
      try {
        await summary.click();
        const answer = summary.locator("..").locator("p").filter({ hasText: "CSV" });
        await answer.waitFor();
        const copy = await summary.locator("..").innerText();
        if (!/\bCSV\b/i.test(copy) || findBankFeedMention(copy)) {
          await fail(`banking FAQ ${route}`, { copy });
        }
      } catch (error) {
        await fail(`banking FAQ ${route}`, { detail: String(error) });
      }
    }
    if (route.endsWith("/product/bank-reconciliation") && !/\bCSV\b/i.test(bodyText)) {
      await fail(`bank reconciliation guidance ${route}`, { detail: "CSV instructions missing" });
    }

    if (route === "/demo") {
      const toggle = page.getByTestId("button-language-toggle");
      const initialLang = await page.locator("html").getAttribute("lang");
      const labels = { en: "Banking", ar: "الخدمات البنكية" };
      const otherLang = initialLang === "ar" ? "en" : "ar";
      try {
        for (const lang of [initialLang, otherLang]) {
          if ((await page.locator("html").getAttribute("lang")) !== lang) await toggle.click();
          await page
            .locator(`html[lang="${lang}"][dir="${lang === "ar" ? "rtl" : "ltr"}"]`)
            .waitFor();
          const label = labels[lang];
          await page.getByRole("tab", { name: label, exact: true }).click();
          const banking = page.getByRole("tabpanel", { name: label, exact: true });
          await banking.getByText("ADCB BANK CHARGE", { exact: true }).waitFor();
          const copy = await banking.innerText();
          const unsupportedClaim = findBankFeedMention(copy);
          const csvOnly = /\bCSV\b/i.test(copy);
          if (!csvOnly || unsupportedClaim || routeErrors.length || apiFailures.length) {
            await fail(`public demo banking ${lang}`, {
              csvOnly,
              unsupportedClaim,
              js: routeErrors,
              api: apiFailures,
            });
          }
        }
      } catch (error) {
        await fail("public demo banking", { detail: String(error) });
      } finally {
        if ((await page.locator("html").getAttribute("lang")) !== initialLang) await toggle.click();
      }
    }
  }

  await crawlRoute("/en/product/vat");
  try {
    await page.getByRole("heading", { level: 1, name: "VAT 201", exact: true }).waitFor();
    await page.locator('header a[hreflang="ar"]').click();
    await page.waitForURL((url) => url.pathname === "/ar/product/vat");
    await page.getByRole("heading", { level: 1, name: "إقرار VAT 201", exact: true }).waitFor();
    await page.waitForFunction(() => document.documentElement.dir === "rtl");
  } catch (error) {
    await fail("VAT product language switch", { detail: String(error), url: page.url() });
  }

  // Keep public-only runs read-only even if client-side validation regresses.
  const callbackApi = "**/api/marketing/demo-request";
  let callbackAttempted = false;
  await page.route(callbackApi, (route) => {
    callbackAttempted = true;
    return route.abort();
  });
  for (const [locale, message] of [
    ["en", "Enter a valid phone number with at least 7 digits."],
    ["ar", "أدخل رقم هاتف صالحًا يتكوّن من ٧ أرقام على الأقل."],
  ]) {
    const route = `/${locale}/book-a-demo`;
    await crawlRoute(route);
    try {
      await page.locator('[name="name"]').fill("Local launch check");
      await page.locator('[name="email"]').fill("qa@example.com");
      const phone = page.locator('[name="phone"]');
      await phone.fill(locale === "ar" ? "٠٥٠-١٢٣" : "050-123");
      await page.locator('form button[type="submit"]').click();
      await page.getByRole("alert").filter({ hasText: message }).waitFor();
      if (
        callbackAttempted ||
        (await phone.getAttribute("aria-invalid")) !== "true" ||
        (await phone.getAttribute("aria-describedby")) !== "callback-phone-error" ||
        (await page.locator('form [role="status"]').innerText()).trim() !== ""
      ) {
        await fail(`callback phone validation ${locale}`, { callbackAttempted });
      }
    } catch (error) {
      await fail(`callback phone validation ${locale}`, { detail: String(error) });
    }
  }
  await page.unroute(callbackApi);

  if (PUBLIC_ONLY) {
    await browser.close();
    console.log(
      `\n=== Customer launch public E2E: ${PUBLIC_ROUTES.length} public routes · ${failures.length} failure(s) ===`
    );
    for (const f of failures) console.log(JSON.stringify(f));
    if (failures.length > 0) {
      console.log(`Screenshots: ${SHOT_DIR}`);
      process.exit(1);
    }
    console.log("All public customer-launch checks passed.");
    return;
  }

  // Fresh SaaS customer registration. No direct database promotion is used in
  // this script: it must reflect what a buyer can do from the product surface.
  const email = `customer-e2e+${Date.now()}@test.local`;
  const password = "Password123!";
  const reg = await page.request.post(`${BASE}/api/auth/register`, {
    data: {
      email,
      password,
      name: "Launch QA Customer",
      companyName: "Launch QA Trading LLC",
    },
  });
  if (reg.status() !== 200 && reg.status() !== 201) {
    await fail("register", {
      detail: `status ${reg.status()}: ${(await reg.text()).slice(0, 200)}`,
    });
    throw new Error(`register failed: ${reg.status()}`);
  }
  // Registration returns no session. Use the sign-in form so the browser gets
  // the same session cookies and client state as a customer.
  await page.goto(`${BASE}/login`);
  const loginForm = page.locator("form");
  const loginEmail = loginForm.getByTestId("input-email");
  await loginEmail.waitFor();
  // The preceding Arabic marketing checks may leave Arabic selected.
  const switchToEnglish = page.getByRole("button", { name: "English", exact: true });
  if (await switchToEnglish.isVisible()) await switchToEnglish.click();
  await page.waitForFunction(
    () => document.documentElement.lang === "en" && document.documentElement.dir === "ltr"
  );
  await loginEmail.fill(email);
  await loginForm.getByTestId("input-password").fill(password);
  const [loginRes] = await Promise.all([
    page.waitForResponse(
      (response) =>
        cleanPath(response.url()) === "/api/auth/login" && response.request().method() === "POST"
    ),
    loginForm.getByTestId("button-login").click(),
  ]);
  if (!loginRes.ok()) throw new Error(`customer login failed: ${loginRes.status()}`);
  const { user } = await loginRes.json();
  runState.email = email;
  runState.userId = user?.id ?? null;
  await writeRunArtifact(runState);
  await page.waitForURL((url) => url.pathname === "/onboarding");
  signedIn = true;

  // Send authenticated fixture requests through the browser that signed in,
  // including Secure cookies on local loopback and the normal CSRF header.
  const customerApi = (apiPath, { method = "GET", data, csrfToken } = {}) =>
    page.evaluate(
      async ({ apiPath, method, data, csrfToken }) => {
        const response = await fetch(apiPath, {
          method,
          headers: {
            ...(data !== undefined ? { "Content-Type": "application/json" } : {}),
            ...(csrfToken ? { "X-CSRF-Token": csrfToken } : {}),
          },
          body: data === undefined ? undefined : JSON.stringify(data),
        });
        const body = await response.json().catch(() => null);
        return { status: response.status, body };
      },
      { apiPath, method, data, csrfToken }
    );

  await page.getByTestId("onboarding-express").click();
  // The fresh company goes through all three onboarding screens before the crawl.
  await page.getByTestId("onboarding-skip").click();
  await page.getByTestId("onboarding-task-explore").click();
  await page.waitForURL((url) => url.pathname === "/dashboard");

  const csrf = await customerApi("/api/csrf-token");
  const companies = await customerApi("/api/companies");
  const csrfToken = csrf.body?.csrfToken;
  if (csrf.status !== 200 || !csrfToken) {
    throw new Error(`customer CSRF token unavailable: ${csrf.status}`);
  }
  const [company] = Array.isArray(companies.body) ? companies.body : [];
  if (companies.status !== 200 || !company?.id) {
    throw new Error(`registered customer has no accessible company: ${companies.status}`);
  }
  const companyId = company.id;
  runState.companyId = companyId;
  runState.companyName = company.name ?? null;
  await writeRunArtifact(runState);

  // Customer SaaS route crawl. This excludes every admin and NR firm route.
  for (const route of CUSTOMER_ROUTES) {
    await crawlRoute(route, { expectPrefix: true });
  }

  // Mobile launch QA: the routes most likely to be opened from ads, email, or
  // on-the-go bookkeeping must render without document-level horizontal scroll.
  for (const route of MOBILE_ROUTES) {
    await crawlMobileRoute(route);
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  {
    // Core bookkeeping: balanced journal posts through the same customer API used by the UI.
    try {
      const { status, body: accounts } = await customerApi(`/api/companies/${companyId}/accounts`);
      if (status !== 200 || !Array.isArray(accounts)) {
        throw new Error(`accounts unavailable: ${status}`);
      }
      const debitAccount = accounts.find((a) => a.type === "expense") ?? accounts[0];
      const creditAccount = accounts.find((a) => a.type === "asset") ?? accounts[1];
      const memo = `Customer E2E balanced entry ${Date.now()}`;
      const entryRes = await customerApi(`/api/companies/${companyId}/journal`, {
        method: "POST",
        csrfToken,
        data: {
          date: dubaiToday(),
          memo,
          lines: [
            { accountId: debitAccount.id, debit: 150, credit: 0 },
            { accountId: creditAccount.id, debit: 0, credit: 150 },
          ],
        },
      });
      if (entryRes.status >= 300) {
        await fail("customer-journal create", {
          detail: `status ${entryRes.status}: ${JSON.stringify(entryRes.body).slice(0, 200)}`,
        });
      } else {
        await crawlRoute("/journal", {
          expectPrefix: true,
          renderedData: page.locator("main").getByText(memo, { exact: true }),
        });
      }
    } catch (e) {
      await fail("customer-journal", { crash: e.message.slice(0, 150) });
    }

    // Invoice creation: proves the launch invoice surface can create and render customer data.
    try {
      const customerName = "Launch QA Buyer LLC";
      const invoiceRes = await customerApi(`/api/companies/${companyId}/invoices`, {
        method: "POST",
        csrfToken,
        data: {
          customerName,
          date: dubaiToday(),
          currency: "AED",
          lines: [
            { description: "Launch QA services", quantity: 1, unitPrice: 1000, vatRate: 0.05 },
          ],
        },
      });
      if (invoiceRes.status >= 300) {
        await fail("customer-invoice create", {
          detail: `status ${invoiceRes.status}: ${JSON.stringify(invoiceRes.body).slice(0, 200)}`,
        });
      } else {
        const invoiceId = invoiceRes.body?.id;
        if (!invoiceId) throw new Error("created invoice is missing its ID");
        await crawlRoute("/invoices", {
          expectPrefix: true,
          renderedData: page
            .getByTestId(`invoice-row-${invoiceId}`)
            .getByText(customerName, { exact: true }),
        });
      }
    } catch (e) {
      await fail("customer-invoice", { crash: e.message.slice(0, 150) });
    }

    // Bank import uses a representative CSV.
    try {
      const connRes = await page.request.post(
        `${BASE}/api/companies/${companyId}/bank-connections`,
        {
          headers: { "x-csrf-token": csrfToken ?? "" },
          data: {
            bankName: "Emirates NBD",
            accountName: "Current AED",
          },
        }
      );
      if (connRes.status() >= 300) {
        await fail("customer-statement association", {
          detail: `status ${connRes.status()}: ${(await connRes.text()).slice(0, 200)}`,
        });
      } else {
        const conn = await connRes.json();
        const csv = [
          "date,description,amount,reference",
          "2026-06-01,Customer payment Pearl Trading,5250.00,RCPT-77",
          "2026-06-02,DEWA utility bill,-820.50,DEWA-9",
        ].join("\n");
        const importRes = await customerApi(
          `/api/companies/${companyId}/bank-connections/${conn.id}/import`,
          { method: "POST", csrfToken, data: { csvContent: csv } }
        );
        const result = importRes.body;
        if (importRes.status >= 300 || (result?.imported ?? result?.count ?? 0) < 2) {
          await fail("customer-bank import", {
            detail: `status ${importRes.status}: ${JSON.stringify(result).slice(0, 160)}`,
          });
        }
      }
    } catch (e) {
      await fail("customer-bank", { crash: e.message.slice(0, 150) });
    }

    FORBIDDEN_API_STATUS_PATHS.push(
      `/api/companies/${companyId}/document-requirements`,
      `/api/companies/${companyId}/document-chases/queue`
    );
  }

  // Customer must not see NR/admin/WhatsApp/document-chasing surfaces even by guessing URLs.
  for (const route of FORBIDDEN_ROUTES) {
    routeErrors = [];
    apiFailures = [];
    await page.goto(`${BASE}${route}`, { timeout: 45000 });
    await settlePage(page, { networkMs: 1200, maxMs: 1200 });
    const finalUrl = cleanPath(page.url());
    const bodyText = await page
      .locator("body")
      .innerText()
      .catch(() => "");
    if (finalUrl.startsWith(route) && PRIVATE_TEXT.test(bodyText)) {
      await fail(`forbidden route ${route}`, {
        detail: "private route rendered for SaaS customer",
        finalUrl,
      });
    }
  }

  for (const apiPath of FORBIDDEN_API_STATUS_PATHS) {
    const { status } = await customerApi(apiPath);
    if (status !== 403) {
      await fail(`forbidden api ${apiPath}`, {
        detail: `expected 403 for a signed-in customer, got ${status}`,
      });
    }
  }

  // A stale provider response must never replace the CSV workflow or trigger a request to
  // any retired endpoint. Intercept those requests locally.
  await page.route("**/api/bank/providers", (route) =>
    route.fulfill({
      json: {
        isConfigured: true,
        providers: ["wio"],
        statuses: [
          { id: "wio", label: "Configured test provider", configured: true, status: "live" },
        ],
        redirectUris: [new URL("/bank-feeds/callback", BASE).href],
      },
    })
  );
  const providerMutations = [];
  await page.route(
    /\/api\/(?:companies\/[^/]+\/bank-connections\/(?:connect|callback)|bank-connections\/[^/]+\/sync)$/,
    async (route) => {
      providerMutations.push(new URL(route.request().url()).pathname);
      await route.abort();
    }
  );

  for (const { lang, dir, title, action, dialog } of STATEMENT_IMPORT_LOCALES) {
    const label = `signed-in statement import ${lang}`;
    try {
      if (lang === "ar") {
        await page.getByTestId("button-language-toggle").click();
        await page.locator(`html[lang="${lang}"][dir="${dir}"]`).waitFor();
      }
      const heading = page.getByRole("heading", { level: 1, name: title, exact: true });
      const bodyText = await crawlRoute("/bank-reconciliation", {
        locale: lang,
        renderedData: heading,
      });
      const mention = findBankFeedMention(bodyText);
      if (!(await heading.isVisible()) || !/\bCSV\b/.test(bodyText) || mention) {
        await fail(label, {
          heading: await heading.isVisible(),
          mention,
          csv: /\bCSV\b/.test(bodyText),
        });
      }

      const importAction = page.getByTestId("button-import-transactions");
      if ((await importAction.innerText()).trim() !== action) {
        await fail(`${label} action`, { expected: action, actual: await importAction.innerText() });
      }
      await importAction.click();
      const importDialog = page.getByRole("dialog", { name: dialog, exact: true });
      await importDialog.getByTestId("select-import-bank-account").waitFor();
      const dialogMention = findBankFeedMention(await importDialog.innerText());
      if (dialogMention || routeErrors.length || apiFailures.length) {
        await fail(`${label} dialog`, {
          mention: dialogMention,
          js: routeErrors,
          api: apiFailures,
        });
      }
      await page.keyboard.press("Escape");
      await importDialog.waitFor({ state: "hidden" });

      await page.goto(`${BASE}/bank-feeds`);
      await page.waitForURL(
        (url) => url.pathname === "/bank-reconciliation" && url.searchParams.get("import") === "1"
      );
      await importDialog.getByTestId("select-import-bank-account").waitFor();
      if (routeErrors.length || apiFailures.length) {
        await fail(`${label} legacy entry`, { js: routeErrors, api: apiFailures });
      }
      await page.keyboard.press("Escape");
      await importDialog.waitFor({ state: "hidden" });
    } catch (error) {
      await fail(label, { detail: String(error) });
    }
  }
  if (providerMutations.length) {
    await fail("signed-in statement import requested a provider mutation", { providerMutations });
  }

  runState.finishedAt = new Date().toISOString();
  runState.cleanup = await cleanupCreatedCustomer(runState);
  await writeRunArtifact(runState);
  if (runState.cleanup.status === "failed") {
    await fail("customer-e2e-cleanup", {
      detail: JSON.stringify(runState.cleanup).slice(0, 400),
      artifact: RUN_ARTIFACT_PATH,
    });
  }

  await browser.close();

  console.log(
    `\n=== Customer launch E2E: ${PUBLIC_ROUTES.length} public + ${CUSTOMER_ROUTES.length} SaaS + ${MOBILE_ROUTES.length} mobile routes + ${STATEMENT_IMPORT_LOCALES.length} signed-in banking locales · ${failures.length} failure(s) ===`
  );
  for (const f of failures) console.log(JSON.stringify(f));
  if (failures.length > 0) {
    console.log(`Screenshots: ${SHOT_DIR}`);
    process.exit(1);
  }
  console.log("All customer-launch checks passed.");
}

main().catch((e) => {
  console.error("FATAL", e);
  process.exit(1);
});
