import { randomInt } from "node:crypto";

// No 0/O/1/I/L: codes are read aloud and typed by hand. 31 symbols x 12 chars is about 59 bits.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const CODE_LENGTH = 12;

/** A referral code from the OS CSPRNG (`crypto.randomInt`), never `Math.random`. */
export function generateReferralCode(): string {
  let body = "";
  for (let i = 0; i < CODE_LENGTH; i += 1) body += ALPHABET[randomInt(ALPHABET.length)];
  return `REF-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8)}`;
}
