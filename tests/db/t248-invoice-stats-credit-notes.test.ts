/**
 * T-248: the Reports comparison "Invoice Count" and "Avg Invoice Value" metrics count invoices
 * only. Credit notes (invoice_type = 'credit_note') are excluded from both.
 */
import { expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

it("[T-248] Invoice Count and Avg Invoice Value exclude credit notes", async () => {
  const t = await h.createTenant({ name: "T248" });
  const rows: Array<[string, string, number]> = [
    ["INV-1", "invoice", 100],
    ["INV-2", "invoice", 300],
    ["CN-1", "credit_note", 50],
  ];
  for (const [number, type, subtotal] of rows) {
    await h.sql(
      `INSERT INTO invoices (company_id, number, customer_name, date, invoice_type, status, subtotal, total)
       VALUES ($1, $2, 'Cust', '2025-06-15', $3, 'sent', $4, $4)`,
      [t.company.id, number, type, subtotal]
    );
  }
  const res = await t.as.get(
    `/api/companies/${t.company.id}/reports/comparison?from=2025-06-01&to=2025-06-30&compareTo=prior_period`
  );
  expect(res.status, res.text).toBe(200);
  const metric = (name: string) =>
    (res.body.metrics as Array<{ metric: string; current: number }>).find(
      (m) => m.metric === name
    )!;
  expect(metric("Invoice Count").current).toBe(2);
  expect(metric("Avg Invoice Value").current).toBe(200);
});
