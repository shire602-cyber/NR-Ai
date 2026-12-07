/**
 * Display helper for a stock movement quantity (display only; no inventory data changes).
 *
 * Adjustments are signed (a stock-take correction can reduce stock), so their sign comes from the
 * value. A sale always reduces stock whatever sign it is stored with; every other type adds stock.
 * Zero shows no sign. The minus is U+2212, as the page already used.
 */
export function movementSign(type: string, quantity: number): "+" | "−" | "" {
  if (!Number.isFinite(quantity) || quantity === 0) return "";
  if (type === "sale") return "−";
  if (type === "adjustment") return quantity < 0 ? "−" : "+";
  return "+";
}

export function formatMovementQuantity(type: string, quantity: number): string {
  return `${movementSign(type, quantity)}${Math.abs(quantity)}`;
}
