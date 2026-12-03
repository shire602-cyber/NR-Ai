/** How the Compose tab reports a send response: sent, held by the email outbox, or logged only. */
export type CommsSendResponse = {
  success: boolean;
  deliveryStatus?: string;
  duplicate?: boolean;
};

export function commsSendOutcome(res: CommsSendResponse): "sent" | "queued" | "logged" {
  if (res.success) return "sent";
  if (res.deliveryStatus === "queued") return "queued";
  return "logged";
}
