import { useState } from "react";
import { classifyLoadError } from "@/lib/loadError";
import type { EInvoiceReadiness } from "./einvoice-meta";
import { useEInvoiceReadiness } from "./use-einvoice";

/** Last non-null error a query reported (state, adjusted during render; no ref reads). */
function useRetainedError(error: unknown): unknown {
  const [last, setLast] = useState<unknown>(error ?? null);
  if (error && error !== last) setLast(error);
  return error ?? last;
}

/** Return readiness data only when the e-invoicing mandate applies and setup is incomplete. */
export function einvoiceAttentionData(
  data: EInvoiceReadiness | null | undefined
): EInvoiceReadiness | null {
  if (!data?.mandate) return null;
  return data.mandate.scope !== "none" && data.total > 0 && data.done < data.total ? data : null;
}

export function useEInvoiceAttention(companyId: string | null | undefined) {
  const query = useEInvoiceReadiness(companyId);
  const retained = useRetainedError(query.error);
  const forbidden = classifyLoadError(query.error ?? retained) === "forbidden";
  const failed =
    !forbidden &&
    (query.isError ||
      (query.isFetching && (query.errorUpdatedAt ?? 0) > (query.dataUpdatedAt ?? 0)));
  const loading = query.isLoading === true && (query.errorUpdatedAt ?? 0) === 0;
  return {
    attention: einvoiceAttentionData(query.data),
    failed,
    loading,
    retry: () => void query.refetch(),
  };
}
