-- T-1080 (read-only, NOT run): active recurring templates that may bill a different amount than
-- the invoice they were made from. Before the fix the editor dropped line discounts, product,
-- cost centre, income account and profit-margin scheme when a template was made from an invoice
-- or saved, and invoice-level discount / reverse charge never reached a template.
--
-- A template does not record the invoice it came from, so this matches it to an earlier
-- non-recurring invoice of the same company and customer with the SAME set of line descriptions.
--   evidence = 'billed_differs'  : the template's last generated invoice has a different total than
--                                  the matched source invoice (strongest; sure the amount differs).
--   evidence = 'fields_dropped'  : the source has a line discount, product, cost centre, income
--                                  account, margin scheme, document discount or reverse charge, and
--                                  the template lines carry none (likely; the price may have been
--                                  changed on purpose, and a template made by hand has no source).
-- It cannot see templates whose source invoice was later voided or renamed, or whose descriptions
-- were edited; those need a manual look. Review each row before contacting the customer.
WITH tpl AS (
  SELECT r.id, r.company_id, r.customer_name, r.contact_id, r.currency, r.next_run_date,
         r.total_generated, r.last_generated_invoice_id, r.lines_json::jsonb AS lj
    FROM recurring_invoices r
   WHERE r.is_active AND r.lines_json ~ '^\s*\['
),
tpl_sig AS (
  SELECT t.id, t.company_id, t.customer_name, t.contact_id, t.currency, t.next_run_date,
         t.total_generated, t.last_generated_invoice_id,
         array_agg(e.l->>'description' ORDER BY e.l->>'description') AS descs,
         bool_or(e.l ? 'discountType' OR e.l ? 'productId' OR e.l ? 'costCenterId'
                 OR e.l ? 'revenueAccountId' OR e.l ? 'marginScheme') AS tpl_has_extras
    FROM tpl t CROSS JOIN LATERAL jsonb_array_elements(t.lj) AS e(l)
   GROUP BY t.id, t.company_id, t.customer_name, t.contact_id, t.currency, t.next_run_date,
            t.total_generated, t.last_generated_invoice_id
),
src AS (
  SELECT i.id, i.company_id, i.customer_name, i.contact_id, i.number, i.date, i.total, i.currency,
         array_agg(il.description ORDER BY il.description) AS descs,
         (bool_or((il.discount_type IS NOT NULL AND COALESCE(il.discount_value, 0) > 0)
                  OR il.product_id IS NOT NULL OR il.cost_center_id IS NOT NULL
                  OR il.revenue_account_id IS NOT NULL OR il.margin_scheme)
          OR (i.discount_type IS NOT NULL AND COALESCE(i.discount_value, 0) > 0)
          OR i.reverse_charge) AS src_has_extras
    FROM invoices i JOIN invoice_lines il ON il.invoice_id = i.id
   WHERE i.source <> 'recurring' AND i.invoice_type = 'invoice'
         AND i.status NOT IN ('draft', 'void', 'cancelled')
   GROUP BY i.id
)
SELECT s.company_id, s.id AS template_id, s.customer_name, s.currency, s.next_run_date,
       s.total_generated, src.number AS source_invoice, src.total AS source_total,
       gen.total AS last_generated_total,
       CASE WHEN gen.total IS NOT NULL AND gen.total <> src.total THEN 'billed_differs'
            ELSE 'fields_dropped' END AS evidence
  FROM tpl_sig s
  JOIN src ON src.company_id = s.company_id AND src.descs = s.descs
          AND src.currency = s.currency
          AND (src.contact_id = s.contact_id OR src.customer_name = s.customer_name)
  LEFT JOIN invoices gen ON gen.id = s.last_generated_invoice_id
 WHERE (src.src_has_extras AND NOT s.tpl_has_extras)
    OR (gen.total IS NOT NULL AND gen.total <> src.total)
 ORDER BY s.company_id, s.id, src.date DESC;
-- Count: wrap as SELECT count(DISTINCT template_id) FROM ( ... ) q;
