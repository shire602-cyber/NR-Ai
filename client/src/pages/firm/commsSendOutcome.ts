/** How the Compose tab reports a send response: sent, held by the email outbox, or logged only. */
export type CommsSendResponse = {
  success: boolean;
  deliveryStatus?: string;
  duplicate?: boolean;
};

/** Locale key for the queued toast body: a duplicate submission or an outbox-held message. */
export function queuedBodyKey(
  res: CommsSendResponse
): "firmComms.queuedDuplicateBody" | "firmComms.queuedHeldBody" {
  return res.duplicate ? "firmComms.queuedDuplicateBody" : "firmComms.queuedHeldBody";
}

export function commsSendOutcome(res: CommsSendResponse): "sent" | "queued" | "logged" {
  if (res.success) return "sent";
  if (res.deliveryStatus === "queued") return "queued";
  return "logged";
}
