// Inventory movement display sign (T-689). Mirrors `stockChangeOf` in
// server/services/inventory/engine.ts: purchase/return and sale are stored unsigned (their
// type carries the direction); adjustment, stocktake, transfer_in/out, reversal and opening are
// stored signed; grni_clear, write_down and cost_adjustment never move stock.

/** Signed stock change of a stored movement (same rule as the server). */
export function inventoryStockChange(type: string, quantity: number): number {
  const qn = Number(quantity) || 0;
  switch (type) {
    case "purchase":
    case "return":
      return Math.abs(qn);
    case "sale":
      return -Math.abs(qn);
    case "grni_clear":
    case "write_down":
    case "cost_adjustment":
      return 0;
    default:
      return qn;
  }
}

/** "+" or "-" for the quantity cell; empty when the movement does not change units. */
export function inventoryMovementSign(type: string, quantity: number): "+" | "-" | "" {
  const change = inventoryStockChange(type, quantity);
  if (change > 0) return "+";
  if (change < 0) return "-";
  return "";
}
