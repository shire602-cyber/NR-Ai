/**
 * T-118 guard. This is a source check because the property ("every raw fetch with a mutating
 * method either carries a CSRF token or targets a server-exempt public endpoint") spans ~150
 * client files and cannot be exercised by rendering them all. A file that calls fetch( with
 * POST/PUT/PATCH/DELETE must use withCsrfHeader / X-CSRF-Token / vaultHeaders, or be listed
 * below with the reason the server exempts it (server/middleware/csrf.ts CSRF_BEARER_EXEMPT).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(process.cwd(), "client/src");

const EXEMPT_PUBLIC_ENDPOINTS = new Set([
  "components/auth/LoginForm.tsx", // /api/auth/login
  "components/auth/RegisterForm.tsx", // /api/auth/register, /api/auth/login
  "components/auth/VerifyEmailState.tsx", // /api/auth/verify-email
  "components/ErrorBoundary.tsx", // /api/client-errors
  "pages/CustomerPortal.tsx", // /api/portal/<64-hex token>/...
  "pages/EInvoicingApprove.tsx", // /api/portal/einvoicing-approve/<token>/done
  "pages/ForgotPassword.tsx", // /api/auth/forgot-password
  "pages/Login.tsx", // /api/auth/mfa/verify-login
  "pages/PublicInvoiceView.tsx", // /api/portal/public-invoices/<token>/pay
  "pages/ResetPassword.tsx", // /api/auth/reset-password
  "lib/receipt-split.ts", // builds a request descriptor; the caller sends it through apiRequest
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

describe("raw mutating fetch calls carry a CSRF token", () => {
  it("has no unlisted raw fetch with a cookie-session mutation and no CSRF helper", () => {
    const offenders: string[] = [];
    for (const file of walk(root)) {
      const rel = relative(root, file).replace(/\\/g, "/");
      const src = readFileSync(file, "utf8");
      if (!/\bfetch\(/.test(src)) continue;
      if (!/method:\s*["'](POST|PUT|PATCH|DELETE)["']/.test(src)) continue;
      if (/withCsrfHeader|x-csrf-token|vaultHeaders/i.test(src)) continue;
      if (EXEMPT_PUBLIC_ENDPOINTS.has(rel)) continue;
      offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  }, 30_000);
});
