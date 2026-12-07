/**
 * Recipient fields for the compose form after the client changes. Always derived from the newly
 * selected client, so a client with no contact details clears the fields instead of keeping the
 * previous client's email or phone.
 */
export function recipientForClient(
  client: { contactEmail?: string | null; contactPhone?: string | null } | undefined | null
): { email: string; phone: string } {
  return { email: client?.contactEmail ?? "", phone: client?.contactPhone ?? "" };
}
