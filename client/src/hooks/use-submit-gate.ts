import { useState } from "react";
import { createSubmitGate, type SubmitGate } from "@/lib/submit-guard";

export function useSubmitGate(): SubmitGate {
  const [gate] = useState<SubmitGate>(() => createSubmitGate());
  return gate;
}
