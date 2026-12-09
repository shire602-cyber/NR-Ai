#!/usr/bin/env -S npx tsx
// Marks one user's email verified, for manual onboarding when no email provider is configured
// (T-519). Same effect as server/services/security/email-verification.ts: email_verified = true
// and email_verified_at = now. Idempotent: an already verified account is left unchanged.
//
// Default: READ ONLY (prints id, email_verified, email_verified_at, created_at). Changing
// anything needs --set and --confirm repeating the email.
//
// Usage:
//   DATABASE_URL=... npx tsx scripts/ops/verify-user.ts --email <email>
//   DATABASE_URL=... npx tsx scripts/ops/verify-user.ts --email <email> --set --confirm <email>
//
// The account must already exist (the user self-registers first); no user or password is
// created and no secret is printed. See docs/release/PLATFORM-OWNER.md.
import { parseVerifyUserArgs, readUserState, setUserVerified } from "./verify-user-lib";

const parsed = parseVerifyUserArgs(process.argv.slice(2));
if (!parsed.ok) {
  console.error(parsed.error);
  process.exit(2);
}
if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(2);
}
const { args } = parsed;
const { closePool } = await import("../../server/db");

try {
  if (!args.set) {
    const rows = await readUserState(args.email);
    console.log(JSON.stringify(rows, null, 2));
    if (rows.length === 0) console.log("no account with that email");
    console.log("read only: pass --set --confirm <email> to mark it verified");
  } else {
    const result = await setUserVerified(args);
    if (!result.ok) {
      console.error(`refused: ${result.code}`);
      process.exitCode = 1;
    } else {
      console.log(JSON.stringify({ action: "verify", ...result }, null, 2));
    }
  }
} finally {
  await closePool();
}
