// Logic for scripts/ops/verify-user.ts (manual onboarding without email, T-519). Kept apart
// from the CLI so the argument parsing and refusal rules are unit-testable without a database.
import { sql } from "drizzle-orm";

export interface VerifyUserArgs {
  email: string;
  set: boolean;
  confirm: string;
}

export type ParseResult = { ok: true; args: VerifyUserArgs } | { ok: false; error: string };

const normalize = (email: string) => email.trim().toLowerCase();

export function parseVerifyUserArgs(argv: string[]): ParseResult {
  const value = (name: string) => {
    const i = argv.indexOf(name);
    if (i < 0) return null;
    const next = argv[i + 1];
    return next === undefined || next.startsWith("--") ? null : next;
  };
  const email = value("--email");
  if (!email || !email.trim()) return { ok: false, error: "--email is required" };
  const set = argv.includes("--set");
  const confirm = value("--confirm") ?? "";
  if (!set && argv.includes("--confirm")) {
    return { ok: false, error: "--confirm only applies together with --set" };
  }
  return { ok: true, args: { email: email.trim(), set, confirm } };
}

export type Refusal = "USER_NOT_FOUND" | "AMBIGUOUS_EMAIL" | "CONFIRMATION_MISMATCH";

/** Returns a refusal code when a write must not proceed, else null. */
export function refusalFor(
  args: Pick<VerifyUserArgs, "email" | "confirm">,
  matches: number
): Refusal | null {
  if (matches === 0) return "USER_NOT_FOUND";
  if (matches > 1) return "AMBIGUOUS_EMAIL";
  if (!args.confirm.trim() || normalize(args.confirm) !== normalize(args.email)) {
    return "CONFIRMATION_MISMATCH";
  }
  return null;
}

export interface VerifyUserState {
  id: string;
  email: string;
  email_verified: boolean;
  email_verified_at: string | Date | null;
  created_at: string | Date | null;
}

export type VerifyUserResult =
  | { ok: true; changed: boolean; before: VerifyUserState; after: VerifyUserState }
  | { ok: false; code: Refusal };

async function selectUsers(exec: any, email: string, lock: boolean): Promise<VerifyUserState[]> {
  const { rowsFromResult } = await import("../../server/db");
  const rows = await exec.execute(
    lock
      ? sql`SELECT id, email, email_verified, email_verified_at, created_at FROM users
             WHERE lower(trim(email)) = ${normalize(email)} FOR UPDATE`
      : sql`SELECT id, email, email_verified, email_verified_at, created_at FROM users
             WHERE lower(trim(email)) = ${normalize(email)}`
  );
  return rowsFromResult(rows) as VerifyUserState[];
}

/** Read only: the matching account state (never password material). */
export async function readUserState(email: string): Promise<VerifyUserState[]> {
  const { db } = await import("../../server/db");
  return selectUsers(db, email, false);
}

/** Marks the one matching user verified. Idempotent: an already verified user is untouched. */
export async function setUserVerified(args: VerifyUserArgs): Promise<VerifyUserResult> {
  const { db } = await import("../../server/db");
  return db.transaction(async (tx) => {
    const rows = await selectUsers(tx, args.email, true);
    const refusal = refusalFor(args, rows.length);
    if (refusal) return { ok: false as const, code: refusal };
    const before = rows[0];
    if (before.email_verified) {
      return { ok: true as const, changed: false, before, after: before };
    }
    await tx.execute(
      sql`UPDATE users SET email_verified = true, email_verified_at = COALESCE(email_verified_at, now())
           WHERE id = ${before.id}`
    );
    const [after] = await selectUsers(tx, args.email, false);
    return { ok: true as const, changed: true, before, after };
  });
}
