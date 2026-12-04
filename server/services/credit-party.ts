/**
 * T-328: a customer credit or vendor debit note may only settle a document of the same party.
 * Matching is by contact/vendor id when both sides carry one, otherwise by trimmed, lower-cased
 * name. A side that carries neither an id nor a name is a legacy row with no party: it is allowed.
 */
export type PartyRef = { id?: string | null; name?: string | null };

const norm = (value: string | null | undefined): string => (value ?? "").trim().toLowerCase();

export function hasParty(p: PartyRef): boolean {
  return Boolean(p.id) || norm(p.name) !== "";
}

export function partiesMatch(a: PartyRef, b: PartyRef): boolean {
  if (!hasParty(a) || !hasParty(b)) return true;
  if (a.id && b.id) return a.id === b.id;
  // Both sides carry a party here; a one-sided id with a blank name on the other side is a
  // mismatch, not a legacy row (T-341).
  return norm(a.name) === norm(b.name);
}
