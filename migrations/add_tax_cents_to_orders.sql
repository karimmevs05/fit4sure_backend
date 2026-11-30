-- Sales tax collected on this order line, tracked separately from
-- total_price (which stays pre-tax item revenue) -- tax collected is a
-- pass-through liability owed to the state, not revenue, so it must never
-- get silently folded into total_price or Financials/Reports would
-- overstate real revenue. See src/services/posTax.js for the rate.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS tax_cents INTEGER;
