import { useCallback, useState } from "react";
import type { TurnstileProblem } from "@/components/security/TurnstileWidget";

/**
 * Turnstile tokens are single use: after any failed submit the widget is remounted for a fresh
 * token. `blocked` is true while the server needs a CAPTCHA and none is solved yet.
 */
export function useCaptchaGate() {
  const [token, setToken] = useState<string | null>(null);
  const [key, setKey] = useState(0);
  const [required, setRequired] = useState(false);
  const [problem, setProblem] = useState<TurnstileProblem | null>(null);
  const reset = useCallback(() => {
    setToken(null);
    setProblem(null);
    setKey((k) => k + 1);
  }, []);
  return {
    token,
    setToken,
    key,
    required,
    setRequired,
    problem,
    setProblem,
    reset,
    blocked: required && !token,
  };
}

export type CaptchaGate = ReturnType<typeof useCaptchaGate>;
