import { useCallback, useState } from "react";
import { clearUnconfirmedSave, isUnconfirmedSave, markUnconfirmedSave } from "@/lib/submit-guard";

export function useUnconfirmedSave(key: string) {
  const [trackedKey, setTrackedKey] = useState(key);
  const [unconfirmed, setUnconfirmed] = useState(() => (key ? isUnconfirmedSave(key) : false));
  const [confirmed, setConfirmed] = useState(false);

  if (trackedKey !== key) {
    setTrackedKey(key);
    setUnconfirmed(key ? isUnconfirmedSave(key) : false);
    setConfirmed(false);
  }

  const markNoAnswer = useCallback(() => {
    if (key) markUnconfirmedSave(key);
    setUnconfirmed(true);
    setConfirmed(false);
  }, [key]);

  const settled = useCallback(() => {
    if (key) clearUnconfirmedSave(key);
    setUnconfirmed(false);
    setConfirmed(false);
  }, [key]);

  return {
    unconfirmed,
    confirmed,
    setConfirmed,
    markNoAnswer,
    settled,
    canSubmit: !unconfirmed || confirmed,
  };
}
