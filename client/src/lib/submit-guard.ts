import { ApiError } from "./queryClient";

export interface SubmitGate {
  begin(): boolean;
  end(): void;
  isBusy(): boolean;
}

export function createSubmitGate(): SubmitGate {
  let busy = false;
  return {
    begin() {
      if (busy) return false;
      busy = true;
      return true;
    },
    end() {
      busy = false;
    },
    isBusy() {
      return busy;
    },
  };
}

const GATEWAY_STATUSES = new Set([408, 502, 503, 504]);

export function isNoAnswerError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  // A 2xx whose body would not parse: the server may have saved, the answer is unusable.
  if (error instanceof SyntaxError) return true;
  if (typeof error === "object" && error !== null) {
    const name = (error as { name?: unknown }).name;
    if (name === "AbortError" || name === "TimeoutError") return true;
  }
  if (error instanceof ApiError) {
    if (!GATEWAY_STATUSES.has(error.status)) return false;
    return error.body == null || typeof error.body.code !== "string";
  }
  return false;
}

const unconfirmedSaves = new Set<string>();

export function markUnconfirmedSave(key: string): void {
  unconfirmedSaves.add(key);
}

export function isUnconfirmedSave(key: string): boolean {
  return unconfirmedSaves.has(key);
}

export function clearUnconfirmedSave(key: string): void {
  unconfirmedSaves.delete(key);
}
