import { z } from "zod";
import { failedPasswordRules, PASSWORD_MAX_LENGTH } from "@shared/validators/password-rules";

/** Catalog key of the message for the first password rule a value breaks. */
const RULE_MESSAGE_KEYS = {
  length: "components.validation.passwordMin8",
  upper: "components.validation.passwordUpper",
  lower: "components.validation.passwordLower",
  digit: "components.validation.passwordDigit",
} as const;

/**
 * Sign-up and reset password field: the same rules the server's `passwordPolicySchema` enforces
 * (length, upper, lower, digit; the common-password list stays server side). Errors are catalog
 * keys, translated by the form message component.
 */
export const passwordRulesSchema = z.string().superRefine((value, ctx) => {
  const failed = failedPasswordRules(value);
  if (failed.length === 0) return;
  const tooLong = failed[0] === "length" && value.length > PASSWORD_MAX_LENGTH;
  ctx.addIssue({
    code: "custom",
    message: tooLong ? "components.validation.passwordMax256" : RULE_MESSAGE_KEYS[failed[0]],
  });
});
